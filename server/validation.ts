import { invalidPhoneMessage, normalizeContactPhone } from "../shared/phone.ts";

export class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function uuid(value: unknown) {
  if (typeof value !== "string" || !/^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(value)) {
    throw new HttpError(400, "شناسهٔ درخواست معتبر نیست.");
  }
  return value.toLowerCase();
}

export function attendeeName(value: unknown) {
  if (typeof value !== "string" || value.length > 512) throw new HttpError(400, "نام واردشده معتبر نیست.");
  const name = value.normalize("NFC").replace(/\p{Zs}+/gu, " ").trim();
  // Persian names may use a half-space. Other invisible formatting can change how a name is displayed.
  if (!/\p{L}/u.test(name) || /\p{C}/u.test(name.replaceAll("\u200c", "")) || /[\p{Zl}\p{Zp}]/u.test(name) || Array.from(name).length > 80) {
    throw new HttpError(400, "نام را در حداکثر ۸۰ نویسه وارد کنید.");
  }
  return name;
}

export function contactPhone(value: unknown) {
  const phone = normalizeContactPhone(value);
  if (phone === null) throw new HttpError(400, invalidPhoneMessage);
  return phone;
}
