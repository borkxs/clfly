import assert from "node:assert/strict";
import { test } from "node:test";
import { execArgv } from "../exec.mjs";

/** An exec that records the options it was given and finishes at once. */
function recorder() {
  const seen = [];
  const exec = (_file, _args, options, done) => {
    seen.push(options);
    done(null, "", "");
  };
  return { seen, exec };
}

test("a panel run has no time limit, so a pm download past 10 minutes is not killed", async () => {
  const { seen, exec } = recorder();
  await execArgv("pm", ["download", "big.mkv"], { exec });
  // execFile treats timeout 0 as no limit; the old default was 10 minutes.
  assert.equal(seen[0].timeout, 0);
});

test("a caller that sets a limit still gets it", async () => {
  const { seen, exec } = recorder();
  await execArgv("clfly", ["manifest", "--json"], { timeoutMs: 60_000, exec });
  assert.equal(seen[0].timeout, 60_000);
});

test("a real run finishes and reports its output", async () => {
  const res = await execArgv(process.execPath, ["-e", "setTimeout(() => console.log('{\"ok\":true}'), 50)"]);
  assert.equal(res.code, 0);
  assert.deepEqual(res.json, { ok: true });
});
