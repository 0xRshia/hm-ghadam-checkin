import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { signTicket } from "../server/security.ts";

const entrypoint = fileURLToPath(new URL("../server/index.ts", import.meta.url));
const passwordTool = fileURLToPath(new URL("../scripts/password.mjs", import.meta.url));
const origin = "https://scan.hmghadam.app";
const password = randomBytes(18).toString("base64url");
const key = randomBytes(32);
const attendee = { name: "  مهسا   نیک‌روش  ", phone: "+۹۸ ۹۱۲-٣٤٥۶۷۸۹" };
const normalized = { name: "مهسا نیک‌روش", phone: "09123456789" };
let passwordHash;

function encodePassword(value) {
  const run = spawnSync(process.execPath, [passwordTool], { input: value + "\n", encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout.trim(), /^scrypt\$32768\$8\$3\$[a-f0-9]{32}\$[a-f0-9]{128}$/);
  return run.stdout.trim();
}

before(() => { passwordHash = encodePassword(password); });

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "hm-ghadam-checkin-"));
  const children = new Set();
  t.after(async () => {
    await Promise.all([...children].map(child => stop(child)));
    await rm(directory, { recursive: true, force: true });
  });
  function environment(overrides = {}) {
    return {
      ...process.env, HOST: "127.0.0.1", PORT: "0", APP_ORIGIN: origin,
      DATABASE_PATH: join(directory, "data", "tickets.sqlite"),
      ADMIN_PASSWORD_HASH: passwordHash, TICKET_SIGNING_KEY: key.toString("hex"),
      ...overrides,
    };
  }
  async function start(overrides = {}) {
    const child = spawn(process.execPath, [entrypoint], { cwd: directory, env: environment(overrides), stdio: ["ignore", "pipe", "pipe"] });
    children.add(child);
    const url = await new Promise((resolve, reject) => {
      let stdout = "", stderr = "";
      const timer = setTimeout(() => reject(new Error("HTTP server startup timed out")), 8000);
      child.on("error", error => { clearTimeout(timer); reject(error); });
      child.stderr.on("data", part => { stderr += part; });
      child.on("exit", code => { clearTimeout(timer); reject(new Error(`Server exited with ${code}: ${stderr}`)); });
      child.stdout.on("data", part => {
        stdout += part;
        const ready = /Check-in listening on port (\d+)/.exec(stdout);
        if (ready) { clearTimeout(timer); resolve("http://127.0.0.1:" + ready[1]); }
      });
    });
    return { url, child };
  }
  return { directory, start, environment };
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
}

