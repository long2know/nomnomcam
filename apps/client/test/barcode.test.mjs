import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { launchTestBrowser } from "./browser-helpers.mjs";

const require = createRequire(import.meta.url);
const client = fileURLToPath(new URL("../", import.meta.url));
const apiDll = fileURLToPath(new URL("../../../src/NomNomCam.Api/bin/Debug/net10.0/NomNomCam.Api.dll", import.meta.url));
const mount = "/nomnomcam";
const oreo = "044000032029";
const ean = "3501940287003";

test("barcode pixels stay local, and only explicit use emits an unlogged label-backed row", { timeout: 120_000 }, async (t) => {
  const browser = await launchTestBrowser(t, process.env.CHROMIUM_PATH);
  const { origin, database, mail, log } = await startFixture(t);
  const page = await browser.newPage({ locale: "en-US" });
  page.setDefaultTimeout(8_000);
  await signIn(page.request, origin, mail);

  const traffic = [];
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("request", (request) => {
    // WebKit reports reads of in-browser object URLs as requests too.
    if (!request.url().startsWith(`blob:${origin}/`)) traffic.push({
      url: request.url(), method: request.method(), body: request.postData(),
    });
  });
  await page.addInitScript((bars) => {
    const proof = window.barcodeProof = { blobs: new Set(), tracks: [], cameraCalls: [], denyCamera: true, pausePhoto: false };
    const createUrl = URL.createObjectURL.bind(URL);
    const revokeUrl = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (blob) => {
      const url = createUrl(blob);
      proof.blobs.add(url);
      return url;
    };
    URL.revokeObjectURL = (url) => {
      proof.blobs.delete(url);
      revokeUrl(url);
    };
    const decode = HTMLImageElement.prototype.decode;
    HTMLImageElement.prototype.decode = function () {
      return proof.pausePhoto ? new Promise((resolve) => { proof.resumePhoto = resolve; }) : decode.call(this);
    };
    const getUserMedia = async ({ audio, video }) => {
      proof.cameraCalls.push({ audio, video, denied: proof.denyCamera });
      if (audio !== false || !video || proof.denyCamera) throw new DOMException("Test permission denied", "NotAllowedError");
      const frame = document.createElement("canvas");
      frame.width = (bars.length + 24) * 4;
      frame.height = 140;
      const context = frame.getContext("2d");
      let frameNumber = 0;
      const paint = () => {
        context.fillStyle = frameNumber++ % 2 ? "#fff" : "#fefefe";
        context.fillRect(0, 0, frame.width, frame.height);
        context.fillStyle = "black";
        for (let x = 0; x < bars.length; x++) if (bars[x] === "1") context.fillRect((x + 12) * 4, 20, 4, 100);
      };
      paint();
      let stream;
      try { stream = frame.captureStream(10); }
      catch (error) { proof.cameraFailure = String(error); throw error; }
      const track = stream.getVideoTracks()[0];
      proof.tracks.push(track);
      const timer = setInterval(() => {
        if (track.readyState === "ended") { clearInterval(timer); return; }
        paint();
      }, 50);
      return stream;
    };
    Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia }, configurable: true });
  }, eanBars(ean));
  await page.goto(`${origin}${mount}/`);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const digits = page.getByRole("textbox", { name: "Barcode digits" });
  const emitted = page.getByTestId("emitted-items");
  const proveNoPhotos = () => page.waitForFunction(() => window.barcodeProof.blobs.size === 0);
  await button("Scan barcode").click();

  const photo = await uploadPng(page, [[...eanBars(`0${oreo}`)].map((bar) => bar === "1")], "upc");
  await attach(page, photo);
  const oreoTitle = page.getByRole("heading", { name: "CHOCOLATE SANDWICH COOKIES, CHOCOLATE" });
  await oreoTitle.waitFor();
  await proveNoPhotos();
  await page.getByText("OREO · GTIN 00044000032029", { exact: true }).waitFor();
  await page.getByText(/FoodData Central Global Branded · fdc-2500691 · 2023-03-16/).waitFor();
  await page.getByText("USDA label nutrition per 100 g", { exact: true }).waitFor();
  for (const nutrient of ["Calories: 471 kcal", "Carbs: 73.5 g", "Protein: 2.94 g", "Fat: 20.6 g"]) {
    await page.getByText(nutrient, { exact: true }).waitFor();
  }
  const amount = page.getByRole("textbox", { name: "Amount eaten" });
  const use = button("Use in draft");
  assert.equal(await amount.inputValue(), "");
  assert.equal(await use.isDisabled(), true);
  assert.equal(await emitted.textContent(), "[]");
  await amount.fill("1.2345");
  assert.equal(await use.isDisabled(), true);
  await page.getByRole("combobox", { name: "Amount unit" }).selectOption({ label: "Label serving (34 g)" });
  await amount.fill("0.5");
  await use.click();
  const [item] = JSON.parse(await emitted.textContent());
  assert.deepEqual([item.mode, item.id, item.included, item.catalog.quantity, item.catalog.unit, item.catalog.food.foodId,
    item.catalog.food.version], ["lookup", undefined, true, "0.5", "label_serving", "fdc-2500691", 1]);
  assert.equal(JSON.parse(await emitted.textContent()).length, 1);
  await amount.waitFor({ state: "detached" });

  await button("Scan barcode").click();
  await button("Open barcode camera").click();
  await page.getByText(/Camera not available or permission denied/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.barcodeProof.cameraCalls), [
    { audio: false, video: { facingMode: { ideal: "environment" } }, denied: true },
  ]);
  await digits.fill(`0${oreo}`);
  await button("Find product").click();
  await oreoTitle.waitFor();
  await digits.fill("044000032028");
  await button("Find product").click();
  await page.getByText(/valid check digit/).waitFor();
  await oreoTitle.waitFor({ state: "detached" });
  await digits.fill("99999999999997");
  await button("Find product").click();
  await page.getByText(/No supported packaged label matches/).waitFor();
  assert.equal(await use.count(), 0);

  // This real QR contains a valid UPC; its payload still must never become a lookup.
  const { BarcodeFormat, QRCodeWriter } = require("@zxing/library");
  const qr = new QRCodeWriter().encode(oreo, BarcodeFormat.QR_CODE, 29, 29, new Map());
  const qrRows = Array.from({ length: qr.getHeight() }, (_, y) => Array.from({ length: qr.getWidth() }, (_, x) => qr.get(x, y)));
  await attach(page, await uploadPng(page, qrRows, "not-a-product"));
  await page.getByText(/No readable UPC or EAN barcode/).waitFor();
  await proveNoPhotos();

  await page.evaluate(() => { window.barcodeProof.pausePhoto = true; });
  await attach(page, photo);
  await page.waitForFunction(() => window.barcodeProof.blobs.size === 1 && !!window.barcodeProof.resumePhoto);
  await button("Cancel barcode capture").click();
  await proveNoPhotos();
  await page.evaluate(() => { window.barcodeProof.resumePhoto(); window.barcodeProof.denyCamera = false; });

  await button("Open barcode camera").click();
  await button("Read current frame").click().catch(async (error) => {
    const state = await page.evaluate(() => {
      const video = document.querySelector("video");
      return {
        message: document.querySelector('[role="alert"]')?.textContent,
        calls: window.barcodeProof.cameraCalls,
        failure: window.barcodeProof.cameraFailure,
        tracks: window.barcodeProof.tracks.map((track) => track.readyState),
        preview: [video.hidden, video.readyState, video.muted, video.videoWidth],
      };
    });
    throw new Error(`Synthetic camera did not start: ${JSON.stringify(state)}`, { cause: error });
  });
  await page.getByRole("heading", { name: "BOVETTI CHOCOLATIER, DARK CHOCOLATE WITH VIOLET FLOWERS" }).waitFor();
  await page.getByText("BOVETTI CHOCOLATIER · GTIN 03501940287003", { exact: true }).waitFor();
  await page.waitForFunction(() => window.barcodeProof.tracks[0]?.readyState === "ended");
  await button("Open barcode camera").click();
  await button("Read current frame").waitFor();
  await button("Leave intake").click();
  await page.waitForFunction(() => window.barcodeProof.tracks[1]?.readyState === "ended");
  assert.equal(await page.locator("video").count(), 0);

  assert.deepEqual(pageErrors, []);
  const expectedPaths = ["/", "/_expo/fixture.js", "/api/v1/auth/session", ...["00044000032029", "00044000032029", "99999999999997", "03501940287003"]
    .map((code) => `/api/v1/foods/barcode?code=${code}`)];
  assert.deepEqual(traffic, expectedPaths.map((path) => ({ url: `${origin}${mount}${path}`, method: "GET", body: null })));
  assert.doesNotMatch(log(), /00044000032029|99999999999997|03501940287003/);
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    for (const table of ["diary_drafts", "diary_meals", "diary_confirmations"]) {
      assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count, 0, table);
    }
  } finally { db.close(); }
});

