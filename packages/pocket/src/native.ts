// The line engine for a native face (the Superbar iPhone app): the same line.ts / model.ts / rows.ts /
// ask.ts the page uses, bundled as public/line.js (an IIFE, global `ClflyLine`) and evaluated in
// JavaScriptCore, so completion needs no round trip per keystroke over the tailnet. The engine stays
// the one engine; the native app only draws what this returns and makes the HTTP calls it names.
//
// Contract: plain JSON in, plain JSON out. `ClflyLine.call(name, argsJson)` returns a JSON string,
// so a host can decode with Codable. No timers, no fetch, no DOM: the host does I/O and pacing.
//
// host ──setTrees(manifest)──▶ engine
// host ──view(line)──▶ {candidates, needs[], search?}   needs: lists to fetch with POST /api/exec
// host ──put(key, exec result)──▶ engine; view again
// host ──enter(line, i) / take / submit──▶ {run:{tree, argv, line}} → POST /api/run, or {line}
// host ──result(GET /api/runs/:id)──▶ {kind: rows | value | text | ask, rows[].actions[].line}

import { completeFromArgv, selectCompletions } from "@clfly/core/complete";
import {
  accept,
  analyze,
  candidates,
  isQuick,
  onEnter,
  quickCandidates,
  quickLines,
  typedChoices,
  typedSource,
  type Candidate,
  type Choice,
  type LineState,
} from "../../raycast/src/lib/line";
import { DEFAULT_POLICY } from "../../raycast/src/lib/live";
import {
  buildArgv,
  chainsFor,
  rowAccessories,
  rowSubtitle,
  rowTitle,
  shapeOutput,
  type Chain,
  type FormValues,
  type Route,
  type Shaped,
  type Tree,
} from "../../raycast/src/lib/model";
import { answerArgv, inputRequired } from "./ask";
import { remoteUrl } from "./remote";
import { actionLine, rowActions, typedRows } from "./rows";

export const VERSION = 1;

// --- state: the trees and the lists fetched for them ---------------------------

let trees: Tree[] = [];
const CHOICE_TTL = 60_000;
const lists = new Map<string, { list: Choice[]; at: number }>();
const pickers = new Map<string, (json: unknown) => Choice[]>();
let hits: { key: string; query: string; shaped?: Shaped; error?: string } | undefined;

/** The manifest's trees (`GET /api/manifest` → `.trees`). Fetched lists stay; they are keyed by argv. */
export function setTrees(next: Tree[]): { trees: number } {
  trees = Array.isArray(next) ? next : [];
  return { trees: trees.length };
}

/** An exec result the host fetched for a need (`POST /api/exec`), or null when the request failed. */
export interface ExecResult {
  code: number;
  json?: unknown;
  error?: string;
}

/** Store the list a need asked for. A failed fetch stores an empty list so it is not asked for again at once. */
export function put(key: string, res: ExecResult | null, now = Date.now()): { key: string; n: number } {
  const pick = pickers.get(key);
  let list: Choice[] = [];
  if (pick && res && res.code === 0) {
    try {
      list = pick(res.json);
    } catch {
      list = [];
    }
  }
  lists.set(key, { list, at: now });
  return { key, n: list.length };
}

/** Store live-search hits for `search.key` (from view). Stale keys are ignored. */
export function putHits(key: string, query: string, res: ExecResult | null): { key: string; n: number } {
  const ok = !!res && res.code === 0;
  const shaped = ok ? shapeOutput(res!.json) : undefined;
  hits = { key, query, ...(shaped ? { shaped } : { error: res?.error ?? "search failed" }) };
  return { key, n: shaped?.kind === "rows" ? shaped.rows.length : 0 };
}

// --- reading the line -------------------------------------------------------------

/** A list to fetch: `POST /api/exec {tree, argv}`, then `put(key, result)`. */
export interface Need {
  key: string;
  tree: string;
  argv: string[];
}

export interface Ctx {
  /** Recent lines, newest first (quick mode ranks them up). */
  recent?: string[];
  /** Remembered quick-mode picks: query → line. */
  picks?: Record<string, string>;
  now?: number;
}

