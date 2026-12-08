import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer as httpServer } from "node:http";
import { createServer as tcpServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const client = join(root, "apps/client");
const scratch = join(root, "artifacts", `recipe-${randomUUID()}`);
const route = join(client, "app/recipe-harness.tsx");
const dist = join(client, "dist");
const savedDist = join(scratch, "original-dist");
const dotnet = join(root, "src/NomNomCam.Api/bin/Debug/net10.0/NomNomCam.Api.dll");
const loopback = "127.0.0.1";
const model = "recipe-fixture:small";
const mount = "/nomnomcam";
const browser = process.env.NOMNOMCAM_TEST_BROWSER ?? "chromium";
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !/^(?:NomNomCam[:_]|BASE_URL$|ASPNETCORE_|DOTNET_)/i.test(name)));
const messages = [];
let app;
let smtp;
let http;
let harnessCreated = false;
let buildingFixture = false;

try {
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  Object.assign(env, { TMPDIR: scratch, TMP: scratch, TEMP: scratch, BASE_URL: mount, EXPO_NO_DOTENV: "1" });
  command("dotnet", ["build", "src/NomNomCam.Api", "--no-restore", "--verbosity", "quiet"], root);
  writeFileSync(route, 'export { default } from "../test/fixtures/recipe-intake-screen";\n', { flag: "wx" });
  harnessCreated = true;
  if (existsSync(dist)) renameSync(dist, savedDist);
  buildingFixture = true;
  command("npm", ["run", "export:web"], client);
  renameSync(dist, join(scratch, "wwwroot"));
  mkdirSync(join(scratch, "contracts"));
  cpSync(join(root, "contracts/openapi.v1.json"), join(scratch, "contracts/openapi.v1.json"));
  cpSync(join(root, "contracts/examples/rice-correction.v1.json"), join(scratch, "contracts/rice-correction.v1.json"));
  rmSync(route);
  harnessCreated = false;

  smtp = tcpServer(mail);
  http = httpServer(mock);
  const [smtpPort, fixturePort] = await Promise.all([listen(smtp), listen(http)]);
  app = spawn("dotnet", [dotnet, "--urls", `http://${loopback}:0`], {
    cwd: scratch, stdio: ["ignore", "pipe", "pipe"],
    env: { ...env,
      NomNomCam__Identity__AllowLoopbackHttp: "true",
      NomNomCam__Identity__Smtp__Host: loopback,
      NomNomCam__Identity__Smtp__Port: String(smtpPort),
      NomNomCam__Identity__Smtp__From: "fixture@example.test",
      NomNomCam__Identity__Smtp__EnableStartTls: "false",
      NomNomCam__AI__Enabled: "true",
      NomNomCam__AI__Routes__AnalyzePhoto: "local",
      NomNomCam__AI__Profiles__local__Driver: "Ollama",
      NomNomCam__AI__Profiles__local__Endpoint: `http://${loopback}:${fixturePort}`,
      NomNomCam__AI__Profiles__local__Model: model,
    },
  });
  const origin = await ready(app);
  await new Promise((resolve, reject) => {
    const test = spawn(process.execPath, ["--test", "test/recipe-intake.test.mjs"], {
      cwd: client, stdio: "inherit", env: { ...env, NOMNOMCAM_TEST_BROWSER: browser, NOMNOMCAM_BROWSER_TMP: scratch,
        RECIPE_URL: `${origin}${mount}`, RECIPE_MAILPIT_URL: `http://${loopback}:${fixturePort}` },
    });
    test.once("error", reject);
    test.once("exit", (code) => code === 0 ? resolve() : reject(new Error("Mounted recipe acceptance failed.")));
  });
} finally {
  if (app && app.exitCode === null) {
    const exited = new Promise((resolve) => app.once("exit", resolve));
    app.kill();
    await exited;
  }
  http?.close();
  smtp?.close();
  if (harnessCreated) rmSync(route, { force: true });
  if (buildingFixture) rmSync(dist, { recursive: true, force: true });
  if (existsSync(savedDist)) renameSync(savedDist, dist);
  rmSync(scratch, { recursive: true, force: true });
}

