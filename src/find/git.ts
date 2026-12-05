import { spawnSync } from "node:child_process";

/**
 * Read-only git for em_find, by allowlist: a subcommand and each flag must be named here. Nothing
 * that prints file contents is allowed (`diff` must ask for names or counts), so a tracked file a
 * `Read` deny rule protects cannot be read this way. History belongs to em_history.
 */
const STATUS =
  /^(-s|--short|-b|--branch|--porcelain(=v[12])?|-u(no|normal|all)?|--untracked-files(=(no|normal|all))?|--ahead-behind|--no-ahead-behind)$/;
const LS_FILES =
  /^(-c|--cached|-o|--others|-m|--modified|-d|--deleted|--exclude-standard|--full-name|--directory)$/;
const DIFF =
  /^(--cached|--staged|--stat(=\d+)?|--name-only|--name-status|--numstat|--shortstat|--summary|--no-renames|--diff-filter=[A-Za-z]+)$/;
const DIFF_SUMMARY = /^(--stat(=\d+)?|--name-only|--name-status|--numstat|--shortstat|--summary)$/;
const REV_PARSE = /^(--short(=\d+)?|--abbrev-ref|--show-toplevel|--is-inside-work-tree|--verify)$/;

const FLAGS: Record<string, RegExp> = {
  status: STATUS,
  "ls-files": LS_FILES,
  diff: DIFF,
  "rev-parse": REV_PARSE,
};

/** A revision, range (`a..b`, `a...b`) or path: no option, no absolute path, no `..` directory, no `:` blob syntax. */
function plainOperand(t: string): boolean {
  return (
    /^[\w@^~{}.,/+-]+$/.test(t) &&
    !t.startsWith("-") &&
    !t.startsWith("/") &&
    !/(^|\/)\.\.(\/|$)/.test(t)
  );
}

export interface GitCommand {
  args: string[];
}

/** The argv for a query such as `status --short` or `diff --name-only main...HEAD`, or an error naming what is not allowed. */
export function parseGit(pattern: string): GitCommand | { error: string } {
  if (/["'`$;|&<>\\\n\r]/.test(pattern))
    return { error: "quotes, pipes, redirects and shell syntax are not allowed" };
  const tokens = pattern.trim().split(/\s+/).filter(Boolean);
  if (tokens[0] === "git") tokens.shift();
  const sub = tokens.shift();
  const flagRe = sub ? FLAGS[sub] : undefined;
  if (!sub || !flagRe)
    return {
      error: `git ${sub ?? ""}: only ${Object.keys(FLAGS).join(", ")} are allowed (em_history covers log, blame and branches)`,
    };
  const args: string[] = [];
  let pathspec = false;
  for (const t of tokens) {
    if (t === "--") {
      pathspec = true;
      args.push(t);
    } else if (!pathspec && t.startsWith("-")) {
      if (!flagRe.test(t)) return { error: `git ${sub}: flag ${t} is not allowed` };
      args.push(t);
    } else if (plainOperand(t)) {
      args.push(t);
    } else {
      return { error: `git ${sub}: operand ${t} is not allowed` };
    }
  }
  if (sub === "diff" && !args.some((a) => DIFF_SUMMARY.test(a)))
    return {
      error:
        "git diff must be --stat, --name-only, --name-status, --numstat, --shortstat or --summary: file contents are not shown here",
    };
  // Fixed options before the subcommand: no pager, no optional locks, no fsmonitor hook; diff never runs an external program.
  const lead = ["--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false"];
  const extra = sub === "diff" ? ["--no-ext-diff", "--no-textconv"] : [];
  return { args: [...lead, sub, ...extra, ...args] };
}

export function runGit(root: string, cmd: GitCommand): { stdout: string; error?: string } {
  const r = spawnSync("git", cmd.args, {
    cwd: root,
    encoding: "utf8",
    timeout: 10_000,
    maxBuffer: 8 * 1024 * 1024,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
      GIT_PAGER: "cat",
    },
  });
  if (r.error) return { stdout: "", error: r.error.message };
  if (r.status !== 0)
    return { stdout: r.stdout ?? "", error: (r.stderr || "git failed").trim().slice(0, 300) };
  return { stdout: r.stdout ?? "" };
}
