import { spawnSync } from "node:child_process";
import fg from "fast-glob";
import micromatch from "micromatch";
import type { PermissionRules } from "../permissions/rules.js";
import { readMatcher } from "../permissions/rules.js";

/** Past this many files a listing is cut, and the answer says so. */
export const MAX_FILES = 100_000;

const WALK_IGNORE = [
  "**/node_modules/**",
  "**/.git/**",
  "**/dist/**",
  "**/build/**",
  "**/coverage/**",
  "**/target/**",
  "**/.venv/**",
  "**/__pycache__/**",
];

export interface ProjectFiles {
  /** Project-relative, POSIX separators. */
  files: string[];
  /** `git` lists tracked and untracked-but-not-ignored files; `walk` is the fallback outside a repository. */
  source: "git" | "walk";
  truncated: boolean;
  /** Files left out because a Claude Code `Read` deny or ask rule matches them. */
  withheld: number;
}

function gitFiles(root: string): string[] | undefined {
  const r = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
    timeout: 10_000,
    maxBuffer: 128 * 1024 * 1024,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", GIT_OPTIONAL_LOCKS: "0" },
  });
  if (r.status !== 0 || typeof r.stdout !== "string") return undefined;
  return [...new Set(r.stdout.split("\0").filter(Boolean))];
}

/**
 * Every file a search may look at: what `.gitignore` leaves, or a walk that skips the usual build
 * and dependency folders. A file a `Read` deny or ask rule matches is withheld, so a search cannot
 * show what `em_execute_file` would refuse.
 */
export function listFiles(root: string, rules: PermissionRules): ProjectFiles {
  let source: ProjectFiles["source"] = "git";
  let all = gitFiles(root);
  if (!all) {
    source = "walk";
    all = fg.sync("**/*", {
      cwd: root,
      onlyFiles: true,
      dot: true,
      followSymbolicLinks: false,
      ignore: WALK_IGNORE,
    });
  }
  const scoped = rules.root ? rules : { ...rules, root };
  const deny = readMatcher(scoped.deny, scoped.root);
  const ask = readMatcher(scoped.ask, scoped.root);
  let withheld = 0;
  const files: string[] = [];
  for (const rel of all) {
    if (files.length >= MAX_FILES) break;
    const abs = `${root}/${rel}`;
    if (deny.test(abs) || ask.test(abs)) {
      withheld++;
      continue;
    }
    files.push(rel);
  }
  return { files, source, truncated: all.length > MAX_FILES, withheld };
}

/** A glob as models write it: `*.ts` means that name anywhere, `a|b` means `{a,b}`. */
export function compileGlob(pattern: string): (rel: string) => boolean {
  const p =
    !pattern.includes("{") && pattern.includes("|") ? `{${pattern.split("|").join(",")}}` : pattern;
  const re = micromatch.makeRe(p, { dot: true, posix: true });
  // makeRe ignores matchBase: a pattern with no `/` is tested against the file name alone.
  if (p.includes("/")) return (rel) => re.test(rel);
  return (rel) => re.test(rel.slice(rel.lastIndexOf("/") + 1));
}
