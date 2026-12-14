import assert from "node:assert/strict";
import { test } from "node:test";
import { manifestCache } from "../manifest.mjs";
import { runningTwin } from "../run-status.mjs";

const argv = ["search", "thor 1080p 2011", "--answer", "hit=74bb", "--answer", "dest=movie"];

test("the same argv still running is found, so a double submit does not start it again", () => {
  const going = { id: "a", tree: "pm", argv, status: "running" };
  assert.equal(runningTwin([going], "pm", [...argv]), going);
});

test("a finished run, another tree or other answers are not a twin", () => {
  assert.equal(runningTwin([{ tree: "pm", argv, status: "failed" }], "pm", argv), undefined);
  assert.equal(runningTwin([{ tree: "tv", argv, status: "running" }], "pm", argv), undefined);
  assert.equal(runningTwin([{ tree: "pm", argv: argv.slice(0, 4), status: "running" }], "pm", argv), undefined);
});

test("loads that arrive during a manifest load share it", async () => {
  let calls = 0;
  let release;
  const gate = new Promise((r) => (release = r));
  const load = manifestCache(async () => (calls++, await gate, { code: 0, json: { trees: [{ name: "pm" }] } }));
  const both = [load(), load()];
  release();
  const [a, b] = await Promise.all(both);
  assert.equal(calls, 1);
  assert.equal(a, b);
  assert.equal(a.trees.length, 1);
});
