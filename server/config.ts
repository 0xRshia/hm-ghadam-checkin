import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { passwordHashFormat } from "./security.ts";

function storageLocation(path: string): string {
  // New volumes may have missing directories. Resolve existing links before enforcing the public boundary.
  if (lstatSync(path, { throwIfNoEntry: false })) return realpathSync(path);
  return join(storageLocation(dirname(path)), basename(path));
}

export function readConfig(env: NodeJS.ProcessEnv) {
  const origin = URL.parse(env.APP_ORIGIN ?? "");
  if (!origin) throw new Error("Set APP_ORIGIN to the external web origin.");
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
  if (origin.protocol !== "https:" && !(loopback && origin.protocol === "http:")) {
    throw new Error("APP_ORIGIN requires HTTPS or a local HTTP loopback origin.");
  }
  if (origin.pathname !== "/" || origin.search || origin.hash || origin.username || origin.password) {
    throw new Error("APP_ORIGIN must be a bare web origin.");
  }
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535 || env.PORT === "") throw new Error("Invalid PORT.");
  if (!env.ADMIN_PASSWORD_HASH || !passwordHashFormat.test(env.ADMIN_PASSWORD_HASH)) {
    throw new Error("Generate ADMIN_PASSWORD_HASH using scripts/password.mjs.");
  }
  if (!env.TICKET_SIGNING_KEY || !/^[a-f\d]{64}$/i.test(env.TICKET_SIGNING_KEY)) {
    throw new Error("TICKET_SIGNING_KEY requires 32 random bytes encoded as 64 hexadecimal digits.");
  }
  if (!env.DATABASE_PATH || env.DATABASE_PATH === ":memory:") throw new Error("DATABASE_PATH must point to a persistent database file.");
  const publicRoot = resolve("dist");
  const databasePath = storageLocation(resolve(env.DATABASE_PATH));
  if (databasePath === publicRoot || databasePath.startsWith(publicRoot + sep)) throw new Error("Store DATABASE_PATH outside dist.");
  return {
    origin: origin.origin, secure: origin.protocol === "https:", port, host: env.HOST ?? "0.0.0.0",
    passwordHash: env.ADMIN_PASSWORD_HASH, signingKey: Buffer.from(env.TICKET_SIGNING_KEY, "hex"),
    publicRoot, databasePath,
  };
}
