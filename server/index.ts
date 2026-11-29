import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { readConfig } from "./config.ts";
import { signTicket, validPassword, verifiedTicketId, verifyPassword } from "./security.ts";
import { missing, serveStatic } from "./static.ts";
import { openStore, sessionAgeSeconds } from "./store.ts";
import { attendeeName, contactPhone, HttpError, uuid } from "./validation.ts";

const config = readConfig(process.env);
process.umask(0o077);
const store = openStore(config.databasePath, config.passwordHash);
const cookieName = config.secure ? "__Host-hg_checkin_admin" : "hg_checkin_admin";
const bodyLimit = 8192;
let activeVerifications = 0;

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}

async function jsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new HttpError(415, "داده‌ها را با قالب JSON ارسال کنید.");
  }
  const oversized = () => new HttpError(413, "حجم درخواست بیش از حد مجاز است.");
  if (Number(req.headers["content-length"]) > bodyLimit) throw oversized();
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > bodyLimit) throw oversized();
    chunks.push(chunk);
  }
  try {
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch { /* Invalid encoding and invalid JSON use the same public error. */ }
  throw new HttpError(400, "اطلاعات درخواست معتبر نیست.");
}

function sessionToken(req: IncomingMessage) {
  const prefix = cookieName + "=";
  const part = req.headers.cookie?.split(";").map(item => item.trim()).find(item => item.startsWith(prefix));
  const token = part?.slice(prefix.length);
  return token && /^[a-f0-9]{64}$/.test(token) ? token : undefined;
}

function cookie(token: string, age: number) {
  return `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${config.secure ? "; Secure" : ""}`;
}

async function login(req: IncomingMessage, res: ServerResponse, password: unknown) {
  if (activeVerifications >= 2) throw new HttpError(429, "چند لحظهٔ دیگر دوباره تلاش کنید.");
  // HTTPS is terminated by the deployment proxy, which overwrites X-Real-IP before forwarding.
  const client = config.secure ? req.headers["x-real-ip"] : undefined;
  const source = typeof client === "string" && isIP(client) ? client : (req.socket.remoteAddress ?? "unknown");
  store.reserveLogin(source);
  activeVerifications++;
  try {
    if (!validPassword(password) || !await verifyPassword(password, config.passwordHash)) {
      throw new HttpError(401, "گذرواژه نادرست است.");
    }
    res.setHeader("Set-Cookie", cookie(store.createSession(), sessionAgeSeconds));
    json(res, 200, { authenticated: true });
  } finally {
    activeVerifications--;
  }
}

function methodNotAllowed(res: ServerResponse, methods: string) {
  res.setHeader("Allow", methods);
  throw new HttpError(405, "روش درخواست مجاز نیست.");
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(self), microphone=(), geolocation=()");
  res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'");
  const path = req.url?.split("?")[0] ?? "/";
  if (path !== "/api" && !path.startsWith("/api/")) {
    if (req.method !== "GET" && req.method !== "HEAD") methodNotAllowed(res, "GET, HEAD");
    return serveStatic(path, config.publicRoot, req.method === "HEAD", res);
  }

  if (req.method === "POST" && req.headers.origin !== config.origin) {
    throw new HttpError(403, "مبدأ درخواست معتبر نیست. صفحه را دوباره باز کنید.");
  }
  if (path === "/api/health") {
    if (req.method !== "GET") methodNotAllowed(res, "GET");
    store.health();
    return json(res, 200, { ok: true });
  }
  if (path === "/api/check-in") {
    if (req.method !== "POST") methodNotAllowed(res, "POST");
    const data = await jsonBody(req);
    const attemptId = uuid(data.attemptId);
    const id = verifiedTicketId(data.qr, config.signingKey);
    return json(res, 200, id ? store.checkIn(id, attemptId) : { status: "invalid" });
  }
  if (!path.startsWith("/api/admin/")) throw missing();
  const token = sessionToken(req);
  if (path === "/api/admin/session") {
    if (req.method !== "GET") methodNotAllowed(res, "GET");
    return json(res, 200, { authenticated: store.authenticated(token) });
  }
  if (path === "/api/admin/login") {
    if (req.method !== "POST") methodNotAllowed(res, "POST");
    return login(req, res, (await jsonBody(req)).password);
  }
  if (!token || !store.authenticated(token)) throw new HttpError(401, "ابتدا وارد پنل مدیریت شوید.");
  if (path === "/api/admin/logout") {
    if (req.method !== "POST") methodNotAllowed(res, "POST");
    await jsonBody(req);
    store.logout(token);
    res.setHeader("Set-Cookie", cookie("", 0));
    return json(res, 200, { authenticated: false });
  }
  if (path === "/api/admin/tickets") {
    if (req.method === "GET") {
      const cursor = new URL(req.url!, config.origin).searchParams.get("cursor");
      return json(res, 200, store.listTickets(cursor === null ? null : uuid(cursor)));
    }
    if (req.method !== "POST") methodNotAllowed(res, "GET, POST");
    const data = await jsonBody(req);
    const { created, ticket } = store.issue(attendeeName(data.name), contactPhone(data.phone), uuid(data.requestId));
    return json(res, created ? 201 : 200, { ticket, qr: signTicket(ticket.id, config.signingKey) });
  }
  const detail = /^\/api\/admin\/tickets\/([^/]+)$/.exec(path);
  if (detail) {
    if (req.method !== "GET") methodNotAllowed(res, "GET");
    const ticket = store.ticket(detail[1]!);
    if (!ticket) throw new HttpError(404, "بلیت پیدا نشد.");
    return json(res, 200, { ticket, qr: signTicket(ticket.id, config.signingKey) });
  }
  throw missing();
}

const server = createServer({ requestTimeout: 20_000, headersTimeout: 10_000 }, (req, res) => {
  handle(req, res).catch((error: unknown) => {
    if (res.headersSent || res.destroyed) { res.destroy(); return; }
    if (error instanceof HttpError) {
      if (error.status === 413) res.setHeader("Connection", "close");
      req.resume();
      json(res, error.status, { error: error.message });
    } else {
      console.error("Check-in request failed.", error instanceof Error ? error.name : "Unknown");
      json(res, 500, { error: "انجام درخواست ممکن نشد. دوباره تلاش کنید." });
    }
  });
});

server.listen(config.port, config.host, () => {
  const address = server.address();
  if (address && typeof address === "object") console.log(`Check-in listening on port ${address.port}`);
});
function stop() {
  server.close(() => store.close());
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