async function request(url, route, { body, cookie, headers, method } = {}) {
  const res = await fetch(url + route, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: {
      ...(cookie && { cookie }),
      ...(body === undefined ? {} : { origin, "Content-Type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.equal(res.headers.get("cache-control"), "no-store");
  const data = await res.json();
  if (!res.ok) {
    assert.deepEqual(Object.keys(data), ["error"]);
    assert.match(data.error, /[\u0600-\u06FF]/);
  }
  return { status: res.status, data, cookieHeader: res.headers.get("set-cookie") };
}

async function login(url, headers) {
  const res = await request(url, "/api/admin/login", { body: { password }, headers });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data, { authenticated: true });
  assert.match(res.cookieHeader, /^__Host-hg_checkin_admin=[a-f0-9]{64};/);
  for (const attribute of ["HttpOnly", "SameSite=Strict", "Secure", "Path=/"]) assert.ok(res.cookieHeader.includes(attribute));
  return res.cookieHeader.split(";")[0];
}

test("concurrent issue and admission, private ticket data, and persistent replay", async t => {
  const { start } = await fixture(t);
  const first = await start();
  const second = await start();
  const urls = [first.url, second.url];
  const cookie = await login(first.url);

  const requestId = randomUUID();
  const issues = await Promise.all(Array.from({ length: 12 }, (_, i) =>
    request(urls[i % 2], "/api/admin/tickets", { cookie, body: { ...attendee, requestId } })));
  assert.equal(issues.filter(result => result.status === 201).length, 1);
  const { qr, ticket } = issues[0].data;
  for (const result of issues) {
    assert.ok([200, 201].includes(result.status));
    assert.deepEqual(result.data, { qr, ticket });
  }
  assert.equal(ticket.name, normalized.name);
  assert.equal(ticket.phone, normalized.phone);
  assert.equal(ticket.checkedInAt, null);
  assert.equal(new Date(ticket.issuedAt).toISOString(), ticket.issuedAt);
  assert.deepEqual(Object.keys(ticket).sort(), ["checkedInAt", "id", "issuedAt", "name", "phone"]);
  assert.ok(!qr.includes(ticket.name) && !qr.includes(ticket.phone));

  const retry = await request(second.url, "/api/admin/tickets", {
    cookie, body: { name: ticket.name, phone: "٠٠٩٨٩١٢٣٤٥٦٧٨٩", requestId: requestId.toUpperCase() },
  });
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.data, { qr, ticket });
  const conflict = await request(first.url, "/api/admin/tickets", { cookie, body: { ...attendee, name: "نام دیگر", requestId } });
  assert.equal(conflict.status, 409);
  assert.deepEqual((await request(first.url, "/api/admin/tickets", { cookie })).data, { tickets: [ticket] });
  assert.deepEqual((await request(second.url, "/api/admin/tickets/" + ticket.id, { cookie })).data, { ticket, qr });

  const invalidCredentials = [null, { qr }, "", qr + " ", qr.slice(0, -1) + (qr.endsWith("A") ? "B" : "A"),
    signTicket(randomUUID(), key), signTicket(ticket.id, randomBytes(32))];
  for (const invalid of invalidCredentials) {
    const result = await request(first.url, "/api/check-in", { body: { qr: invalid, attemptId: randomUUID() } });
    assert.equal(result.status, 200);
    assert.deepEqual(result.data, { status: "invalid" });
  }

  const attempts = Array.from({ length: 16 }, () => randomUUID());
  const scans = await Promise.all(attempts.map((attemptId, i) =>
    request(urls[i % 2], "/api/check-in", { body: { qr, attemptId } })));
  for (const result of scans) assert.equal(result.status, 200);
  const winner = scans.findIndex(result => result.data.status === "accepted");
  assert.notEqual(winner, -1);
  for (const [i, result] of scans.entries()) {
    assert.deepEqual(result.data, i === winner ? { status: "accepted", name: ticket.name } : { status: "already_checked_in" });
  }

  const entered = (await request(second.url, "/api/admin/tickets/" + ticket.id, { cookie })).data.ticket;
  assert.equal(new Date(entered.checkedInAt).toISOString(), entered.checkedInAt);
  await Promise.all([stop(first.child), stop(second.child)]);
  const restarted = await start();
  const replay = await request(restarted.url, "/api/check-in", { body: { qr, attemptId: attempts[winner] } });
  assert.deepEqual(replay.data, { status: "accepted", name: ticket.name });
  assert.deepEqual((await request(restarted.url, "/api/admin/tickets/" + ticket.id, { cookie })).data, { ticket: entered, qr });

  const next = (await request(restarted.url, "/api/admin/tickets", { cookie, body: { ...normalized, requestId: randomUUID() } })).data;
  assert.notEqual(next.qr, qr);
  assert.equal(next.qr.length, qr.length);
  assert.deepEqual((await request(restarted.url, "/api/check-in", { body: { qr: next.qr, attemptId: attempts[winner] } })).data, { status: "invalid" });
  const nextAttempt = { qr: next.qr, attemptId: randomUUID() };
  const sameAttempt = await Promise.all(Array.from({ length: 5 }, () => request(restarted.url, "/api/check-in", { body: nextAttempt })));
  for (const result of sameAttempt) assert.deepEqual(result.data, { status: "accepted", name: ticket.name });
});

test("contact numbers normalize identically on issuance and retry, and stay private", async t => {
  const { start } = await fixture(t);
  const { url } = await start();
  const cookie = await login(url);
  const issue = (phone, requestId) => request(url, "/api/admin/tickets", {
    cookie, body: { name: normalized.name, phone, requestId },
  });
  const contacts = [
    ["+۱ (۲۰۲) ۵۵۵-۰۱۹۸", "٠٠١ ٢٠٢ ٥٥٥ ٠١٩٨", "+12025550198"],
    ["(۰۲۱) ۲۳۴۵-۶۷۸۹", "٠٢١٢٣٤٥٦٧٨٩", "02123456789"],
    ["(+۹۸) ٩١٢ ۳۴۵-۶۷۸۹", "۰۹۱۲۳۴۵۶۷۸۹", "09123456789"],
    ["۰۰۹۸ (۲۱) ۲۳۴۵-۶۷۸۹", "+982123456789", "+982123456789"],
    ["۹۸۱ ۲۳۴۵", "9812345", "9812345"],
    ["۹۸۱۲۳۴۵۶۷۸۹۰۱۲۳", "981234567890123", "981234567890123"],
    ["+۱۲۳۴۵۶۷۸۹۰۱۲۳۴۵", "00123456789012345", "+123456789012345"],
  ];
  for (const [formatted, equivalent, expected] of contacts) {
    const requestId = randomUUID();
    const issued = await issue(formatted, requestId);
    assert.equal(issued.status, 201);
    assert.equal(issued.data.ticket.phone, expected);
    const retry = await issue(equivalent, requestId);
    assert.equal(retry.status, 200);
    assert.deepEqual(retry.data, issued.data);
    assert.equal((await issue("7654321", requestId)).status, 409);
    const checkIn = await request(url, "/api/check-in", { body: { qr: issued.data.qr, attemptId: randomUUID() } });
    assert.deepEqual(checkIn.data, { status: "accepted", name: normalized.name });
  }
  for (const phone of [null, 1234567, "", "۱۲۳۴۵۶", "1234567890123456", "+1234567890123456",
    "+", "00", "+0 1234567", "0001234567", "0098 (0)9123456789", "22+1234567", "++1234567",
    "1234567x9", "12(34567", "123\n4567"]) {
    assert.equal((await issue(phone, randomUUID())).status, 400);
  }
  assert.equal((await request(url, "/api/admin/tickets", { cookie })).data.tickets.length, contacts.length);
});

test("authorization, write origins, password throttling, and session revocation", async t => {
  const { start } = await fixture(t);
  const { url, child } = await start();
  assert.deepEqual((await request(url, "/api/health")).data, { ok: true });
  assert.deepEqual((await request(url, "/api/admin/session")).data, { authenticated: false });
  for (const [route, data] of [
    ["/api/admin/tickets"], ["/api/admin/tickets/" + randomUUID()], ["/api/admin/tickets", attendee], ["/api/admin/logout", {}],
  ]) {
    assert.equal((await request(url, route, { body: data })).status, 401);
  }
  const loginRoute = "/api/admin/login";
  for (const originHeader of [undefined, "null", "https://unrelated.example"]) {
    const response = await fetch(url + loginRoute, {
      method: "POST", headers: { "Content-Type": "application/json", ...(originHeader && { origin: originHeader }) },
      body: JSON.stringify({ password }),
    });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("set-cookie"), null);
    assert.deepEqual(Object.keys(await response.json()), ["error"]);
  }
  const source = { "x-real-ip": "192.0.2.1" };
  for (let i = 0; i < 8; i++) {
    const denied = await request(url, loginRoute, { body: { password: "incorrect" }, headers: { ...source, "x-forwarded-for": "192.0.2." + i } });
    assert.equal(denied.status, 401);
    assert.equal(denied.cookieHeader, null);
  }
  assert.equal((await request(url, loginRoute, { body: { password }, headers: source })).status, 429);
  const cookie = await login(url, { "x-real-ip": "192.0.2.2" });
  assert.deepEqual((await request(url, "/api/admin/session", { cookie })).data, { authenticated: true });
  for (const route of ["/api/admin/tickets", "/api/admin/logout", "/api/check-in"]) {
    const denied = await request(url, route, { body: {}, cookie, headers: { origin: "https://elsewhere.example" } });
    assert.equal(denied.status, 403);
  }
  const secondCookie = await login(url);
  const logout = await request(url, "/api/admin/logout", { cookie: secondCookie, body: {} });
  assert.equal(logout.status, 200);
  assert.match(logout.cookieHeader, /Max-Age=0/);
  assert.deepEqual((await request(url, "/api/admin/session", { cookie: secondCookie })).data, { authenticated: false });
  await stop(child);
  const rotated = await start({ ADMIN_PASSWORD_HASH: encodePassword(randomBytes(20).toString("hex")) });
  assert.equal((await request(rotated.url, "/api/admin/tickets", { cookie })).status, 401);
  assert.equal((await request(rotated.url, loginRoute, { body: { password }, headers: source })).status, 429);
});

test("request validation, API errors and authenticated pagination through older tickets", async t => {
  const { start } = await fixture(t);
  const { url } = await start();
  const cookie = await login(url);
  for (const invalid of [
    { name: "" }, { name: "ن".repeat(81) }, { name: "الف\u202eب" }, { phone: "123" },
    { phone: "+۹۸۰۹۱۲۳۴۵۶۷۸۹" }, { requestId: "invalid" },
  ]) {
    const result = await request(url, "/api/admin/tickets", { cookie, body: { ...attendee, requestId: randomUUID(), ...invalid } });
    assert.equal(result.status, 400);
  }
  assert.equal((await request(url, "/api/check-in", { body: { qr: "x", attemptId: "invalid" } })).status, 400);
  assert.equal((await request(url, "/api/admin/tickets/" + randomUUID(), { cookie })).status, 404);
  assert.equal((await request(url, "/api/check-in")).status, 405);
  assert.equal((await request(url, "/api/missing")).status, 404);
  assert.equal((await request(url, "/api/admin/login", { body: {}, headers: { "content-type": "text/plain" } })).status, 415);
  for (const body of ["{", "null", "[]", '"string"']) {
    const response = await fetch(url + "/api/check-in", { method: "POST", headers: { origin, "content-type": "application/json" }, body });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /[\u0600-\u06FF]/);
  }
  for (const body of ["a".repeat(9000), new Blob(["a".repeat(9000)]).stream()]) {
    const response = await fetch(url + "/api/check-in", { method: "POST", duplex: "half", headers: { origin, "content-type": "application/json" }, body });
    assert.equal(response.status, 413);
    assert.match((await response.json()).error, /[\u0600-\u06FF]/);
  }

  const issued = [];
  for (let i = 0; i < 102; i++) {
    const result = await request(url, "/api/admin/tickets", { cookie, body: { ...normalized, requestId: randomUUID() } });
    assert.equal(result.status, 201);
    issued.unshift(result.data);
    if (issued.length === 100) {
      const first = await request(url, "/api/admin/tickets", { cookie });
      assert.deepEqual(first.data, { tickets: issued.map(item => item.ticket) });
    }
  }
  const { data } = await request(url, "/api/admin/tickets", { cookie });
  assert.deepEqual(data.tickets, issued.slice(0, 100).map(item => item.ticket));
  assert.equal(data.nextCursor, issued[99].ticket.id);
  const pageTwo = "/api/admin/tickets?cursor=" + data.nextCursor;
  assert.equal((await request(url, pageTwo)).status, 401);
  const newer = await request(url, "/api/admin/tickets", { cookie, body: { ...normalized, requestId: randomUUID() } });
  assert.equal(newer.status, 201);
  const older = await request(url, pageTwo, { cookie });
  assert.equal(older.status, 200);
  assert.deepEqual(older.data, { tickets: issued.slice(100).map(item => item.ticket) });
  assert.deepEqual((await request(url, pageTwo, { cookie })).data, older.data);
  const oldest = older.data.tickets.at(-1);
  const download = await request(url, "/api/admin/tickets/" + oldest.id, { cookie });
  assert.equal(download.status, 200);
  assert.deepEqual(download.data, issued.at(-1));
  assert.deepEqual((await request(url, "/api/admin/tickets?cursor=" + oldest.id, { cookie })).data, { tickets: [] });
  for (const cursor of ["", "invalid", randomUUID()]) {
    assert.equal((await request(url, "/api/admin/tickets?cursor=" + cursor, { cookie })).status, 400);
  }
});

