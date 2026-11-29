import QrScanner from "qr-scanner";
import { fingerprint, PendingRequests, type Receipt } from "./pending-requests";
import { byId, errorText, request } from "./shared";

type Phase = "idle" | "starting" | "camera" | "image" | "submitting" | "result" | "retry";
type CheckResult = { status: "accepted"; name: string } | { status: "already_checked_in" | "invalid" };
type Attempt = { qr: string; receipt?: Receipt };

const viewfinder = byId("viewfinder");
const heading = byId("scan-heading");
const description = byId("scan-description");
const video = byId<HTMLVideoElement>("video");
const cameraButton = byId<HTMLButtonElement>("camera-action");
const cameraLabel = byId("camera-label");
const imageButton = byId<HTMLButtonElement>("image-action");
const fileInput = byId<HTMLInputElement>("image-file");
const nextButton = byId<HTMLButtonElement>("next-ticket");
const retryButton = byId<HTMLButtonElement>("retry-check");
const resultIcon = document.querySelector<SVGUseElement>("#result-icon")!;
const cameraIcon = cameraButton.querySelector("use")!;
const idleText = description.textContent!;
const pendingScans = new PendingRequests("hmghadam.pendingScans", 15 * 60_000);
let phase: Phase = "idle";
let captureId = 0;
let cameraStream: MediaStream | undefined;
let worker: Worker | undefined;
let lastSource: "camera" | "image" = "image";
let pending: Attempt | undefined;

function stopCapture() {
  captureId++;
  cameraStream?.getTracks().forEach(track => track.stop());
  cameraStream = undefined;
  video.pause();
  video.srcObject = null;
  worker?.terminate();
  worker = undefined;
}

function display(state: Phase, title: string, details: string, mode = "idle") {
  phase = state;
  viewfinder.dataset.mode = mode;
  heading.textContent = title;
  description.textContent = details;
  description.classList.toggle("holder-name", mode === "accepted");
  resultIcon.setAttribute("href", "/icons.svg#" + (mode === "accepted" ? "check" : mode === "rejected" ? "cross" : "connection"));
  const capturing = state === "camera" || state === "starting";
  cameraButton.hidden = state !== "idle" && !capturing;
  cameraLabel.textContent = capturing ? "خاموش کردن دوربین" : "روشن کردن دوربین";
  cameraIcon.setAttribute("href", "/icons.svg#" + (capturing ? "stop" : "camera"));
  imageButton.hidden = state !== "idle" && state !== "camera";
  retryButton.hidden = state !== "retry";
  nextButton.hidden = state !== "retry" && state !== "result";
  nextButton.classList.toggle("secondary", state === "retry");
  nextButton.classList.toggle("primary", state !== "retry");
}

function ready(details = idleText) {
  display("idle", "اسکن بلیت", details);
}

async function submit(attempt: Attempt) {
  const id = captureId;
  // Close the gate synchronously, before hashing can yield to another frame or tap.
  display("submitting", "در حال بررسی بلیت…", "تا دریافت نتیجه صبر کنید.", "busy");
  try {
    const key = attempt.receipt?.fingerprint ?? await fingerprint(attempt.qr);
    if (id !== captureId) return;
    attempt.receipt = pendingScans.begin(key, attempt.receipt?.requestId);
    const result = await request<CheckResult>("/api/check-in", { qr: attempt.qr, attemptId: attempt.receipt.requestId });
    if (id !== captureId) return;
    if (result.status === "accepted" && typeof result.name === "string" && result.name.trim()) {
      display("result", "ورود ثبت شد", result.name, "accepted");
    } else if (result.status === "already_checked_in") {
      display("result", "ورود تکراری", "ورود با این بلیت قبلاً ثبت شده است.", "rejected");
    } else if (result.status === "invalid") {
      display("result", "بلیت نامعتبر است", "این کد متعلق به یک بلیت معتبر هم‌قدم نیست.", "rejected");
    } else {
      throw new Error("پاسخ سرویس کامل نبود. همین بلیت را دوباره بررسی کنید.");
    }
    pendingScans.confirm(attempt.receipt);
    pending = undefined;
  } catch (error) {
    if (id !== captureId) return;
    display("retry", attempt.receipt ? "نتیجهٔ ورود مشخص نیست" : "بررسی بلیت آغاز نشد", errorText(error), "uncertain");
  }
  heading.focus({ preventScroll: true });
}

function decoded(qr: string, source: "camera" | "image") {
  if (phase !== source) return;
  lastSource = source;
  stopCapture();
  pending = { qr };
  void submit(pending);
}

// The pinned library's default factory builds a blob worker. Its exact worker body is served
// as a same-origin script so the scanner can run with worker-src 'self'.
function openWorker(): Worker {
  worker = new Worker("/vendor/qr-scanner-1.4.2.worker.js");
  return worker;
}

async function readFrames(id: number, engine: Worker) {
  const canvas = document.createElement("canvas");
  while (id === captureId && phase === "camera") {
    if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth && video.videoHeight) {
      const scale = Math.max(video.clientWidth / video.videoWidth, video.clientHeight / video.videoHeight);
      const size = Math.round(Math.min(video.clientWidth, video.clientHeight) / scale);
      if (size > 0) {
        try {
          const result = await QrScanner.scanImage(video, {
            qrEngine: engine, canvas, returnDetailedScanResult: true,
            scanRegion: {
              x: Math.floor((video.videoWidth - size) / 2), y: Math.floor((video.videoHeight - size) / 2),
              width: size, height: size, downScaledWidth: 640, downScaledHeight: 640,
            },
          });
          if (id === captureId) decoded(result.data, "camera");
          return;
        } catch (error) {
          if (id !== captureId) return;
          if (error !== QrScanner.NO_QR_CODE_FOUND) {
            stopCapture();
            ready("خواندن تصویر دوربین ممکن نشد. دوربین را دوباره روشن کنید یا تصویر بلیت را انتخاب کنید.");
            return;
          }
        }
      }
    }
    await new Promise<void>(resolve => window.setTimeout(resolve, 95));
  }
}

