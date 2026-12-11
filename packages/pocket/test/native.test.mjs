import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { build } from "esbuild";

// public/line.js as the Superbar app runs it: the IIFE evaluated in a bare context, no fetch, no
// timers, no DOM, no module system (JavaScriptCore gives none of them), driven only through
// ClflyLine.call(name, argsJson) → JSON string.
const here = dirname(fileURLToPath(import.meta.url));
let call;
before(async () => {
  const out = join(mkdtempSync(join(tmpdir(), "pocket-line-")), "line.js");
  await build({
    entryPoints: [join(here, "..", "src", "native.ts")],
    bundle: true,
    format: "iife",
    globalName: "ClflyLine",
    target: "es2020",
    outfile: out,
    logLevel: "silent",
  });
  const ctx = vm.createContext({});
  vm.runInContext(readFileSync(out, "utf8"), ctx);
  assert.equal(typeof ctx.ClflyLine.call, "function");
  call = (name, ...args) => JSON.parse(ctx.ClflyLine.call(name, JSON.stringify(args)));
});

const { trees } = JSON.parse(readFileSync(join(here, "../../raycast/test/fixtures/manifest.json"), "utf8"));
// The fixture's pm add completes from `hits[].magnet`; live pm hits carry one, the saved file only the hash.
const saved = JSON.parse(readFileSync(join(here, "../../raycast/test/pm-search-dune.json"), "utf8"));
const dune = { ...saved, hits: saved.hits.map((h) => ({ ...h, magnet: `magnet:?xt=urn:btih:${h.infoHash}` })) };

test("setTrees, then the empty line lists the trees", () => {
  assert.deepEqual(call("setTrees", trees), { trees: trees.length });
  const v = call("view", "");
  assert.equal(v.empty, true);
  assert.deepEqual(
    v.candidates.map((c) => c.text),
    trees.map((t) => t.name),
  );
});

test("typing completes the word under the cursor, with the ghost remainder", () => {
  call("setTrees", trees);
  const v = call("view", "pm se");
  const c = v.candidates.find((x) => x.text === "search");
  assert.ok(c, "pm search is offered");
  assert.equal(c.rest, "arch");
  assert.equal(v.title, "Commands");
  assert.deepEqual(call("take", "pm se", v.candidates.indexOf(c)), { line: "pm search " });
});

test("a live search names its exec, and the hits chain into pm add (the phone's pm → add → scan)", () => {
  call("setTrees", trees);
  const v = call("view", "pm search dune part two");
  assert.equal(v.search.tree, "pm");
  assert.equal(v.search.query, "dune part two");
  assert.ok(v.search.argv.includes("dune part two"));
  assert.ok(v.search.policy.debounceMs > 0, "the host paces with the engine's policy");
  assert.equal(v.hits, undefined, "no hits until the host puts them");

  call("putHits", v.search.key, v.search.query, { code: 0, json: dune });
  const h = call("view", "pm search dune part two").hits;
  assert.equal(h.rows.length, dune.hits.length);
  assert.match(h.rows[0].title, /Dune\.Part\.Two/);
  const add = h.rows[0].actions.find((a) => a.label === "pm add");
  assert.ok(add, "a hit chains into pm add");
  assert.match(add.line, /^pm add /);

  const withWatch = `${add.line}--watch`;
  const s = call("submit", withWatch);
  assert.equal(s.run.tree, "pm");
  assert.equal(s.run.argv[0], "add");
  assert.ok(s.run.argv.includes("--watch"));
  assert.equal(s.run.destructive, false);

  const scan = call("submit", "plex scan");
  assert.deepEqual([scan.run.tree, scan.run.argv[0]], ["plex", "scan"]);
});

test("a completeFrom slot asks the host for its list once, then completes from what it put", () => {
  call("setTrees", trees);
  const v = call("view", "dash open ");
  assert.equal(v.needs.length, 1);
  const [need] = v.needs;
  assert.equal(need.tree, "dash");
  call("put", need.key, { code: 0, json: { dashboards: [{ id: "film", status: "up" }, { id: "chartbook", status: "down" }] } });
  const after = call("view", "dash open ");
  assert.deepEqual(after.needs, [], "a fresh list is not asked for again");
  assert.deepEqual(after.candidates.map((c) => c.text), ["film", "chartbook"], "choices come from the list the host put");
  assert.deepEqual(call("put", need.key, null), { key: need.key, n: 0 }, "a failed fetch stores an empty list");
});

test("enter runs a complete line, takes a word otherwise; submit says what is missing", () => {
  call("setTrees", trees);
  const v = call("view", "plex sc");
  const i = v.candidates.findIndex((c) => c.text === "scan");
  const r = call("enter", "plex sc", i);
  assert.ok("run" in r || "line" in r);
  const missing = call("submit", "pm add");
  assert.match(missing.error, /magnet/);
});

test("a stopped run comes back as its question; answer reruns with --answer", () => {
  call("setTrees", trees);
  const run = {
    id: "a1",
    tree: "pm",
    argv: ["search", "dune"],
    line: "pm search dune",
    status: "input-required",
    json: {
      resultType: "input_required",
      inputRequests: { release: { message: "Select a release", choices: [{ key: "0", label: "Dune 2160p", row: dune.hits[0] }] } },
    },
  };
  const res = call("result", run);
  assert.equal(res.kind, "ask");
  assert.equal(res.questions[0].message, "Select a release");
  assert.match(res.questions[0].choices[0].row.title, /Dune/);
  assert.deepEqual(call("answer", run.argv, { release: "0" }), { argv: ["search", "dune", "--answer", "release=0"] });
});

test("a finished run's rows carry their actions; a remote URL comes back for the phone to open", () => {
  call("setTrees", trees);
  const rows = call("result", { id: "b", tree: "pm", argv: ["search", "dune"], line: "pm search dune", status: "done", json: dune });
  assert.equal(rows.kind, "rows");
  assert.ok(rows.rows[0].actions.some((a) => a.line.startsWith("pm add ")));
  const open = call("result", {
    id: "c",
    tree: "dash",
    argv: ["open", "film"],
    line: "dash open film",
    status: "done",
    json: { remote: true, url: "https://example.ts.net/film" },
  });
  assert.equal(open.url, "https://example.ts.net/film");
  assert.equal(open.handsOff, true);
  const text = call("result", { id: "d", tree: "plex", argv: ["scan"], line: "plex scan", status: "failed", stdout: "", stderr: "plex is down", error: "plex is down" });
  assert.equal(text.kind, "text");
  assert.equal(text.error, "plex is down");
});

test("call never throws: unknown names and bad JSON come back as errors", () => {
  assert.match(call("nope").error, /no function/);
});
