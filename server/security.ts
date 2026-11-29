import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";

const scryptOptions = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const hashPrefix = "scrypt$32768$8$3";
export const passwordHashFormat = /^scrypt\$32768\$8\$3\$([0-9a-f]{32})\$([0-9a-f]{128})$/;

export function validPassword(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 256) return false;
  const length = Array.from(value).length;
  return length >= 12 && length <= 128 && !/[\r\n]/u.test(value);
}

function derive(password: string, salt: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 64, scryptOptions, (error, result) => error ? reject(error) : resolve(result));
  });
}

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  const digest = await derive(password, salt);
  return [hashPrefix, salt.toString("hex"), digest.toString("hex")].join("$");
}

export async function verifyPassword(password: string, encoded: string) {
  const match = passwordHashFormat.exec(encoded);
  if (!match) return false;
  const digest = await derive(password, Buffer.from(match[1]!, "hex"));
  return timingSafeEqual(digest, Buffer.from(match[2]!, "hex"));
}

export function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

const qrPrefix = "hg-checkin:v1:";
const qrFormat = /^hg-checkin:v1:([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})\.([A-Za-z0-9_-]{43})$/;

export function signTicket(id: string, key: Buffer) {
  const message = qrPrefix + id;
  const signature = createHmac("sha256", key).update(message).digest("base64url");
  return message + "." + signature;
}

export function verifiedTicketId(qr: unknown, key: Buffer) {
  if (typeof qr !== "string") return null;
  const match = qrFormat.exec(qr);
  if (!match) return null;
  const id = match[1]!;
  return timingSafeEqual(Buffer.from(qr), Buffer.from(signTicket(id, key))) ? id : null;
}