test("serves the scanner and admin entry points and restricts files to public build assets", async t => {
  const { directory, start } = await fixture(t);
  const dist = join(directory, "dist");
  await mkdir(join(dist, "assets"), { recursive: true });
  await writeFile(join(dist, "index.html"), "<title>Scanner</title>");
  await writeFile(join(dist, "admin.html"), "<title>Admin</title>");
  await writeFile(join(dist, "assets", "app.js"), "export {};");
  await symlink(join(directory, "data", "tickets.sqlite"), join(dist, "assets", "private.js"));
  const { url } = await start();
  for (const path of ["/", "/scan", "/scan/", "/admin", "/admin/"]) {
    const res = await fetch(url + path);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), path.startsWith("/admin") ? "<title>Admin</title>" : "<title>Scanner</title>");
    assert.match(res.headers.get("content-security-policy"), /worker-src 'self'/);
  }
  const script = await fetch(url + "/assets/app.js", { method: "HEAD" });
  assert.equal(script.status, 200);
  assert.match(script.headers.get("content-type"), /javascript/);
  assert.equal(await script.text(), "");
  for (const path of ["/server/index.ts", "/.env", "/data/tickets.sqlite", "/assets/private.js", "/assets/missing.js", "/assets/%2e%2e%2foutside.js"]) {
    const res = await fetch(url + path);
    assert.equal(res.status, 404, path);
    assert.deepEqual(Object.keys(await res.json()), ["error"]);
  }
});

