import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigSchema } from "../../src/config.js";
import type { ProjectContext } from "../../src/context.js";
import {
  layoutLine,
  orderScripts,
  parseGitStatus,
  workspaceLine,
} from "../../src/session/workspace.js";

function project(): ProjectContext {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "em-ws-")));
  return { root, id: "t", dbPath: join(root, "t.db"), config: ConfigSchema.parse({}) };
}

const sh = (cwd: string, ...args: string[]) =>
  spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });

describe("parseGitStatus", () => {
  it("reads branch, tracking and the changed count", () => {
    expect(parseGitStatus("## main...origin/main [ahead 2, behind 1]\n M a.ts\n?? b.ts\n")).toBe(
      "main (↑2 ↓1), 2 changed",
    );
    expect(parseGitStatus("## feature/x...origin/feature/x\n")).toBe("feature/x, clean");
    expect(parseGitStatus("## No commits yet on main\n")).toBe("main, clean");
    expect(parseGitStatus("## HEAD (no branch)\n")).toBeUndefined();
    expect(parseGitStatus("")).toBeUndefined();
  });
});

describe("orderScripts", () => {
  it("puts build and test first and caps the list", () => {
    const names = [
      "zeta",
      "alpha",
      "test",
      "build",
      ...Array.from({ length: 12 }, (_, i) => `s${i}`),
    ];
    const out = orderScripts(names);
    expect(out.slice(0, 2)).toEqual(["build", "test"]);
    expect(out).toHaveLength(10);
  });
});

describe("layoutLine", () => {
  it("lists top-level directories, skips noise, and opens src one level", () => {
    const { root } = project();
    for (const d of ["src/tools", "src/hooks", "docs", "node_modules/x", "dist", ".git"])
      mkdirSync(join(root, d), { recursive: true });
    expect(layoutLine(root)).toBe("docs/ src/{hooks,tools}");
  });

  it("is undefined for a directory with no subdirectories", () => {
    expect(layoutLine(project().root)).toBeUndefined();
  });
});

describe("workspaceLine", () => {
  it("combines git state, scripts and layout", () => {
    const ctx = project();
    sh(ctx.root, "init", "-q", "-b", "main");
    writeFileSync(
      join(ctx.root, "package.json"),
      JSON.stringify({ scripts: { test: "x", build: "y" } }),
    );
    mkdirSync(join(ctx.root, "src/a"), { recursive: true });
    sh(ctx.root, "add", "package.json");
    const line = workspaceLine(ctx) as string;
    expect(line).toMatch(/^Workspace: git main, 1 changed/);
    expect(line).toContain("npm scripts: build, test");
    expect(line).toContain("layout: src/{a}");
  });

  it("omits git when the project is not a repository, and is empty for an empty directory", () => {
    const ctx = project();
    expect(workspaceLine(ctx)).toBeUndefined();
    writeFileSync(join(ctx.root, "package.json"), "{ not json");
    expect(workspaceLine(ctx)).toBeUndefined();
    mkdirSync(join(ctx.root, "lib"));
    expect(workspaceLine(ctx)).toBe("Workspace: layout: lib/");
  });
});