const keyOf = (tree: string, argv: string[]) => `${tree}\0${JSON.stringify(argv)}`;

function wanted(tree: Tree, argv: string[], pick: (json: unknown) => Choice[], needs: Need[], now: number): Choice[] | undefined {
  const key = keyOf(tree.name, argv);
  pickers.set(key, pick);
  const hit = lists.get(key);
  if ((!hit || now - hit.at > CHOICE_TTL) && !needs.some((n) => n.key === key)) needs.push({ key, tree: tree.name, argv });
  return hit?.list;
}

function slotChoices(s: LineState, needs: Need[], now: number): Choice[] {
  if (s.tree && s.source) {
    const cf = s.source;
    return wanted(s.tree, completeFromArgv(cf, s.tree.name, s.values), (j) => selectCompletions(j, cf) as Choice[], needs, now) ?? [];
  }
  const src = typedSource(trees, s);
  if (!src) return [];
  return wanted(src.tree, src.argv, (j) => typedChoices(j, src), needs, now) ?? [];
}

interface Read {
  state: LineState;
  quick: boolean;
  cands: Candidate[];
  needs: Need[];
}

function read(line: string, ctx: Ctx = {}): Read {
  const now = ctx.now ?? Date.now();
  const state = analyze(trees, line);
  const needs: Need[] = [];
  if (line.trim() === "") return { state, quick: false, cands: candidates(state, trees), needs };
  const quick = isQuick(state);
  const cands = quick
    ? quickCandidates(
        line,
        quickLines(trees, (e) => wanted(e.tree, completeFromArgv(e.cf, e.tree.name, {}), (j) => selectCompletions(j, e.cf) as Choice[], needs, now)),
        { recent: ctx.recent ?? [], picks: ctx.picks ?? {} },
      )
    : candidates(state, trees, slotChoices(state, needs, now));
  return { state, quick, cands, needs };
}

function sectionTitle(s: LineState, quick: boolean): string {
  if (quick) return "Commands";
  switch (s.slot.kind) {
    case "tree":
      return "Trees";
    case "segment":
      return s.slot.positional ? `Commands or ‹${s.slot.positional}›` : "Commands";
    case "positional":
      return `‹${s.slot.name}›${s.source ? ` from ${s.source.cmd}` : ""}`;
    case "flag":
      return "Flags";
    case "flagValue":
      return `--${s.slot.flag.name}`;
    default:
      return s.runnable ? "Ready" : "";
  }
}

/** The grey remainder of a candidate after what was typed (ghost text), or "". */
function rest(s: LineState, c: Candidate): string {
  if (!s.prefix || !["tree", "segment", "choice", "flag", "value"].includes(c.kind)) return "";
  return c.text.toLowerCase().startsWith(s.prefix.toLowerCase()) ? c.text.slice(s.prefix.length) : "";
}

export interface RowView {
  title: string;
  subtitle?: string;
  accessories: Array<[string, string]>;
  /** What the row chains into: each rewrites the line (`submit` it to run when it is complete). */
  actions: Array<{ label: string; description?: string; line: string }>;
}

function rowView(row: unknown, chains: Chain[]): RowView {
  const sub = rowSubtitle(row);
  return {
    title: rowTitle(row),
    ...(sub ? { subtitle: sub } : {}),
    accessories: rowAccessories(row),
    actions: rowActions(chains, row).map((a) => ({ label: a.label, ...(a.description ? { description: a.description } : {}), line: actionLine(a) })),
  };
}

/** The live search a line asks for (`pm search dune`), keyed so a host drops answers to an older one. */
function liveOf(s: LineState): { key: string; query: string; tree: string; argv: string[] } | undefined {
  const { tree, route, params, values } = s;
  if (!s.live || !tree || !route) return undefined;
  const extra: FormValues = route.flags.some((f) => f.name === "limit") && !values.limit ? { limit: "25" } : {};
  const key = `${tree.name} ${route.path.join(" ")} ${JSON.stringify({ ...values, query: undefined })}`;
  return { key, query: s.live, tree: tree.name, argv: buildArgv(route, params, { ...values, ...extra, query: s.live }) };
}

