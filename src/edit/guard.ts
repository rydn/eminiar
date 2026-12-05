import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { PermissionRules, Rule } from "../permissions/rules.js";
import { readMatcher } from "../permissions/rules.js";

/**
 * Where em_edit may write. It is stricter than the native Edit tool in one way on purpose: the
 * files that decide what an agent may do (Claude's settings and hooks, eminiar's own store, git
 * internals) cannot be changed through it, so an edit cannot loosen its own limits.
 */
const PROTECTED: RegExp[] = [
  /(^|\/)\.git(\/|$)/,
  /^\.eminiar(\/|$)/,
  /^\.claude\/(settings(\.local)?\.json|hooks(\/|$))/,
  /^\.mcp\.json$/,
];

/** Claude Code rule tools that govern writing a file; their patterns match like Read's. */
const WRITE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

export interface PathRules {
  /** First rule matching a path, for the write rules and then the Read rules. */
  which(abs: string): Rule | undefined;
}

/**
 * The deny and ask rules that stop a write: `Edit`/`Write` rules, and `Read` rules because an edit
 * reads the file and its errors quote lines of it. `ask` counts as deny: there is nobody to ask.
 */
export function writeRules(rules: PermissionRules, root: string): PathRules {
  const asRead = (list: Rule[], tools: (t: string) => boolean): Rule[] =>
    list.filter((r) => tools(r.tool)).map((r) => ({ ...r, tool: "Read" }));
  const lists = [
    asRead([...rules.deny, ...rules.ask], (t) => WRITE_TOOLS.has(t)),
    asRead([...rules.deny, ...rules.ask], (t) => t === "Read"),
  ].map((l) => readMatcher(l, rules.root ?? root));
  return {
    which(abs) {
      for (const m of lists) {
        const r = m.which(abs);
        if (r) return r;
      }
      return undefined;
    },
  };
}

export type Guarded = { ok: true; abs: string; rel: string } | { ok: false; error: string };

const posix = (p: string) => p.split(sep).join("/");

function inside(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * `target` resolved against `root` for writing, or the reason it may not be. The real path is what
 * is checked, so a symlink cannot lead out of the project or into a protected file.
 */
export function guardPath(root: string, target: string, rules: PathRules): Guarded {
  if (!target || target.includes("\0")) return { ok: false, error: "empty or invalid path" };
  const realRoot = realpathSync(root);
  const abs = resolve(realRoot, target);
  if (!inside(realRoot, abs)) return { ok: false, error: `${target} is outside the project` };

  // The deepest part that exists decides where a symlink could lead.
  let probe = abs;
  while (!existsSync(probe) && !isLink(probe)) {
    const up = dirname(probe);
    if (up === probe) break;
    probe = up;
  }
  let realProbe: string;
  try {
    realProbe = realpathSync(probe);
  } catch {
    return { ok: false, error: `${target} is a symlink that points nowhere` };
  }
  if (!inside(realRoot, realProbe))
    return { ok: false, error: `${target} resolves outside the project` };
  const real = probe === abs ? realProbe : resolve(realProbe, relative(probe, abs));

  for (const p of new Set([abs, real])) {
    const rel = posix(relative(realRoot, p));
    if (PROTECTED.some((re) => re.test(rel)))
      return {
        ok: false,
        error: `${rel} is protected: em_edit does not change git internals, Claude settings and hooks, or eminiar's store`,
      };
    const rule = rules.which(p);
    if (rule) return { ok: false, error: `refused by permission rule ${rule.raw}` };
  }
  return { ok: true, abs: real, rel: posix(relative(realRoot, real)) };
}

function isLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}
