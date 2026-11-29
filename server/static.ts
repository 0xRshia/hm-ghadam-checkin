import { open, realpath } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { HttpError } from "./validation.ts";

const assets = new Map(Object.entries({
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
}));

export function missing() { return new HttpError(404, "مسیر درخواستی پیدا نشد."); }

export async function serveStatic(rawPath: string, root: string, head: boolean, res: ServerResponse) {
  let path: string;
  try { path = decodeURIComponent(rawPath); }
  catch { throw missing(); }
  if (!path.startsWith("/") || path.includes("\\") || /\p{C}/u.test(path) || path.split("/").some(part => part.startsWith("."))) {
    throw missing();
  }
  const scanner = ["/", "/scan", "/scan/", "/index.html"].includes(path);
  const admin = ["/admin", "/admin/", "/admin.html"].includes(path);
  const name = scanner ? "index.html" : admin ? "admin.html" : path.slice(1);
  const contentType = scanner || admin ? "text/html; charset=utf-8" : assets.get(extname(name));
  if (!contentType) throw missing();

  let file;
  try {
    const directory = await realpath(root);
    if (directory !== root) throw missing();
    const candidate = resolve(directory, name);
    if (!candidate.startsWith(directory + sep)) throw missing();
    // Build artifacts are ordinary files. Symlinks must never publish their targets.
    if (await realpath(candidate) !== candidate) throw missing();
    file = await open(candidate, "r");
    const info = await file.stat();
    if (!info.isFile()) throw missing();
    res.writeHead(200, {
      "Content-Type": contentType, "Content-Length": info.size, "Cache-Control": "no-cache",
    });
    if (head) res.end();
    else await pipeline(file.createReadStream({ autoClose: false }), res);
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw missing();
    throw error;
  } finally {
    await file?.close();
  }
}