function command(bin, args, cwd) {
  const result = spawnSync(bin, args, { cwd, env, stdio: "inherit" });
  if (result.error || result.status !== 0) throw result.error ?? new Error(`${bin} failed (${result.status}).`);
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, loopback, () => resolve(server.address().port));
  });
}

async function ready(server) {
  let log = "";
  const record = (data) => { log = (log + data).slice(-6000); };
  server.stdout.on("data", record);
  server.stderr.on("data", record);
  for (let attempt = 0; attempt < 80 && server.exitCode === null; attempt++) {
    const origin = /Now listening on: (http:\/\/127\.0\.0\.1:\d+)/.exec(log)?.[1];
    if (origin && await fetch(`${origin}${mount}/health/ready`, { signal: AbortSignal.timeout(1000) })
      .then(({ ok }) => ok, () => false)) return origin;
    await delay(250);
  }
  throw new Error(`The isolated app did not become ready.\n${log}`);
}

function mail(socket) {
  let input = "";
  let recipient;
  let data;
  socket.setTimeout(5000, () => socket.destroy());
  socket.on("error", () => {});
  socket.setEncoding("utf8");
  socket.write("220 recipe-fixture SMTP\r\n");
  socket.on("data", (chunk) => {
    input += chunk;
    while (input.includes("\r\n")) {
      const end = input.indexOf("\r\n");
      const line = input.slice(0, end);
      input = input.slice(end + 2);
      if (data) {
        if (line === ".") {
          messages.push({ ID: randomUUID(), To: [{ Address: recipient }], Text: data.join("\n") });
          data = undefined;
          socket.write("250 OK\r\n");
        } else data.push(line);
      } else if (/^(EHLO|HELO|MAIL FROM:|RSET)/.test(line)) socket.write("250 recipe-fixture\r\n");
      else if (line.startsWith("RCPT TO:")) {
        recipient = /^RCPT TO:<([a-z0-9._-]+@example\.test)>$/i.exec(line)?.[1];
        socket.write(recipient ? "250 OK\r\n" : "550 Synthetic recipients only\r\n");
      } else if (line === "DATA" && recipient) {
        data = [];
        socket.write("354 End with a dot\r\n");
      } else if (line === "QUIT") socket.end("221 Bye\r\n");
      else socket.write("550 Unsupported in test fixture\r\n");
    }
  });
}

async function mock(request, response) {
  const reply = (value) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
  if (request.url === "/api/v1/messages") return reply({ messages: messages.map(({ ID, To }) => ({ ID, To })) });
  if (request.url?.startsWith("/api/v1/message/")) {
    const message = messages.find(({ ID }) => ID === request.url.split("/").at(-1));
    if (message) return reply(message);
  }
  if (request.url === "/api/tags") return reply({ models: [{ model }] });
  if (request.url === "/api/show") return reply({ capabilities: ["completion", "vision"] });
  if (request.url === "/api/chat") {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (json.model !== model || json.format.$id !== "urn:nomnomcam:schema:recipe-extraction:v1")
        return response.writeHead(422).end();
      const user = json.messages[1];
      let facts;
      if (user.images?.length === 1 && Buffer.from(user.images[0], "base64").subarray(0, 3).equals(Buffer.from([255, 216, 255]))) {
        facts = { title: "Buttered onions", reportedServings: 4, ingredients: [
          { name: "raw onions", amount: "1", unit: "cup" }, { name: "salted butter", amount: "2", unit: "tbsp" },
        ] };
      } else if (user.content === "Pantry supper\nZemara powder to taste") {
        facts = { title: "Pantry supper", reportedServings: null,
          ingredients: [{ name: "Zemara powder", amount: "to taste", unit: null }] };
      }
      if (facts) return reply({ model, done: true, message: { role: "assistant", content: JSON.stringify(facts) } });
    } catch {
      return response.writeHead(422).end();
    }
  }
  response.writeHead(404).end();
}
