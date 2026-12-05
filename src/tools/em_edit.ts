import { z } from "zod";
import { BOM, commitAll, type PlannedWrite, readText, serialized } from "../edit/commit.js";
import { guardPath, writeRules } from "../edit/guard.js";
import { type Hunk, isCrlf, planHunks, renderDiff, type Span } from "../edit/plan.js";
import { loadPermissionRules } from "../permissions/settings.js";
import { describeRun, execute } from "../sandbox/execute.js";
import { cleanStderr, processOutput } from "../sandbox/output.js";
import { recordStat } from "../stats/record.js";
import { getStorage } from "../storage/index.js";
import { defineTool, errorResult, RUNS_CODE, text } from "./types.js";

const MAX_FILE_BYTES = 5_000_000;
/** Code files the graph parses; an edit queues them for re-parsing like a native Edit does. */
const GRAPH_FILE = /\.(m?[jt]sx?|c[jt]s|py|pyi|go|php)$/;

const HunkSchema = z.object({
  target: z
    .string()
    .min(1)
    .describe("Exact text to replace; must occur once in range unless replace_all"),
  replacement: z.string().describe("Text to put in its place (empty deletes the target)"),
  replace_all: z.boolean().optional().describe("Replace every occurrence"),
  start_line: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Only occurrences starting on or after this line"),
  end_line: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Only occurrences starting on or before this line"),
});

const FileEdit = z.object({
  path: z.string().min(1).describe("Project-relative path"),
  hunks: z
    .array(HunkSchema)
    .min(1)
    .optional()
    .describe(
      "Replacements in an existing file; all located in the original text, none may overlap",
    ),
  create: z.string().optional().describe("The whole content of a new file (instead of hunks)"),
  overwrite: z.boolean().optional().describe("With create: replace the file if it exists"),
});

interface FilePlan {
  rel: string;
  write?: PlannedWrite;
  spans?: Span[];
  /** The original text, for the diff. */
  original?: string;
  note: string;
  errors: string[];
}

