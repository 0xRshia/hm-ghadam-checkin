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

const attendeeA = { name: "آزمایش پذیرش", phone: "۰۹۱۲۳۴۵۶۷۸۹" };
const attendeeB = { name: "آزمایش صدور", phone: "۰۹۱۲۳۴۵۶۷۸۰" };
const ticketsPath = "/api/admin/tickets";
const checkInPath = "/api/check-in";
const viewport = { width: 375, height: 812 };

async function selectImage(page, png) {
  const [picker] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.locator("#image-action").click(),
  ]);
  await picker.setFiles(png);
}

async function scanImage(page, png) {
  const [response] = await Promise.all([
    page.waitForResponse(new URL(checkInPath, page.url()).href),
    selectImage(page, png),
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

async function fixture(t) {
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
  const admin = await browser.newPage({ viewport });
  await admin.goto(origin + "/admin");
  await admin.locator("#password").fill(password);
  await Promise.all([admin.waitForResponse(origin + ticketsPath), admin.locator("#login-button").click()]);
  return { admin, browser, directory, origin };
}

async function submitIssue(page, attendee) {
  await page.locator("#holder-name").fill(attendee.name);
  await page.locator("#phone").fill(attendee.phone);
  await page.locator("#issue-button").click();
}

async function issue(page, attendee) {
  const [download, response] = await Promise.all([
    page.waitForEvent("download"),
    page.waitForResponse(r => new URL(r.url()).pathname === ticketsPath && r.request().method() === "POST"),
    submitIssue(page, attendee),
  ]);
  assert.ok(response.ok());
  return { download, issued: await response.json() };
}

async function renderTicket(download, raster) {
  const pdf = raster + ".pdf";
  await download.saveAs(pdf);
  execFileSync("pdftoppm", ["-singlefile", "-r", "150", "-png", pdf, raster]);
  return raster + ".png";
}

async function loseCommittedResponse(page, path, act) {
  const url = new URL(path, page.url()).href;
  let committed;
  await page.route(url, async route => {
    const response = await route.fetch();
    committed = { status: response.status(), body: await response.json() };
    await route.abort("connectionreset");
  }, { times: 1 });
  await Promise.all([
    page.waitForEvent("requestfailed", r => r.method() === "POST" && r.url() === url),
    act(),
  ]);
  return committed;
}

test("retrying a lost issue response after another issue and reload recovers the original ticket", { timeout: 90_000 }, async t => {
  const { admin } = await fixture(t);
  const original = await loseCommittedResponse(admin, ticketsPath, () => submitIssue(admin, attendeeA));
  assert.equal(original.status, 201);
  await admin.locator("#issue-message").waitFor();
  const other = await issue(admin, attendeeB);
  await admin.reload();
  const recovered = await issue(admin, attendeeA);
  assert.equal(recovered.issued.ticket.id, original.body.ticket.id);
  assert.equal(recovered.issued.qr, original.body.qr);

  const [list] = await Promise.all([
    admin.waitForResponse(r => new URL(r.url()).pathname === ticketsPath && r.request().method() === "GET"),
    admin.locator("#refresh").click(),
  ]);
  assert.deepEqual((await list.json()).tickets.map(ticket => [ticket.id, ticket.name]), [
    [other.issued.ticket.id, attendeeB.name], [original.body.ticket.id, attendeeA.name],
  ]);
  await admin.locator("#refresh:enabled").waitFor();
  assert.deepEqual(await admin.locator("#tickets .ticket-name").allTextContents(), [attendeeB.name, attendeeA.name]);
});

async function expectAdmission(page, image, name) {
  assert.deepEqual(await scanImage(page, image), { status: "accepted", name });
  assert.equal(await page.locator("#scan-description").innerText(), name);
  await checkIcon(page, "check", "green");
}

test("the public scanner recovers a lost admission once across reload and another ticket", { timeout: 90_000 }, async t => {
  const { admin, browser, directory, origin } = await fixture(t);
  const imageA = await renderTicket((await issue(admin, attendeeA)).download, join(directory, "ticket-a"));
  const imageB = await renderTicket((await issue(admin, attendeeB)).download, join(directory, "ticket-b"));
  await admin.close();

  // newPage creates a fresh context with no admin session.
  const scanner = await browser.newPage({ viewport });
  await scanner.goto(origin + "/scan");
  const original = await loseCommittedResponse(scanner, checkInPath, () => selectImage(scanner, imageA));
  assert.deepEqual(original, { status: 200, body: { status: "accepted", name: attendeeA.name } });
  await scanner.locator("#retry-check").waitFor();
  await scanner.reload();
  await expectAdmission(scanner, imageB, attendeeB.name);
  await scanner.locator("#next-ticket").click();
  await expectAdmission(scanner, imageA, attendeeA.name);

  await scanner.locator("#next-ticket").click();
  assert.deepEqual(await scanImage(scanner, imageA), { status: "already_checked_in" });
  assert.match(await scanner.locator("#scan-description").innerText(), /قبلاً/);
  await checkIcon(scanner, "cross", "red");
});
