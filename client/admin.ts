import { invalidPhoneMessage, normalizeContactPhone } from "../shared/phone";
import { ApiError, byId, errorText, issueDate, request, type IssuedTicket, type Ticket } from "./shared";

const sessionPanel = byId("session-panel");
const sessionMessage = byId("session-message");
const sessionRetry = byId<HTMLButtonElement>("session-retry");
const loginPanel = byId("login-panel");
const loginForm = byId<HTMLFormElement>("login-form");
const password = byId<HTMLInputElement>("password");
const loginButton = byId<HTMLButtonElement>("login-button");
const loginMessage = byId("login-message");
const dashboard = byId("dashboard");
const logout = byId<HTMLButtonElement>("logout");
const issueForm = byId<HTMLFormElement>("issue-form");
const nameInput = byId<HTMLInputElement>("holder-name");
const phoneInput = byId<HTMLInputElement>("phone");
const issueButton = byId<HTMLButtonElement>("issue-button");
const issueLabel = issueButton.querySelector("span")!;
const issueMessage = byId("issue-message");
const refresh = byId<HTMLButtonElement>("refresh");
const tickets = byId<HTMLUListElement>("tickets");
const listMessage = byId("list-message");
const olderMessage = byId("older-message");
const loadOlder = byId<HTMLButtonElement>("load-older");

let sessionGeneration = 0;
let listGeneration = 0;
let issued: Ticket[] = [];
let nextCursor: string | undefined;
const downloading = new Set<string>();

function message(element: HTMLElement, value: string, tone = "error") {
  element.dataset.tone = tone;
  element.textContent = value;
  element.hidden = !value;
}

function lockIssue(busy: boolean) {
  nameInput.readOnly = busy;
  phoneInput.readOnly = busy;
  issueButton.disabled = busy;
  issueLabel.textContent = busy ? "در حال صدور بلیت…" : "صدور و دانلود بلیت";
}

function clearDashboard() {
  sessionGeneration++;
  listGeneration++;
  issued = [];
  nextCursor = undefined;
  loadOlder.hidden = true;
  message(olderMessage, "");
  downloading.clear();
  tickets.replaceChildren();
  dashboard.hidden = true;
  logout.hidden = true;
  logout.disabled = false;
  issueForm.reset();
  lockIssue(false);
  message(issueMessage, "");
  message(listMessage, "");
}

function showLogin(notice = "") {
  clearDashboard();
  sessionPanel.hidden = true;
  loginPanel.hidden = false;
  loginForm.reset();
  message(loginMessage, notice);
}

function expired(error: unknown) {
  if (error instanceof ApiError && error.status === 401) {
    showLogin("نشست مدیریت پایان یافته است. دوباره وارد شوید.");
    password.focus();
    return true;
  }
  return false;
}

function showAdmin() {
  sessionGeneration++;
  sessionPanel.hidden = true;
  loginPanel.hidden = true;
  password.value = "";
  logout.hidden = false;
  dashboard.hidden = false;
  void refreshTickets();
}

async function checkSession() {
  clearDashboard();
  const generation = sessionGeneration;
  loginPanel.hidden = true;
  sessionPanel.hidden = false;
  sessionMessage.textContent = "در حال بررسی نشست مدیریت…";
  sessionRetry.hidden = true;
  try {
    const data = await request<{ authenticated: boolean }>("/api/admin/session");
    if (generation !== sessionGeneration) return;
    if (data.authenticated) showAdmin();
    else showLogin();
  } catch (error) {
    if (generation !== sessionGeneration) return;
    sessionMessage.textContent = errorText(error);
    sessionRetry.hidden = false;
  }
}

loginForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (loginButton.disabled) return;
  const generation = sessionGeneration;
  loginButton.disabled = true;
  message(loginMessage, "");
  try {
    await request("/api/admin/login", { password: password.value });
    if (generation !== sessionGeneration) return;
    showAdmin();
    nameInput.focus();
  } catch (error) {
    if (generation !== sessionGeneration) return;
    message(loginMessage, errorText(error));
    password.select();
  } finally {
    loginButton.disabled = false;
  }
});

