import { statSync } from "node:fs";
import { z } from "zod";
import { compileGlob, listFiles, type ProjectFiles } from "../find/files.js";
import { fitSections } from "../find/fit.js";
import { rankPaths } from "../find/fuzzy.js";
import { parseGit, runGit } from "../find/git.js";
import {
  escapeRegExp,
  type ScanQuery,
  type ScanQueryResult,
  type ScanResult,
  scanFiles,
} from "../find/scan.js";
import { loadPermissionRules } from "../permissions/settings.js";
import { recordStat } from "../stats/record.js";
import { defineTool, errorResult, READ_ONLY, text } from "./types.js";

const DEFAULT_LIMIT = 30;
const DEFAULT_MAX_TOKENS = 2000;
/** The longest a content search runs before it returns what it has. */
const SCAN_MS = 5000;
const MAX_FILE_BYTES = 1_000_000;

const Query = z.object({
  type: z
    .enum(["glob", "fuzzy", "text", "regex", "git"])
    .describe(
      "glob: paths by pattern (`*.ts` matches that name anywhere); fuzzy: paths by typed-in letters; text: a literal in file contents; regex: a line-based regular expression in file contents; git: read-only status, ls-files, diff (names or counts) or rev-parse",
    ),
  pattern: z.string().min(1).max(500),
  path: z.string().optional().describe("restrict to this project-relative directory (not for git)"),
  glob: z.string().optional().describe("text/regex: only search files matching this glob"),
  output: z
    .enum(["content", "files", "count"])
    .optional()
    .describe("text/regex: matching lines (default), only file names, or match counts per file"),
  context: z.number().int().min(0).max(5).optional().describe("text/regex: lines around a match"),
  limit: z.number().int().min(1).max(200).optional().describe(`default ${DEFAULT_LIMIT}`),
  case_sensitive: z
    .boolean()
    .optional()
    .describe("text/regex: default is smart-case (sensitive only if the pattern has a capital)"),
  sort: z.enum(["path", "mtime"]).optional().describe("glob: path (default) or newest first"),
});
type Q = z.infer<typeof Query>;

/** `src` or `./src/` as a prefix to match against project-relative paths; undefined when it escapes the root. */
function scopeOf(path: string | undefined): string | undefined | null {
  if (!path) return undefined;
  const p = path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (p === "" || p === ".") return undefined;
  if (p.startsWith("/") || p.split("/").includes("..")) return null;
  return `${p}/`;
}

function header(i: number, q: Q, tail: string): string {
  return `## ${i + 1} ${q.type} ${JSON.stringify(q.pattern)}${q.glob ? ` glob=${q.glob}` : ""}${q.path ? ` in ${q.path}` : ""} — ${tail}`;
}

function mtimeOf(root: string, rel: string): number {
  try {
    return statSync(`${root}/${rel}`).mtimeMs;
  } catch {
    return 0;
  }
}

function exists(root: string, rel: string): boolean {
  try {
    statSync(`${root}/${rel}`);
    return true;
  } catch {
    return false;
  }
}

