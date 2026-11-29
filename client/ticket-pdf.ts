import { PDFDocument } from "pdf-lib";
import QRCode from "qrcode";
import { issueDate, type IssuedTicket } from "./shared";

const width = 700;
const height = 990;
const scale = 2.5; // 300 dpi on a 420 by 594 pt page.
const ink = "#111827";
const muted = "#525a68";
const orange = "#ff8142";
const face = '"Vazirmatn"';

async function brandImage(src: string) {
  const image = new Image();
  image.src = src;
  await image.decode();
  return image;
}

function panel(context: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, radius: number, color: string) {
  context.beginPath();
  context.roundRect(x, y, w, h, radius);
  context.fillStyle = color;
  context.fill();
}

function print(context: CanvasRenderingContext2D, value: string, x: number, y: number, size: number, weight = 400, color = ink, align: CanvasTextAlign = "right") {
  context.font = `${weight} ${size}px ${face}`;
  context.direction = "rtl";
  context.textBaseline = "middle";
  context.textAlign = align;
  context.fillStyle = color;
  context.fillText(value, x, y);
}

function nameLines(context: CanvasRenderingContext2D, name: string, maxWidth: number) {
  const lines: string[] = [];
  let line = "";
  for (const word of name.trim().split(/\s+/u)) {
    const next = line ? `${line} ${word}` : word;
    if (context.measureText(next).width <= maxWidth) {
      line = next;
      continue;
    }
    if (line) lines.push(line);
    line = "";
    for (const character of word) {
      if (line && context.measureText(line + character).width > maxWidth) {
        lines.push(line);
        line = "";
      }
      line += character;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function printName(context: CanvasRenderingContext2D, name: string) {
  for (let size = 42; size >= 14; size--) {
    context.font = `700 ${size}px ${face}`;
    const lines = nameLines(context, name, 526);
    const lineHeight = size * 1.48;
    if (lines.length * lineHeight <= 135) {
      lines.forEach((line, i) => print(context, line, 614, 301 + (i + .5) * lineHeight, size, 700));
      return;
    }
  }
  throw new Error("نام روی بلیت جا نمی‌گیرد.");
}

async function pngBytes(canvas: HTMLCanvasElement) {
  const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => {
    if (value) resolve(value);
    else reject(new Error("ساخت تصویر بلیت ممکن نشد."));
  }, "image/png"));
  return blob.arrayBuffer();
}

export async function ticketPdf({ ticket, qr }: IssuedTicket): Promise<Blob> {
  const [regular, bold, symbol, wordmark] = await Promise.all([
    document.fonts.load(`400 32px ${face}`, "هم‌قدم"),
    document.fonts.load(`700 42px ${face}`, "هم‌قدم"),
    brandImage("/brand/hamghadam-symbol.svg"),
    brandImage("/brand/hamghadam-wordmark.svg"),
  ]);
  if (!regular.length || !bold.length) throw new Error("قلم فارسی بلیت بارگذاری نشد.");
  const canvas = document.createElement("canvas");
  canvas.width = width * scale;
  canvas.height = height * scale;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("ساخت فایل بلیت در این مرورگر در دسترس نیست.");
  context.scale(scale, scale);
  context.fillStyle = orange;
  context.fillRect(0, 0, width, height);
  panel(context, 34, 34, 632, 922, 25, "#ffffff");
  panel(context, 546, 76, 68, 68, 18, orange);
  context.drawImage(symbol, 546, 76, 68, 68);
  context.drawImage(wordmark, 417, 86, 116, 48);
  print(context, "بلیت ورود", 614, 214, 56, 700);
  print(context, "نام شرکت‌کننده", 614, 285, 23, 400, muted);
  printName(context, ticket.name);
  print(context, "تاریخ صدور", 614, 470, 21, 400, muted);
  print(context, issueDate.format(new Date(ticket.issuedAt)), 86, 470, 23, 700, ink, "left");

  context.strokeStyle = "#c9cdd2";
  context.lineWidth = 2;
  context.setLineDash([8, 7]);
  context.beginPath();
  context.moveTo(34, 530);
  context.lineTo(666, 530);
  context.stroke();
  for (const x of [34, 666]) {
    context.beginPath();
    context.arc(x, 530, 17, 0, 2 * Math.PI);
    context.fillStyle = orange;
    context.fill();
  }
  print(context, "این کد را هنگام ورود نشان دهید.", 350, 888, 25, 700, ink, "center");

  // Keep the QR as a separate lossless image with whole modules and a four-module quiet zone.
  const qrCanvas = document.createElement("canvas");
  await QRCode.toCanvas(qrCanvas, qr, {
    errorCorrectionLevel: "M", margin: 4, scale: 18, color: { dark: "#000000ff", light: "#ffffffff" },
  });
  const pdf = await PDFDocument.create();
  pdf.setTitle(`بلیت ورود هم‌قدم | ${ticket.name}`);
  pdf.setAuthor("هم‌قدم");
  const [paper, code] = await Promise.all([pngBytes(canvas).then(bytes => pdf.embedPng(bytes)), pngBytes(qrCanvas).then(bytes => pdf.embedPng(bytes))]);
  const page = pdf.addPage([420, 594]);
  page.drawImage(paper, { x: 0, y: 0, width: 420, height: 594 });
  const qrSize = 175;
  page.drawImage(code, { x: (420 - qrSize) / 2, y: 594 - 558 * .6 - qrSize, width: qrSize, height: qrSize });
  return new Blob([new Uint8Array(await pdf.save())], { type: "application/pdf" });
}
