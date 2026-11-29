import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { chromium } from "playwright";
import { hashPassword } from "../server/security.ts";

async function localPort() {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  return port;
}

async function scanImage(page, png) {
  const [picker] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.locator("#image-action").click(),
  ]);
  const [response] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === "/api/check-in" && r.request().method() === "POST"),
    picker.setFiles(png),
  ]);
  assert.equal(response.status(), 200);
  await page.locator("#next-ticket").waitFor();
  return response.json();
}

async function checkIcon(page, symbol, color) {
  const icon = page.locator(".result-icon");
  assert.ok(await icon.isVisible(), "The scan result icon should be visible");
  assert.equal(await icon.locator("use").getAttribute("href"), "/icons.svg#" + symbol);
  const rgb = await icon.evaluate(el => getComputedStyle(el).color);
  const [red, green, blue] = rgb.match(/\d+/g).map(Number);
  assert.ok(color === "green" ? green > Math.max(red, blue) : red > Math.max(green, blue), `Expected ${color}, got ${rgb}`);
}

test("a downloaded PDF admits its holder once through the public image picker", { timeout: 90_000 }, async t => {
  const port = await localPort();
  const origin = `http://127.0.0.1:${port}`;
  const password = randomBytes(24).toString("hex");
  const passwordHash = await hashPassword(password);
  const directory = await mkdtemp(join(tmpdir(), "checkin-browser-"));
  const app = spawn(process.execPath, ["server/index.ts"], {
    env: {
      ...process.env, HOST: "127.0.0.1", PORT: String(port), APP_ORIGIN: origin,
      DATABASE_PATH: join(directory, "checkin.sqlite"),
      ADMIN_PASSWORD_HASH: passwordHash, TICKET_SIGNING_KEY: randomBytes(32).toString("hex"),
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(app, "exit");
  let browser;
  t.after(async () => {
    try {
      await browser?.close();
    } finally {
      app.kill();
      await exited;
      await rm(directory, { recursive: true, force: true });
    }
  });
  const output = createInterface({ input: app.stdout });
  const [line] = await once(output, "line", { signal: AbortSignal.timeout(10_000) });
  assert.equal(line, `Check-in listening on port ${port}`);

  browser = await chromium.launch();
  const options = { viewport: { width: 375, height: 812 } };
  const admin = await browser.newPage(options);
  const name = "آزمایش پذیرش";
  await admin.goto(origin + "/admin");
  await admin.locator("#password").fill(password);
  await admin.locator("#login-button").click();
  await admin.locator("#holder-name").fill(name);
  await admin.locator("#phone").fill("۰۹۱۲۳۴۵۶۷۸۹");
  const [download] = await Promise.all([admin.waitForEvent("download"), admin.locator("#issue-button").click()]);
  const pdf = join(directory, "ticket.pdf");
  const raster = join(directory, "ticket");
  await download.saveAs(pdf);
  execFileSync("pdftoppm", ["-singlefile", "-r", "150", "-png", pdf, raster]);
  await admin.close();

  // newPage creates a fresh context with no admin session.
  const scanner = await browser.newPage(options);
  await scanner.goto(origin + "/scan");
  assert.deepEqual(await scanImage(scanner, raster + ".png"), { status: "accepted", name });
  assert.equal(await scanner.locator("#scan-description").innerText(), name);
  await checkIcon(scanner, "check", "green");

  await scanner.locator("#next-ticket").click();
  assert.deepEqual(await scanImage(scanner, raster + ".png"), { status: "already_checked_in" });
  assert.match(await scanner.locator("#scan-description").innerText(), /قبلاً/);
  await checkIcon(scanner, "cross", "red");
});
