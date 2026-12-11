// The panel also runs on macOS 11 (Safari 14 WebKit). One regex it cannot parse stops the
// whole bundle: the page draws, but nothing completes and Enter does nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../src/app.ts", import.meta.url));

test("the page bundle has no regex lookbehind (Safari < 16.4 cannot parse it)", () => {
  const out = buildSync({ entryPoints: [entry], bundle: true, format: "esm", target: "es2022", write: false, logLevel: "silent" });
  const lines = out.outputFiles[0].text.split("\n");
  const hits = lines.flatMap((l, i) => (/\(\?<[=!]/.test(l) ? [`${i + 1}: ${l.trim().slice(0, 120)}`] : []));
  assert.deepEqual(hits, []);
});