logout.addEventListener("click", async () => {
  const generation = sessionGeneration;
  logout.disabled = true;
  try {
    await request("/api/admin/logout", {});
    if (generation !== sessionGeneration) return;
    showLogin();
    password.focus();
  } catch (error) {
    if (generation !== sessionGeneration || expired(error)) return;
    message(listMessage, errorText(error));
  } finally {
    logout.disabled = false;
  }
});

const storageKey = "hmghadam.pendingIssue";
type Receipt = { fingerprint: string; requestId: string };
let pendingIssue: Receipt | undefined;
try {
  const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? "null");
  if (typeof saved?.fingerprint === "string" && typeof saved?.requestId === "string") pendingIssue = saved;
} catch { /* Storage can be unavailable in private sessions. */ }

function saveReceipt(receipt?: Receipt) {
  pendingIssue = receipt;
  try {
    if (receipt) sessionStorage.setItem(storageKey, JSON.stringify(receipt));
    else sessionStorage.removeItem(storageKey);
  } catch { /* The in-memory receipt still covers a retry in this page. */ }
}

async function issueRequestId(name: string, phone: string) {
  // A lost response can be retried after a reload, without storing the attendee's details.
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([name, phone])));
  const fingerprint = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  if (pendingIssue?.fingerprint === fingerprint) return pendingIssue.requestId;
  const requestId = crypto.randomUUID();
  saveReceipt({ fingerprint, requestId });
  return requestId;
}

function download(blob: Blob, id: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `hmghadam-ticket-${id}.pdf`;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

async function makeDownload(data: IssuedTicket, generation: number) {
  const { ticketPdf } = await import("./ticket-pdf");
  if (generation !== sessionGeneration) return;
  const blob = await ticketPdf(data);
  if (generation === sessionGeneration) download(blob, data.ticket.id);
}

issueForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (issueButton.disabled) return;
  const name = nameInput.value.normalize("NFC").replace(/\p{Zs}+/gu, " ").trim();
  const phone = normalizeContactPhone(phoneInput.value);
  if (!/\p{L}/u.test(name) || Array.from(name).length > 80) {
    message(issueMessage, "نام و نام خانوادگی را در حداکثر ۸۰ نویسه وارد کنید.");
    nameInput.focus();
    return;
  }
  if (phone === null) {
    message(issueMessage, invalidPhoneMessage);
    phoneInput.focus();
    return;
  }
  const generation = sessionGeneration;
  lockIssue(true);
  message(issueMessage, "");
  let created = false;
  try {
    const requestId = await issueRequestId(name, phone);
    if (generation !== sessionGeneration) return;
    const data = await request<IssuedTicket>("/api/admin/tickets", { name, phone, requestId });
    if (generation !== sessionGeneration) return;
    created = true;
    saveReceipt();
    issueForm.reset();
    issued = [data.ticket, ...issued.filter(ticket => ticket.id !== data.ticket.id)];
    renderTickets();
    void refreshTickets();
    issueLabel.textContent = "در حال آماده‌سازی فایل…";
    await makeDownload(data, generation);
    if (generation !== sessionGeneration) return;
    message(issueMessage, `بلیت ${data.ticket.name} صادر شد. فایل از فهرست بلیت‌ها هم قابل دانلود است.`, "success");
    nameInput.focus();
  } catch (error) {
    if (generation !== sessionGeneration || expired(error)) return;
    message(issueMessage, created
      ? "بلیت صادر شد، اما فایل آماده نشد. آن را از فهرست بلیت‌های صادرشده دانلود کنید."
      : errorText(error));
  } finally {
    if (generation === sessionGeneration) lockIssue(false);
  }
});

function field<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, value: string) {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = value;
  return element;
}

