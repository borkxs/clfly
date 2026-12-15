import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { refusal } from "../guard.mjs";

const json = { "content-type": "application/json" };
const status = (method, headers, opts) => refusal({ method, headers: { host: "127.0.0.1:4180", ...headers } }, { api: true, ...opts })?.status ?? 200;

test("our own page, the phone behind share, and local scripts get through", () => {
  assert.equal(status("POST", { ...json, origin: "http://127.0.0.1:4180", "sec-fetch-site": "same-origin" }), 200);
  const phone = { ...json, host: "localhost:4180", "x-forwarded-host": "mac.tail.ts.net", origin: "https://mac.tail.ts.net" };
  assert.equal(status("POST", phone), 200);
  assert.equal(status("POST", json), 200);
  assert.equal(status("GET", { host: "[::1]:4180" }), 200);
  assert.equal(status("GET", { host: "mac.local:4180" }, { allowedHosts: ["mac.local"] }), 200);
});

test("another site is refused", () => {
  assert.equal(status("POST", { ...json, origin: "https://evil.example" }), 403);
  assert.equal(status("POST", { ...json, origin: "null" }), 403);
  assert.equal(status("POST", { ...json, origin: "http://127.0.0.1:9999" }), 403);
  assert.equal(status("GET", { "sec-fetch-site": "cross-site" }), 403);
  assert.equal(status("POST", { "content-type": "text/plain" }), 415);
  assert.equal(status("POST", {}), 415);
});

test("a rebound DNS name is refused even when Origin matches it", () => {
  assert.equal(status("POST", { ...json, host: "evil.example:4180", origin: "http://evil.example:4180" }), 421);
});

test("a link from another site may still open the page", () => {
  assert.equal(status("GET", { "sec-fetch-site": "cross-site" }, { api: false }), 200);
});

test("the running server refuses before it looks at the command", async (t) => {
  const free = createServer().listen(0, "127.0.0.1");
  await once(free, "listening");
  const { port } = free.address();
  await new Promise((r) => free.close(r));
  const home = mkdtempSync(join(tmpdir(), "pocket-guard-"));
  const child = spawn(process.execPath, [fileURLToPath(new URL("../server.mjs", import.meta.url))], {
    env: { ...process.env, HOME: home, POCKET_PORT: String(port), POCKET_HOST: "", CLFLY_BIN: "/usr/bin/false" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  await once(child.stdout, "data");
  const send = (method, path, headers) =>
    new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => (res.resume(), resolve(res.statusCode)));
      req.on("error", reject);
      req.end(method === "POST" ? "{}" : undefined);
    });
  for (const path of ["/api/run", "/api/exec"]) {
    assert.equal(await send("POST", path, { ...json, origin: "https://evil.example" }), 403);
    assert.equal(await send("POST", path, { "content-type": "text/plain" }), 415);
    assert.equal(await send("POST", path, json), 400); // past the guard: no such tree
  }
  assert.equal(await send("GET", "/api/history", { host: "evil.example" }), 421);
  assert.equal(await send("GET", "/api/history", {}), 200);
});