export const emFind = defineTool({
  name: "em_find",
  annotations: READ_ONLY,
  description:
    'Search the working tree in one call: up to 20 queries of mixed type, answered together. glob and fuzzy find files by name or typed-in letters; text and regex search file contents (line-based, smart-case, .gitignore honoured, files a Read deny rule covers are left out); git runs read-only status, ls-files, diff (--stat/--name-only/…) and rev-parse. Live files, not the index: use it for \'which files match\', recently changed files, unsaved edits and exact strings; use em_search for meaning and em_symbols for definitions. Start broad with output:"files" or "count", then narrow.',
  schema: {
    queries: z.array(Query).min(1).max(20),
    max_tokens: z
      .number()
      .int()
      .min(100)
      .max(20000)
      .optional()
      .describe(`output budget shared by all queries (default ${DEFAULT_MAX_TOKENS})`),
  },
  handler: async (args, ctx) => {
    const started = Date.now();
    const rules = loadPermissionRules(ctx.root);
    let listing: ProjectFiles | undefined;
    const project = () => {
      listing ??= listFiles(ctx.root, rules);
      return listing;
    };
    const scoped = (q: Q): string[] | string => {
      const prefix = scopeOf(q.path);
      if (prefix === null) return `path ${q.path} is outside the project`;
      const files = project().files;
      return prefix ? files.filter((f) => f.startsWith(prefix)) : files;
    };

    const sections: string[][] = new Array(args.queries.length);
    const scanIdx: number[] = [];
    const scanQueries: ScanQuery[] = [];
    const scanFilesFor: string[][] = [];

    args.queries.forEach((q, i) => {
      const limit = q.limit ?? DEFAULT_LIMIT;
      if (q.type === "git") {
        const cmd = parseGit(q.pattern);
        if ("error" in cmd) {
          sections[i] = [header(i, q, `refused: ${cmd.error}`)];
          return;
        }
        const r = runGit(ctx.root, cmd);
        const lines = r.stdout.split("\n").filter((l) => l !== "");
        sections[i] = [
          header(
            i,
            q,
            r.error ? `failed: ${r.error}` : `${lines.length} line${lines.length === 1 ? "" : "s"}`,
          ),
          ...lines,
        ];
        return;
      }
      const files = scoped(q);
      if (typeof files === "string") {
        sections[i] = [header(i, q, `refused: ${files}`)];
        return;
      }
      if (q.type === "glob") {
        let hits: string[];
        try {
          const match = compileGlob(q.pattern);
          hits = files.filter(match);
        } catch (e) {
          sections[i] = [header(i, q, `invalid glob: ${(e as Error).message}`)];
          return;
        }
        hits = hits.filter((f) => exists(ctx.root, f));
        if (q.sort === "mtime") {
          const t = new Map(hits.map((f) => [f, mtimeOf(ctx.root, f)]));
          hits.sort((a, b) => (t.get(b) ?? 0) - (t.get(a) ?? 0) || (a < b ? -1 : 1));
        } else hits.sort();
        const shown = hits.slice(0, limit);
        sections[i] = [
          header(
            i,
            q,
            `${hits.length} file${hits.length === 1 ? "" : "s"}${hits.length > limit ? ` (first ${limit})` : ""}`,
          ),
          ...shown,
        ];
        return;
      }
      if (q.type === "fuzzy") {
        const hits = rankPaths(q.pattern, files, limit * 2)
          .filter((f) => exists(ctx.root, f))
          .slice(0, limit);
        sections[i] = [
          header(i, q, `${hits.length} best match${hits.length === 1 ? "" : "es"}`),
          ...hits,
        ];
        return;
      }
      // text / regex
      const source = q.type === "text" ? escapeRegExp(q.pattern) : q.pattern;
      const sensitive = q.case_sensitive ?? /[A-Z]/.test(q.pattern);
      try {
        new RegExp(source, sensitive ? "" : "i");
      } catch (e) {
        sections[i] = [header(i, q, `invalid regex: ${(e as Error).message}`)];
        return;
      }
      let pool = files;
      if (q.glob) {
        try {
          pool = files.filter(compileGlob(q.glob));
        } catch (e) {
          sections[i] = [header(i, q, `invalid glob: ${(e as Error).message}`)];
          return;
        }
      }
      scanIdx.push(i);
      scanFilesFor.push(pool);
      scanQueries.push({
        source,
        flags: sensitive ? "" : "i",
        output: q.output ?? "content",
        context: q.context ?? 0,
        limit,
      });
    });

    let scan: ScanResult | undefined;
    let scanError: string | undefined;
    if (scanQueries.length) {
      const byFile = new Map<string, number[]>();
      scanFilesFor.forEach((pool, qi) => {
        for (const f of pool) {
          const ids = byFile.get(f);
          if (ids) ids.push(qi);
          else byFile.set(f, [qi]);
        }
      });
      try {
        scan = await scanFiles({
          root: ctx.root,
          files: [...byFile],
          queries: scanQueries,
          maxBytes: MAX_FILE_BYTES,
          deadlineMs: SCAN_MS,
        });
      } catch (e) {
        scanError = (e as Error).message;
      }
    }
    scanIdx.forEach((qIdx, k) => {
      const q = args.queries[qIdx] as Q;
      if (!scan) {
        sections[qIdx] = [header(qIdx, q, `failed: ${scanError}`)];
        return;
      }
      sections[qIdx] = contentSection(qIdx, q, scan.results[k] as ScanQueryResult, scan.partial);
    });

    const notes: string[] = [];
    if (listing) {
      if (listing.withheld)
        notes.push(`${listing.withheld} file(s) withheld by Read permission rules`);
      if (listing.truncated) notes.push("file list cut at 100000 files");
      if (listing.source === "walk") notes.push("not a git repository: .gitignore not applied");
    }
    const budget = (args.max_tokens ?? DEFAULT_MAX_TOKENS) * 4;
    const fitted = fitSections(sections, budget);
    const out = `${fitted.map((s) => s.join("\n")).join("\n\n")}${notes.length ? `\n\n(${notes.join("; ")})` : ""}`;
    recordStat(ctx, "em_find", {
      rawChars: sections.reduce((n, s) => n + s.join("\n").length, 0),
      returnedChars: out.length,
      durationMs: Date.now() - started,
    });
    return scanError && !scan && scanQueries.length === args.queries.length
      ? errorResult(out)
      : text(out);
  },
});

function contentSection(i: number, q: Q, r: ScanQueryResult, partial: boolean): string[] {
  const mode = q.output ?? "content";
  const cut = r.truncated ? " (limit reached)" : partial ? " (time limit reached, partial)" : "";
  if (mode === "content") {
    const hits = r.hits.filter((h) => h.h).length;
    const files = new Set(r.hits.map((h) => h.p)).size;
    const lines: string[] = [];
    let prev: { p: string; l: number } | undefined;
    for (const h of r.hits) {
      if (prev && (prev.p !== h.p || h.l > prev.l + 1) && (q.context ?? 0) > 0) lines.push("--");
      lines.push(`${h.p}${h.h ? ":" : "-"}${h.l}${h.h ? ":" : "-"}${h.t}`);
      prev = h;
    }
    return [
      header(
        i,
        q,
        `${hits} match${hits === 1 ? "" : "es"} in ${files} file${files === 1 ? "" : "s"}${cut}`,
      ),
      ...lines,
    ];
  }
  const rows = r.files.map((f) => (mode === "count" ? `${f.p}:${f.n}` : f.p));
  return [header(i, q, `${r.files.length} file${r.files.length === 1 ? "" : "s"}${cut}`), ...rows];
}