export const emEdit = defineTool({
  name: "em_edit",
  annotations: RUNS_CODE,
  description:
    "Edit several files in one call, all or nothing. Each file takes hunks ({target, replacement}) located in the original text, or `create` for a new file. Every hunk is checked before anything is written: a target that is missing (the error names the closest line, or a whitespace difference), occurs more than once (the error lists the lines), or overlaps another hunk stops the whole call with nothing changed, unless best_effort, which writes the files that are valid and reports the rest. Keeps CRLF, BOM and file permissions; writes stay inside the project and never touch .git, Claude settings or hooks, or files an Edit/Write/Read deny rule covers. `verify` runs a shell command after writing (checked against Bash rules; files stay written if it fails). dry_run plans without writing; diff returns the changes.",
  schema: {
    edits: z.array(FileEdit).min(1).max(200),
    verify: z
      .string()
      .min(1)
      .optional()
      .describe("Shell command to run after writing, such as a typecheck"),
    verify_timeout_ms: z
      .number()
      .int()
      .min(1000)
      .max(600_000)
      .optional()
      .describe("default 120000"),
    best_effort: z
      .boolean()
      .optional()
      .describe("Write the valid files even if others fail (default: any failure writes nothing)"),
    dry_run: z.boolean().optional().describe("Plan and report, write nothing, skip verify"),
    diff: z.boolean().optional().describe("Include a compact diff of the changes"),
    max_tokens: z
      .number()
      .int()
      .min(100)
      .max(20_000)
      .optional()
      .describe("budget for the diff and the verify output (default 2000)"),
  },
  handler: async (args, ctx) => {
    const started = Date.now();
    const cap = ctx.config.edit.maxFiles;
    if (args.edits.length > cap)
      return errorResult(`too many files: ${args.edits.length} (edit.maxFiles is ${cap})`);
    const paths = args.edits.map((e) => e.path);
    if (new Set(paths).size !== paths.length)
      return errorResult("the same path appears twice; put all of a file's hunks in one entry");

    const rules = writeRules(loadPermissionRules(ctx.root), ctx.root);
    const plans: FilePlan[] = args.edits.map((e): FilePlan => {
      const g = guardPath(ctx.root, e.path, rules);
      if (!g.ok) return { rel: e.path, note: "", errors: [`${e.path}: ${g.error}`] };
      const bad = (msg: string): FilePlan => ({
        rel: g.rel,
        note: "",
        errors: [`${g.rel}: ${msg}`],
      });
      if ((e.hunks === undefined) === (e.create === undefined))
        return bad("give either hunks or create");
      const existing = readText(g.abs, MAX_FILE_BYTES);

      if (e.create !== undefined) {
        const exists = !("error" in existing) || existing.error !== "file not found";
        if (exists && !e.overwrite) return bad("exists; pass overwrite: true to replace it");
        if (exists && "error" in existing) return bad(`cannot overwrite: ${existing.error}`);
        const bom = !("error" in existing) && existing.bom;
        const before = "error" in existing ? null : (existing.bom ? BOM : "") + existing.text;
        const lines =
          e.create === "" ? 0 : e.create.split("\n").length - (e.create.endsWith("\n") ? 1 : 0);
        return {
          rel: g.rel,
          write: { abs: g.abs, before, after: (bom ? BOM : "") + e.create },
          note: before === null ? `new file, ${lines} line(s)` : `overwritten, ${lines} line(s)`,
          errors: [],
        };
      }
      if ("error" in existing) return bad(existing.error);
      const planned = planHunks(
        g.rel,
        existing.text,
        (e.hunks as Array<z.infer<typeof HunkSchema>>).map(
          (h): Hunk => ({
            target: h.target,
            replacement: h.replacement,
            replaceAll: h.replace_all,
            startLine: h.start_line,
            endLine: h.end_line,
          }),
        ),
      );
      if (!planned.ok) return { rel: g.rel, note: "", errors: planned.errors };
      const prefix = existing.bom ? BOM : "";
      return {
        rel: g.rel,
        write: { abs: g.abs, before: prefix + existing.text, after: prefix + planned.content },
        spans: planned.spans,
        original: existing.text,
        note: `${planned.spans.map((s) => `L${s.line} (-${s.removedLines} +${s.addedLines})`).join(", ")}${isCrlf(existing.text) ? " · CRLF kept" : ""}`,
        errors: [],
      };
    });

    const failed = plans.filter((p) => p.errors.length);
    const good = plans.filter((p) => p.write);
    const errorLines = failed.flatMap((p) => p.errors.map((e) => `- ${e}`));
    if (failed.length && !args.best_effort) {
      return errorResult(
        `em_edit: nothing written, ${failed.length} of ${plans.length} file(s) failed\n${errorLines.join("\n")}`,
      );
    }
    if (!good.length) return errorResult(`em_edit: nothing to write\n${errorLines.join("\n")}`);

    const report: string[] = [];
    let wrote = false;
    if (args.dry_run) {
      report.push(`em_edit (dry run): ${good.length} file(s) would change, nothing written`);
    } else {
      try {
        await serialized(() => commitAll(good.map((p) => p.write as PlannedWrite)));
        wrote = true;
      } catch (err) {
        const left = (err as { rollbackFailures?: string[] }).rollbackFailures ?? [];
        return errorResult(
          `em_edit: nothing written: ${(err as Error).message}${left.length ? `\nROLLBACK INCOMPLETE, check these files: ${left.join(", ")}` : ""}`,
        );
      }
      const db = getStorage(ctx);
      for (const p of good) if (GRAPH_FILE.test(p.rel)) db.reindexQueuePush(p.rel, "em_edit");
      report.push(
        `em_edit: ${good.length} file(s) written${failed.length ? `, ${failed.length} failed` : ""}`,
      );
    }
    for (const p of good) report.push(`  ${p.rel}  ${p.note}`);
    if (failed.length) report.push("failed (best_effort):", ...errorLines);

    const budget = (args.max_tokens ?? 2000) * 4;
    if (args.diff) {
      const diffs = good
        .map((p) =>
          p.spans && p.original !== undefined ? renderDiff(p.rel, p.original, p.spans) : "",
        )
        .filter(Boolean)
        .join("\n");
      report.push(
        diffs.length > budget
          ? `${diffs.slice(0, budget)}\n… diff truncated; raise max_tokens`
          : diffs,
      );
    }

    let isError = false;
    if (args.verify && wrote) {
      try {
        const r = await execute(ctx, {
          language: "shell",
          code: args.verify,
          timeoutMs: args.verify_timeout_ms ?? 120_000,
        });
        const stderr = cleanStderr(r.stderr);
        const processed = await processOutput(getStorage(ctx), ctx, {
          stdout: r.stdout,
          stderr,
          title: `em_edit verify: ${args.verify.slice(0, 60)}`,
          source: "exec",
          maxTokens: args.max_tokens,
        });
        isError = r.exitCode !== 0;
        report.push(
          `${isError ? "VERIFY FAILED (the files above ARE written; fix forward)" : "verify passed"}: ${describeRun({ ...r, stderr })}`,
        );
        if (processed.text) report.push(processed.text);
      } catch (err) {
        isError = true;
        report.push(`VERIFY NOT RUN (the files above ARE written): ${(err as Error).message}`);
      }
    }
    const out = report.join("\n");
    recordStat(ctx, "em_edit", {
      rawChars: 0,
      returnedChars: out.length,
      durationMs: Date.now() - started,
    });
    return isError ? { ...text(out), isError: true } : text(out);
  },
  available: (config) => config.edit.enabled,
});