function cameraError(error: unknown) {
  switch (error instanceof DOMException ? error.name : "") {
    case "NotAllowedError":
    case "SecurityError": return "دسترسی به دوربین بسته است. آن را در تنظیمات مرورگر مجاز کنید یا تصویر بلیت را انتخاب کنید.";
    case "NotFoundError": return "دوربینی پیدا نشد. تصویر بلیت را انتخاب کنید.";
    case "NotReadableError": return "دوربین در دسترس نیست. برنامه‌های دیگری را که از دوربین استفاده می‌کنند ببندید.";
    default: return "دوربین باز نشد. دوباره تلاش کنید یا تصویر بلیت را انتخاب کنید.";
  }
}

async function startCamera() {
  if (phase !== "idle") return;
  if (!navigator.mediaDevices?.getUserMedia) {
    ready("دوربین در این مرورگر در دسترس نیست. صفحه را با اتصال امن باز کنید یا تصویر بلیت را انتخاب کنید.");
    return;
  }
  const id = ++captureId;
  display("starting", "در حال روشن کردن دوربین…", "اجازهٔ دسترسی به دوربین را در مرورگر تأیید کنید.", "busy");
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false,
    });
    if (id !== captureId) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    cameraStream = stream;
    for (const track of stream.getVideoTracks()) {
      track.addEventListener("ended", () => {
        if (id === captureId) {
          stopCapture();
          ready("تصویر دوربین قطع شد. دوربین را دوباره روشن کنید یا تصویر بلیت را انتخاب کنید.");
        }
      }, { once: true });
    }
    video.srcObject = stream;
    await video.play();
    if (id !== captureId) return;
    const engine = openWorker();
    display("camera", "اسکن بلیت", "کد QR بلیت را درون کادر نگه دارید.", "live");
    void readFrames(id, engine);
  } catch (error) {
    if (id !== captureId) return;
    stopCapture();
    ready(cameraError(error));
  }
}

async function scanFile(file: File) {
  if (phase !== "idle" && phase !== "camera") return;
  stopCapture();
  const id = captureId;
  display("image", "در حال خواندن تصویر…", "کد QR از روی تصویر بلیت خوانده می‌شود.", "busy");
  let bitmap: ImageBitmap | undefined;
  let url: string | undefined;
  try {
    let source: ImageBitmap | HTMLImageElement;
    if (typeof createImageBitmap === "function") {
      bitmap = await createImageBitmap(file).catch(() => undefined);
    }
    if (bitmap) {
      source = bitmap;
    } else {
      const image = new Image();
      url = URL.createObjectURL(file);
      image.src = url;
      await image.decode();
      source = image;
    }
    if (id !== captureId) return;
    const width = bitmap?.width ?? (source as HTMLImageElement).naturalWidth;
    const height = bitmap?.height ?? (source as HTMLImageElement).naturalHeight;
    const scale = Math.min(1, 2200 / Math.max(width, height));
    const result = await QrScanner.scanImage(source, {
      qrEngine: openWorker(), returnDetailedScanResult: true,
      scanRegion: { width, height, downScaledWidth: Math.max(1, Math.round(width * scale)), downScaledHeight: Math.max(1, Math.round(height * scale)) },
    });
    if (id === captureId) decoded(result.data, "image");
  } catch (error) {
    if (id !== captureId) return;
    stopCapture();
    ready(error === QrScanner.NO_QR_CODE_FOUND
      ? "کد QR در تصویر پیدا نشد. تصویر واضح‌تری از کد بلیت انتخاب کنید."
      : "تصویر خوانده نشد. یک عکس واضح از بلیت انتخاب کنید.");
    imageButton.focus({ preventScroll: true });
  } finally {
    bitmap?.close();
    if (url) URL.revokeObjectURL(url);
  }
}

cameraButton.addEventListener("click", () => {
  if (phase === "idle") void startCamera();
  else if (phase === "camera" || phase === "starting") {
    stopCapture();
    ready();
  }
});
imageButton.addEventListener("click", () => {
  if (phase === "camera") {
    stopCapture();
    ready();
  }
  if (phase === "idle") fileInput.click();
});
fileInput.addEventListener("change", () => {
  const file = fileInput.files?.[0];
  fileInput.value = "";
  if (file) void scanFile(file);
});
retryButton.addEventListener("click", () => {
  if (phase === "retry" && pending) void submit(pending);
});
nextButton.addEventListener("click", () => {
  if (phase !== "retry" && phase !== "result") return;
  pending = undefined;
  ready();
  if (lastSource === "camera") void startCamera();
  else imageButton.focus({ preventScroll: true });
});
function leaveCamera() {
  if (phase === "camera" || phase === "starting" || phase === "image") {
    stopCapture();
    ready();
  }
}
window.addEventListener("pagehide", () => {
  stopCapture();
  pending = undefined;
  ready();
});
document.addEventListener("visibilitychange", () => { if (document.hidden) leaveCamera(); });
