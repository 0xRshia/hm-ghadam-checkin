export interface Receipt {
  fingerprint: string;
  requestId: string;
  expiresAt?: number;
}

export async function fingerprint(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

const maximumReceipts = 256;
const validFingerprint = /^[a-f0-9]{64}$/;
const validRequestId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export class PendingRequests {
  private receipts = new Map<string, Receipt>();
  private unsaved = false;
  private expiryTimer?: number;

  constructor(private readonly storageKey: string, private readonly lifetimeMs?: number) {
    this.refresh();
  }

  private refresh() {
    const now = Date.now();
    let changed = false;
    if (!this.unsaved) {
      try {
        const raw = JSON.parse(sessionStorage.getItem(this.storageKey) ?? "[]");
        // The original issuance flow stored a single receipt under this same key.
        const saved = Array.isArray(raw) ? raw : [raw];
        const restored = new Map<string, Receipt>();
        for (const entry of saved) {
          if (typeof entry?.fingerprint !== "string" || !validFingerprint.test(entry.fingerprint)) continue;
          if (typeof entry.requestId !== "string" || !validRequestId.test(entry.requestId)) continue;
          if (this.lifetimeMs && !Number.isSafeInteger(entry.expiresAt)) continue;
          const expiresAt = this.lifetimeMs ? Math.min(entry.expiresAt, now + this.lifetimeMs) : undefined;
          if (expiresAt !== entry.expiresAt) changed = true;
          restored.set(entry.fingerprint, {
            fingerprint: entry.fingerprint, requestId: entry.requestId, expiresAt,
          });
        }
        this.receipts = restored;
      } catch { /* The current page can recover attempts even when storage is unavailable. */ }
    }
    for (const [key, receipt] of this.receipts) {
      if (receipt.expiresAt !== undefined && receipt.expiresAt <= now) {
        this.receipts.delete(key);
        changed = true;
      }
    }
    if (changed || this.unsaved) this.save();
    this.scheduleExpiry();
  }

  private save() {
    try {
      if (this.receipts.size) sessionStorage.setItem(this.storageKey, JSON.stringify([...this.receipts.values()]));
      else sessionStorage.removeItem(this.storageKey);
      this.unsaved = false;
    } catch {
      // A later read must not replace a newer in-memory receipt with stale storage.
      this.unsaved = true;
    }
  }

  private scheduleExpiry() {
    window.clearTimeout(this.expiryTimer);
    if (!this.lifetimeMs || !this.receipts.size) return;
    const earliest = Math.min(...Array.from(this.receipts.values(), receipt => receipt.expiresAt!));
    this.expiryTimer = window.setTimeout(() => this.refresh(), Math.max(0, earliest - Date.now()));
  }

  begin(key: string, retryId?: string): Receipt {
    this.refresh();
    const previous = this.receipts.get(key);
    if (!previous && this.receipts.size >= maximumReceipts) {
      throw new Error("تعداد درخواست‌های بی‌پاسخ زیاد است. ابتدا یکی از بلیت‌های قبلی را دوباره بررسی کنید.");
    }
    const receipt = {
      fingerprint: key, requestId: previous?.requestId ?? retryId ?? crypto.randomUUID(),
      expiresAt: this.lifetimeMs ? Date.now() + this.lifetimeMs : undefined,
    };
    this.receipts.set(key, receipt);
    this.save();
    this.scheduleExpiry();
    return receipt;
  }

  confirm(receipt: Receipt) {
    this.refresh();
    if (this.receipts.get(receipt.fingerprint)?.requestId !== receipt.requestId) return;
    this.receipts.delete(receipt.fingerprint);
    this.save();
    this.scheduleExpiry();
  }
}
