import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ProjectContext } from "../context.js";

/** A session start answers in a few seconds; git gets a fraction of that and is skipped, not waited for. */
const GIT_TIMEOUT_MS = 300;
const MAX_SCRIPTS = 10;
const MAX_DIRS = 10;
const MAX_CHILDREN = 6;

/** Directories that say nothing about what the project is. */
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  "target",
  "vendor",
  "venv",
  "__pycache__",
  "tmp",
  "temp",
]);

/** Scripts a session reaches for first; the rest follow in declaration order. */
const SCRIPT_PRIORITY = ["build", "test", "lint", "typecheck", "check", "dev", "start", "format"];

/**
 * `## branch...origin/branch [ahead 1, behind 2]` and the changed-file count from
 * `git status --porcelain=v1 -b`. Untracked files are left out (`-uno`): they are the slow part on
 * a large tree, and the line is orientation, not a status report.
 */
export function parseGitStatus(out: string): string | undefined {
  const [header, ...changes] = out.split("\n").filter(Boolean);
  if (!header?.startsWith("## ")) return undefined;
  const m = header.slice(3).match(/^(?:No commits yet on )?(\S+?)(?:\.\.\.\S+)?(?: \[(.+)\])?$/);
  if (!m) return undefined;
  const branch = m[1] === "HEAD" ? "detached HEAD" : m[1];
  const track = m[2]?.replace("ahead ", "↑").replace("behind ", "↓").replace(/,\s*/g, " ");
  const parts = [`${branch}${track ? ` (${track})` : ""}`];
  parts.push(changes.length ? `${changes.length} changed` : "clean");
  return parts.join(", ");
}

function gitState(root: string): string | undefined {
  const r = spawnSync("git", ["status", "--porcelain=v1", "-b", "-uno"], {
    cwd: root,
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    // A hook has no terminal: never let git wait on a credential or pager prompt.
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
  });
  return r.status === 0 ? parseGitStatus(r.stdout) : undefined;
}

export function orderScripts(names: string[]): string[] {
  const rank = (n: string) => {
    const i = SCRIPT_PRIORITY.indexOf(n);
    return i === -1 ? SCRIPT_PRIORITY.length : i;
  };
  return [...names].sort((a, b) => rank(a) - rank(b)).slice(0, MAX_SCRIPTS);
}

function scriptNames(root: string): string[] {
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      scripts?: Record<string, unknown>;
    };
    return orderScripts(Object.keys(pkg.scripts ?? {}));
  } catch {
    return [];
  }
}

function visibleDirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIP_DIRS.has(e.name))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/** Top-level directories, with the children of `src` (or `lib`/`app`) one level down. */
export function layoutLine(root: string): string | undefined {
  const top = visibleDirs(root);
  if (!top.length) return undefined;
  const shown = top.slice(0, MAX_DIRS).map((d) => {
    if (d !== "src" && d !== "lib" && d !== "app") return `${d}/`;
    const kids = visibleDirs(join(root, d));
    if (!kids.length) return `${d}/`;
    const more = kids.length > MAX_CHILDREN ? ",…" : "";
    return `${d}/{${kids.slice(0, MAX_CHILDREN).join(",")}${more}}`;
  });
  return `${shown.join(" ")}${top.length > MAX_DIRS ? " …" : ""}`;
}

/**
 * One line to start a session from: where git is, how the project is built and tested, and what
 * its top-level layout is, so the first turns do not spend calls on `git status`, `ls` and
 * reading package.json. Empty when none of it is known.
 */
export function workspaceLine(ctx: ProjectContext): string | undefined {
  const parts: string[] = [];
  if (existsSync(join(ctx.root, ".git"))) {
    const g = gitState(ctx.root);
    if (g) parts.push(`git ${g}`);
  }
  const scripts = scriptNames(ctx.root);
  if (scripts.length) parts.push(`npm scripts: ${scripts.join(", ")}`);
  const layout = layoutLine(ctx.root);
  if (layout) parts.push(`layout: ${layout}`);
  return parts.length ? `Workspace: ${parts.join(" · ")}` : undefined;
}
