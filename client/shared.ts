export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element #${id}`);
  return element as T;
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function request<T>(path: string, payload?: object): Promise<T> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(path, {
      method: payload === undefined ? "GET" : "POST",
      headers: payload === undefined ? { Accept: "application/json" } : {
        Accept: "application/json", "Content-Type": "application/json",
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
    });
    if (response.status === 204) return undefined as T;
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const message = typeof data?.error === "string" ? data.error : "درخواست انجام نشد. دوباره تلاش کنید.";
      throw new ApiError(message, response.status);
    }
    if (!data) throw new ApiError("پاسخ سرویس کامل نبود. دوباره تلاش کنید.", response.status);
    return data as T;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError("پاسخی از سرور دریافت نشد. اتصال اینترنت را بررسی کنید و دوباره تلاش کنید.", 0);
  } finally {
    window.clearTimeout(timeout);
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "درخواست انجام نشد. دوباره تلاش کنید.";
}

export interface Ticket {
  id: string;
  name: string;
  phone: string;
  issuedAt: string;
  checkedInAt: string | null;
}
export interface IssuedTicket {
  ticket: Ticket;
  qr: string;
}

export const issueDate = new Intl.DateTimeFormat("fa-IR-u-ca-persian", {
  year: "numeric", month: "long", day: "numeric", timeZone: "Asia/Tehran",
});