function eanBars(code) {
  const digits = ["0001101", "0011001", "0010011", "0111101", "0100011", "0110001", "0101111", "0111011", "0110111", "0001011"];
  const parity = ["LLLLLL", "LLGLGG", "LLGGLG", "LLGGGL", "LGLLGG", "LGGLLG", "LGGGLL", "LGLGLG", "LGLGGL", "LGGLGL"];
  const right = (digit) => digits[digit].replace(/[01]/g, (bit) => bit === "0" ? "1" : "0");
  const left = [...code.slice(1, 7)].map((digit, i) => parity[code[0]][i] === "L" ? digits[digit] : [...right(digit)].reverse().join(""));
  return `101${left.join("")}01010${[...code.slice(7)].map(right).join("")}101`;
}

async function uploadPng(page, pixels, name) {
  const png = await page.evaluate((pixels) => {
    const canvas = document.createElement("canvas");
    const matrix = pixels.length !== 1;
    canvas.width = (pixels[0].length + 24) * 5;
    canvas.height = matrix ? (pixels.length + 24) * 5 : 155;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "black";
    pixels.forEach((row, y) => row.forEach((black, x) => {
      if (black) ctx.fillRect((x + 12) * 5, matrix ? (y + 12) * 5 : 20, 5, matrix ? 5 : 115);
    }));
    return canvas.toDataURL("image/png").split(",")[1];
  }, pixels);
  return { name: `${name}.png`, mimeType: "image/png", buffer: Buffer.from(png, "base64") };
}