/** Everything a face draws for a line: candidates (with ghost remainders), what to fetch, the live search. */
export function view(line: string, ctx: Ctx = {}) {
  const { state, quick, cands, needs } = read(line, ctx);
  const search = liveOf(state);
  const h = search && hits?.key === search.key ? hits : undefined;
  const chains = h?.shaped && state.tree && state.route ? chainsFor(state.tree, state.route, h.shaped, { trees, args: state.values }) : [];
  return {
    line,
    prefix: state.prefix,
    empty: line.trim() === "",
    quick,
    title: sectionTitle(state, quick),
    candidates: cands.map((c) => ({ ...c, rest: rest(state, c) })),
    hint: state.hint,
    runnable: state.runnable,
    destructive: state.destructive,
    ...(state.error ? { error: state.error } : {}),
    needs,
    ...(search ? { search: { ...search, policy: DEFAULT_POLICY } } : {}),
    ...(h
      ? {
          hits: {
            query: h.query,
            ...(h.error ? { error: h.error } : {}),
            rows: h.shaped?.kind === "rows" ? h.shaped.rows.slice(0, 100).map((r) => rowView(r, chains)) : [],
          },
        }
      : {}),
  };
}

// --- acting on the line -----------------------------------------------------------

export interface RunSpec {
  tree: string;
  argv: string[];
  line: string;
  destructive: boolean;
  /** Run for its side effect (`dash open film`): a successful result has nothing to read. */
  handsOff: boolean;
}

function handsOff(route?: Route): boolean {
  const last = route ? [...route.path].reverse().find((seg) => !seg.startsWith(":")) : undefined;
  return last === "open";
}

function runSpec(s: LineState): RunSpec | undefined {
  if (!s.tree || !s.route || !s.runnable || !s.argv) return undefined;
  return { tree: s.tree.name, argv: s.argv, line: s.line.trim(), destructive: s.destructive, handsOff: handsOff(s.route) };
}

type Act = { run: RunSpec; pick?: { query: string; line: string } } | { line: string; pick?: { query: string; line: string } } | { error: string };

/** ↵ on candidate `index` of `view(line)`: run the line it completes, or the next line to edit. */
export function enter(line: string, index: number, ctx: Ctx = {}): Act {
  const { state, quick, cands } = read(line, ctx);
  const c = cands[index];
  if (!c) return { error: "no such candidate" };
  if (c.kind === "search") {
    // Words that are not a command run as a terminal runs them, so the tree's questions come back.
    const tree = state.tree;
    const route = tree?.routes.find((r) => r.path.length === 1 && r.path[0] === c.text);
    const query = tree && c.line ? c.line.slice(`${tree.name} ${c.text} `.length).trim() : "";
    if (!tree || !route || !query) return { error: "nothing to search" };
    return { run: { tree: tree.name, argv: [c.text, query], line: line.trim(), destructive: false, handsOff: false } };
  }
  const pick = quick && c.kind === "line" && c.line ? { pick: { query: line.trim().toLowerCase(), line: c.text } } : {};
  const r = onEnter(trees, state, c);
  if ("run" in r) {
    const spec = runSpec(r.run);
    return spec ? { run: spec, ...pick } : { error: r.run.hint.length ? `needs ${r.run.hint.join(", ")}` : "cannot run yet" };
  }
  return { line: r.line, ...pick };
}

/** ⇥ on candidate `index`: the line with that word taken (never runs). */
export function take(line: string, index: number, ctx: Ctx = {}): { line: string } {
  const { state, cands } = read(line, ctx);
  const c = cands[index];
  if (!c || c.kind === "run") return { line };
  return { line: accept(state, c) };
}

/** Run the line as typed (the run key, a recent line, a row action's line): a run, or what is missing. */
export function submit(line: string): { run: RunSpec } | { error: string; hint: string[] } {
  const s = analyze(trees, line);
  const spec = runSpec(s);
  if (spec) return { run: spec };
  return { error: s.error ?? (s.hint.length ? `needs ${s.hint.join(", ")}` : "not a complete command"), hint: s.hint };
}