test("configuration refuses invalid credentials, a public database path and unrelated existing databases", async t => {
  const { directory, environment } = await fixture(t);
  const foreign = join(directory, "other.sqlite");
  await mkdir(join(directory, "dist"));
  await symlink(join(directory, "dist"), join(directory, "public-link"));
  const db = new DatabaseSync(foreign);
  db.exec("CREATE TABLE existing (id INTEGER)");
  db.close();
  for (const configuration of [
    { TICKET_SIGNING_KEY: "too-short" }, { ADMIN_PASSWORD_HASH: "" }, { DATABASE_PATH: join(directory, "dist", "data.sqlite") },
    { DATABASE_PATH: join(directory, "public-link", "nested", "private.js") },
    { DATABASE_PATH: foreign }, { APP_ORIGIN: "http://scan.hmghadam.app" },
  ]) {
    const run = spawnSync(process.execPath, [entrypoint], { cwd: directory, env: environment(configuration), encoding: "utf8", timeout: 3000 });
    assert.equal(run.status, 1, run.stderr);
  }
  const existing = new DatabaseSync(foreign, { readOnly: true });
  assert.deepEqual(existing.prepare("SELECT name FROM sqlite_schema").all().map(row => row.name), ["existing"]);
  existing.close();
  const badPassword = spawnSync(process.execPath, [passwordTool], { input: "short\n", encoding: "utf8" });
  assert.equal(badPassword.status, 1);
  assert.equal(badPassword.stdout, "");
});