async function attach(page, photo) {
  const picker = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Upload barcode photo", exact: true }).click();
  await (await picker).setFiles(photo);
}

async function startFixture(t) {
  const root = join(client, ".cache", `barcode-proof-${randomUUID()}`);
  const web = join(root, "wwwroot");
  await mkdir(join(web, "_expo"), { recursive: true, mode: 0o700 });
  await mkdir(join(root, "contracts"), { mode: 0o700 });
  let host;
  const mail = localMailbox();
  t.after(async () => {
    if (host?.exitCode === null && host.signalCode === null) {
      host.kill("SIGTERM");
      await once(host, "exit");
    }
    if (mail.server.listening) await mail.close();
    await rm(root, { recursive: true, force: true });
  });

  const env = {
    PATH: process.env.PATH, DOTNET_ROOT: process.env.DOTNET_ROOT, HOME: root,
    TMPDIR: root, TMP: root, TEMP: root, BASE_URL: mount, CI: "1",
    EXPO_NO_DOTENV: "1", EXPO_NO_TELEMETRY: "1",
  };
  await promisify(execFile)(process.execPath, [
    require.resolve("expo/bin/cli"), "export:embed", "--platform", "web", "--entry-file", "test/barcode-harness.tsx",
    "--bundle-output", join(web, "_expo/fixture.js"), "--assets-dest", web, "--dev", "false", "--minify", "false",
    "--skip-server", "--max-workers", "2",
  ], { cwd: client, env, timeout: 60_000 });
  await Promise.all([
    writeFile(join(web, "build-base.json"), JSON.stringify({ baseUrl: mount })),
    writeFile(join(web, "index.html"), `<!doctype html><html lang="en"><meta charset="utf-8"><link rel="icon" href="data:,"><body><div id="root"></div><script src="${mount}/_expo/fixture.js"></script></body></html>`),
    copyFile(new URL("../../../contracts/openapi.v1.json", import.meta.url), join(root, "contracts/openapi.v1.json")),
    copyFile(new URL("../../../contracts/examples/rice-correction.v1.json", import.meta.url), join(root, "contracts/rice-correction.v1.json")),
  ]);
  mail.server.listen(0, "127.0.0.1");
  await once(mail.server, "listening");
  host = spawn("dotnet", [apiDll, "--contentRoot", root], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"], env: {
      ...env, ASPNETCORE_URLS: "http://127.0.0.1:0",
      NomNomCam__Accounts__Enabled: "true", NomNomCam__Identity__AllowLoopbackHttp: "true",
      NomNomCam__Smtp__Enabled: "true", NomNomCam__Smtp__Security: "none", NomNomCam__Smtp__Host: "127.0.0.1",
      NomNomCam__Smtp__Port: String(mail.server.address().port), NomNomCam__Smtp__From: "fixture@example.test",
    },
  });
  let log = "";
  host.stdout.on("data", (chunk) => { log += chunk; });
  host.stderr.on("data", (chunk) => { log += chunk; });
  for (let i = 0; i < 160 && host.exitCode === null; i++) {
    const origin = /Now listening on: (http:\/\/127\.0\.0\.1:\d+)/.exec(log)?.[1];
    if (origin && (await fetch(`${origin}${mount}/health/ready`, { signal: AbortSignal.timeout(2000) })).ok) {
      return { origin, database: join(root, "data/nomnomcam.db"), mail, log: () => log };
    }
    await sleep(50);
  }
  assert.fail(`Loopback API did not start. Run dotnet build first.\n${log}`);
}