// --- a finished run ---------------------------------------------------------------

function routeFor(tree: Tree, argv: string[]): Route | undefined {
  const words = argv.filter((w) => !w.startsWith("-"));
  let best: Route | undefined;
  for (const r of tree.routes) {
    if (r.path.length > words.length) continue;
    if (!r.path.every((s, i) => s.startsWith(":") || s === words[i])) continue;
    if (!best || r.path.length > best.path.length) best = r;
  }
  return best;
}

function argsOf(route: Route, argv: string[]): Record<string, string> {
  const words = argv.filter((w) => !w.startsWith("-")).slice(route.path.length);
  const out: Record<string, string> = {};
  route.positionals
    .filter((p) => p.source !== "path")
    .forEach((p, i) => {
      if (words[i] !== undefined) out[p.name] = words[i]!;
    });
  return out;
}

/** `GET /api/runs/:id`, as served. */
export interface RunFull {
  id: string;
  tree: string;
  argv: string[];
  line: string;
  status: "running" | "done" | "failed" | "input-required";
  stdout?: string;
  stderr?: string;
  json?: unknown;
  error?: string;
}

/** How to show a run: its question, its rows with their actions, a value, or text. */
export function result(run: RunFull) {
  const tree = trees.find((t) => t.name === run.tree);
  const route = tree ? routeFor(tree, run.argv ?? []) : undefined;
  const base = {
    id: run.id,
    line: run.line,
    status: run.status,
    handsOff: run.status === "done" && handsOff(route),
    ...(run.error ? { error: run.error } : {}),
    ...(run.status === "done" && remoteUrl(run.json) ? { url: remoteUrl(run.json) } : {}),
  };
  const ask = run.status === "input-required" ? inputRequired(run.json) : undefined;
  if (ask) {
    return {
      ...base,
      kind: "ask" as const,
      answers: ask.answers,
      questions: ask.questions.map((q) => ({
        key: q.key,
        message: q.message,
        initial: q.initial,
        choices: q.choices.map((c) => ({
          key: c.key,
          label: c.label,
          ...(c.hint ? { hint: c.hint } : {}),
          ...(c.row !== undefined ? { row: rowView(c.row, []) } : {}),
        })),
      })),
    };
  }
  if (run.json !== undefined) {
    const shaped = shapeOutput(run.json);
    if (shaped.kind === "rows") {
      const chains = tree && route ? chainsFor(tree, route, shaped, { trees, args: argsOf(route, run.argv ?? []) }) : [];
      return {
        ...base,
        kind: "rows" as const,
        typed: typedRows(route, shaped.rows),
        extras: shaped.extras,
        rows: shaped.rows.slice(0, 200).map((r) => rowView(r, chains)),
      };
    }
    return { ...base, kind: "value" as const, value: shaped.value, text: JSON.stringify(shaped.value, null, 2) };
  }
  return { ...base, kind: "text" as const, text: [run.stdout, run.stderr].filter((t) => t?.trim()).join("\n").trim() };
}

/** The argv that reruns a stopped run with every answer so far (POST /api/run with the same line). */
export function answer(argv: string[], answers: Record<string, string>): { argv: string[] } {
  return { argv: answerArgv(argv, answers) };
}

// --- one entry point for a JSON-only host ------------------------------------------

const API: Record<string, (...args: any[]) => unknown> = { setTrees, put, putHits, view, enter, take, submit, result, answer };

/** `call("view", '["pm se"]')` → JSON string. Errors come back as `{"error": "..."}`, never a throw. */
export function call(name: string, argsJson = "[]"): string {
  try {
    const fn = API[name];
    if (!fn) return JSON.stringify({ error: `no function ${name}` });
    const args = JSON.parse(argsJson);
    return JSON.stringify(fn(...(Array.isArray(args) ? args : [args])) ?? null);
  } catch (e) {
    return JSON.stringify({ error: e instanceof Error ? e.message : String(e) });
  }
}
