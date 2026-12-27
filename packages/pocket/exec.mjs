// Running a tree's executable by argv (never a shell), for the engine in server.mjs.
import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { runStatus } from "./run-status.mjs";

/** A launcher started from a hotkey has no shell profile; pick up the usual bins. */
function searchPath() {
  const home = homedir();
  const nvm = join(home, ".nvm", "versions", "node");
  const nvmBins = existsSync(nvm)
    ? readdirSync(nvm)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
        .map((v) => join(nvm, v, "bin"))
    : [];
  const dirs = [
    ...(process.env.PATH ?? "").split(delimiter),
    ...nvmBins,
    join(home, "Library", "pnpm"),
    join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ].filter(Boolean);
  return [...new Set(dirs)].join(delimiter);
}

/**
 * Run an executable with an argv array. `.js`/`.mjs` bins go through node.
 * No time limit unless the caller sets `timeoutMs`: a run from the panel (a `pm download` of a big
 * file) can take far longer than any fixed limit, and killing it leaves a partial file behind.
 */
export function execArgv(bin, argv, { timeoutMs = 0, remote = false, exec = execFile } = {}) {
  const viaNode = /\.(c|m)?js$/.test(bin);
  const started = Date.now();
  return new Promise((resolve) => {
    exec(
      viaNode ? "node" : bin,
      viaNode ? [bin, ...argv] : argv,
      {
        cwd: homedir(),
        // CLFLY_REMOTE: the page is on another device (a phone over the tailnet), so a command that
        // opens something answers with a URL that device can load instead of opening it here.
        env: { ...process.env, PATH: searchPath(), NO_COLOR: "1", FORCE_COLOR: "0", ...(remote ? { CLFLY_REMOTE: "1" } : {}) },
        maxBuffer: 64 * 1024 * 1024,
        timeout: timeoutMs,
      },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        const out = { code, stdout, stderr, ms: Date.now() - started };
        const text = stdout.trim();
        if (text) {
          try {
            out.json = JSON.parse(text);
          } catch {
            /* text output */
          }
        }
        if (code !== 0 && runStatus(out) !== "input-required") out.error = errorMessage(stderr) ?? err?.message ?? `exited ${code}`;
        resolve(out);
      },
    );
  });
}

function errorMessage(stderr) {
  const start = stderr.indexOf("{");
  if (start >= 0) {
    try {
      const body = JSON.parse(stderr.slice(start));
      if (body?.error?.message) return body.error.message;
    } catch {
      /* fall through */
    }
  }
  return stderr.trim().split("\n").filter(Boolean).pop();
}