function renderTickets(items = issued, append = false) {
  const rows = document.createDocumentFragment();
  for (const ticket of items) {
    const row = document.createElement("li");
    row.className = "ticket-row";
    const info = document.createElement("div");
    const name = field("bdi", "ticket-name", ticket.name);
    name.dir = "auto";
    const contact = document.createElement("div");
    const phone = field("bdi", "ticket-contact", ticket.phone.replace(/\d/g, digit => "۰۱۲۳۴۵۶۷۸۹"[Number(digit)]));
    phone.dir = "ltr";
    contact.append(phone);
    const meta = document.createElement("div");
    meta.className = "ticket-details";
    const issuedOn = field("time", "", `صدور ${issueDate.format(new Date(ticket.issuedAt))}`);
    issuedOn.dateTime = ticket.issuedAt;
    const status = field("span", ticket.checkedInAt ? "ticket-status checked" : "ticket-status", ticket.checkedInAt ? "ورود ثبت شد" : "استفاده‌نشده");
    meta.append(issuedOn, status);
    info.append(name, contact, meta);
    const button = field("button", "button secondary download-button", downloading.has(ticket.id) ? "در حال دانلود…" : "دانلود PDF");
    button.type = "button";
    button.disabled = downloading.has(ticket.id);
    button.setAttribute("aria-label", `دانلود PDF بلیت ${ticket.name}`);
    button.dataset.ticketId = ticket.id;
    row.append(info, button);
    rows.append(row);
  }
  if (append) tickets.append(rows);
  else tickets.replaceChildren(rows);
  message(listMessage, issued.length ? "" : "هنوز بلیتی صادر نشده است.", "info");
}

async function refreshTickets(cursor?: string) {
  const generation = ++listGeneration;
  refresh.disabled = !cursor;
  loadOlder.disabled = true;
  message(olderMessage, cursor ? "در حال دریافت بلیت‌های بیشتر…" : "", "info");
  if (!issued.length) message(listMessage, "در حال دریافت فهرست…", "info");
  try {
    const path = "/api/admin/tickets" + (cursor ? `?cursor=${encodeURIComponent(cursor)}` : "");
    const data = await request<{ tickets: Ticket[]; nextCursor?: string }>(path);
    if (generation !== listGeneration) return;
    nextCursor = data.nextCursor;
    loadOlder.hidden = !nextCursor;
    if (cursor) {
      const existing = new Set(issued.map(ticket => ticket.id));
      const newItems = data.tickets.filter(ticket => !existing.has(ticket.id));
      const firstNewIndex = issued.length;
      issued.push(...newItems);
      renderTickets(newItems, true);
      message(olderMessage, `${newItems.length.toLocaleString("fa-IR")} بلیت دیگر نمایش داده شد.`, "info");
      if (document.activeElement === document.body || document.activeElement === loadOlder) {
        tickets.children[firstNewIndex]?.querySelector("button")?.focus();
      }
    } else {
      issued = data.tickets;
      renderTickets();
    }
  } catch (error) {
    if (generation !== listGeneration || expired(error)) return;
    message(cursor ? olderMessage : listMessage, errorText(error));
  } finally {
    if (generation === listGeneration) {
      refresh.disabled = false;
      loadOlder.disabled = false;
    }
  }
}

tickets.addEventListener("click", async event => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-ticket-id]");
  const id = button?.dataset.ticketId;
  if (!id || !button || downloading.has(id)) return;
  const generation = sessionGeneration;
  downloading.add(id);
  button.disabled = true;
  button.textContent = "در حال دانلود…";
  message(listMessage, "");
  try {
    const data = await request<IssuedTicket>(`/api/admin/tickets/${encodeURIComponent(id)}`);
    if (generation !== sessionGeneration) return;
    await makeDownload(data, generation);
    if (generation === sessionGeneration) message(listMessage, `فایل بلیت ${data.ticket.name} آماده شد.`, "success");
  } catch (error) {
    if (generation !== sessionGeneration || expired(error)) return;
    message(listMessage, error instanceof ApiError ? error.message : "دریافت فایل بلیت انجام نشد. دوباره تلاش کنید.");
  } finally {
    if (generation === sessionGeneration) {
      downloading.delete(id);
      const current = tickets.querySelector<HTMLButtonElement>(`[data-ticket-id="${CSS.escape(id)}"]`);
      if (current) {
        current.disabled = false;
        current.textContent = "دانلود PDF";
      }
    }
  }
});

sessionRetry.addEventListener("click", () => void checkSession());
refresh.addEventListener("click", () => void refreshTickets());
loadOlder.addEventListener("click", () => {
  if (nextCursor && !loadOlder.disabled) void refreshTickets(nextCursor);
});
window.addEventListener("pagehide", () => {
  clearDashboard();
  password.value = "";
});
window.addEventListener("pageshow", event => { if (event.persisted) void checkSession(); });
void checkSession();
