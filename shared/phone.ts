export const invalidPhoneMessage = "شمارهٔ تماس را با ۷ تا ۱۵ رقم محلی یا با کد کشور وارد کنید.";

export function normalizeContactPhone(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 64) return null;
  const number = value
    .replace(/[۰-۹]/g, digit => String("۰۱۲۳۴۵۶۷۸۹".indexOf(digit)))
    .replace(/[٠-٩]/g, digit => String("٠١٢٣٤٥٦٧٨٩".indexOf(digit)))
    .replace(/[\p{Zs}-]/gu, "")
    .replace(/\((\+?\d+)\)/g, "$1")
    .replace(/^00/, "+");

  if (!number.startsWith("+")) return /^\d{7,15}$/.test(number) ? number : null;
  if (!/^\+[1-9]\d{1,14}$/.test(number) || number.startsWith("+980")) return null;
  // Issued Iranian mobile tickets use the domestic spelling for idempotent retries.
  if (/^\+989\d{9}$/.test(number)) return "0" + number.slice(3);
  return number;
}