function localMailbox() {
  const mailbox = { code: undefined };
  const sockets = new Set();
  mailbox.server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.setEncoding("utf8");
    socket.write("220 barcode-test SMTP\r\n");
    let buffer = "", message = null;
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (let newline; (newline = buffer.indexOf("\r\n")) >= 0;) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 2);
        if (message !== null) {
          if (line === ".") {
            mailbox.code = /Your NomNomCam code is ([0-9]{6})/.exec(message)?.[1];
            message = null;
            socket.write("250 queued\r\n");
          } else message += `${line}\n`;
        } else if (line === "DATA") {
          message = "";
          socket.write("354 Send data\r\n");
        } else if (line === "QUIT") socket.end("221 Bye\r\n");
        else socket.write("250 OK\r\n");
      }
    });
  });
  mailbox.close = () => new Promise((resolve) => {
    mailbox.server.close(resolve);
    for (const socket of sockets) socket.destroy();
  });
  return mailbox;
}

async function signIn(request, origin, mailbox) {
  const auth = `${origin}${mount}/api/v1/auth`;
  const bootstrap = await request.get(`${auth}/session`);
  const session = await bootstrap.json();
  assert.equal(session.available, true);
  const headers = { Origin: origin, "X-CSRF-Token": session.csrfToken };
  const issue = await request.post(`${auth}/code`, { headers, data: { email: "barcode-browser@example.test", purpose: "sign_in" } });
  assert.equal(issue.status(), 202);
  const { challengeId } = await issue.json();
  assert.match(mailbox.code, /^[0-9]{6}$/);
  const verify = await request.post(`${auth}/verify`, { headers, data: { challengeId, code: mailbox.code } });
  assert.equal(verify.status(), 200);
}
