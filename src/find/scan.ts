import { spawn } from "node:child_process";

/**
 * Content search for em_find runs in a child process. A JavaScript regex cannot be interrupted, so
 * a pattern with catastrophic backtracking (`(a+)+$`) would hang the MCP server; a child can be
 * killed. One child serves every content query of a call, and a file is read once for all of them.
 * The child is plain JavaScript in a string so it needs nothing from the bundle, and it gets a
 * bare environment.
 */

export interface ScanQuery {
  source: string;
  /** `i` or empty; never `g` or `y`, which make `test` stateful. */
  flags: string;
  /** `content` collects matching lines, `files` stops at a file's first match, `count` counts lines per file. */
  output: "content" | "files" | "count";
  context: number;
  limit: number;
}

export interface ScanHit {
  p: string;
  l: number;
  t: string;
  /** False for a context line. */
  h: boolean;
}

export interface ScanQueryResult {
  hits: ScanHit[];
  /** `files` and `count` modes: path and matching-line count (1 in `files` mode). */
  files: Array<{ p: string; n: number }>;
  /** Stopped at `limit`; there is more. */
  truncated: boolean;
}

export interface ScanResult {
  results: ScanQueryResult[];
  scanned: number;
  /** The deadline passed before every file was read. */
  partial: boolean;
}

export interface ScanJob {
  root: string;
  /** Each file with the indexes of the queries that apply to it. */
  files: Array<[string, number[]]>;
  queries: ScanQuery[];
  maxBytes: number;
  deadlineMs: number;
}

const MAX_LINE = 2000;
const MAX_TEXT = 300;

const CHILD = String.raw`
const fs = require("node:fs");
const path = require("node:path");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { input += c; });
process.stdin.on("end", () => {
  const job = JSON.parse(input);
  const qs = job.queries.map((q) => ({
    q, re: new RegExp(q.source, q.flags), hits: [], files: [], count: 0, truncated: false,
  }));
  const deadline = Date.now() + job.deadlineMs;
  let scanned = 0, partial = false;
  for (const [rel, ids] of job.files) {
    if (Date.now() > deadline) { partial = true; break; }
    let buf;
    try {
      const abs = path.join(job.root, rel);
      const st = fs.lstatSync(abs);
      if (!st.isFile() || st.size > job.maxBytes) continue;
      buf = fs.readFileSync(abs);
    } catch (e) { continue; }
    if (buf.subarray(0, 8000).includes(0)) continue;
    scanned++;
    const lines = buf.toString("utf8").split("\n");
    for (const id of ids) {
      const s = qs[id];
      const q = s.q;
      if (s.truncated) continue;
      const found = [];
      let n = 0;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].length > ${MAX_LINE} ? lines[i].slice(0, ${MAX_LINE}) : lines[i];
        if (!s.re.test(line)) continue;
        n++;
        if (q.output === "files") break;
        if (q.output === "content") {
          found.push(i);
          if (s.count + found.length >= q.limit) break;
        }
      }
      if (n === 0) continue;
      if (q.output === "content") {
        const keep = new Map();
        for (const i of found) {
          for (let j = Math.max(0, i - q.context); j <= Math.min(lines.length - 1, i + q.context); j++) {
            if (j === i || !keep.has(j)) keep.set(j, j === i);
          }
        }
        for (const [j, h] of [...keep].sort((a, b) => a[0] - b[0])) {
          s.hits.push({ p: rel, l: j + 1, t: lines[j].replace(/\r$/, "").slice(0, ${MAX_TEXT}), h });
        }
        s.count += found.length;
        if (s.count >= q.limit) s.truncated = true;
      } else {
        s.files.push({ p: rel, n });
        s.count++;
        if (s.count >= q.limit) s.truncated = true;
      }
    }
  }
  process.stdout.write(JSON.stringify({
    results: qs.map((s) => ({ hits: s.hits, files: s.files, truncated: s.truncated })),
    scanned, partial,
  }));
});
`;

/** Run `job` in a child. Rejects when the child outlives the deadline by `graceMs` or fails. */
export function scanFiles(job: ScanJob, graceMs = 3000): Promise<ScanResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", CHILD], {
      cwd: job.root,
      env: { PATH: process.env.PATH ?? "" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    let size = 0;
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done(() =>
        reject(
          new Error(
            "search timed out: the pattern may backtrack catastrophically; use a simpler pattern or a text query",
          ),
        ),
      );
    }, job.deadlineMs + graceMs);
    child.stdout.on("data", (c: Buffer) => {
      size += c.length;
      if (size > 32 * 1024 * 1024) {
        child.kill("SIGKILL");
        done(() =>
          reject(new Error("search output too large; narrow it with path, glob or limit")),
        );
      } else out.push(c);
    });
    child.stderr.on("data", () => {});
    child.on("error", (e) => done(() => reject(e)));
    child.on("close", (code) =>
      done(() => {
        if (code !== 0) return reject(new Error(`search failed (exit ${code})`));
        try {
          resolve(JSON.parse(Buffer.concat(out).toString("utf8")) as ScanResult);
        } catch {
          reject(new Error("search returned unreadable output"));
        }
      }),
    );
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(job));
  });
}

/** A literal as a regex source: every metacharacter escaped. */
export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
}
