import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigSchema } from "../../src/config.js";
import type { ProjectContext } from "../../src/context.js";
import { fitSections } from "../../src/find/fit.js";
import { fuzzyScore, rankPaths } from "../../src/find/fuzzy.js";
import { parseGit } from "../../src/find/git.js";
import { closeAllStorage } from "../../src/storage/index.js";
import { emFind } from "../../src/tools/em_find.js";

const textOf = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content.map((c) => c.text ?? "").join("\n");

describe("fuzzyScore / rankPaths", () => {
  it("needs the letters in order, and prefers file-name and word-start matches", () => {
    expect(fuzzyScore("zq", "src/app.ts")).toBeUndefined();
    const paths = [
      "src/tools/em_batch_execute.ts",
      "src/sandbox/execute.ts",
      "tests/unit/exec-output.test.ts",
      "docs/tools.md",
    ];
    expect(rankPaths("execute", paths, 2)[0]).toBe("src/sandbox/execute.ts");
    expect(rankPaths("tools", paths, 4)).toContain("docs/tools.md");
    expect(rankPaths("emb", ["src/em_batch.ts", "a/e/m/b.ts"], 1)).toEqual(["src/em_batch.ts"]);
  });
});

describe("parseGit", () => {
  const ok = (p: string) => "args" in (parseGit(p) as object);
  it("accepts read-only forms", () => {
    expect(ok("status --short")).toBe(true);
    expect(ok("git status -s -b")).toBe(true);
    expect(ok("ls-files --others --exclude-standard")).toBe(true);
    expect(ok("diff --name-only main...HEAD")).toBe(true);
    expect(ok("diff --stat --cached -- src")).toBe(true);
    expect(ok("rev-parse --abbrev-ref HEAD")).toBe(true);
  });

  it("refuses other subcommands, option injection, contents, traversal and shell syntax", () => {
    for (const bad of [
      "log -p",
      "show HEAD",
      "blame a.ts",
      "checkout main",
      "push",
      "diff",
      "diff -p",
      "diff --stat --output=/tmp/x",
      "diff --stat --ext-diff",
      "status --git-dir=/etc",
      "status -c core.pager=x",
      "diff --name-only HEAD:secret.txt",
      "ls-files ../other",
      "ls-files /etc/passwd",
      "status; rm -rf /",
      "status | cat",
      "status $(id)",
      "",
    ])
      expect(ok(bad), bad).toBe(false);
  });

  it("puts fixed safe options before the subcommand", () => {
    const cmd = parseGit("diff --stat") as { args: string[] };
    expect(cmd.args.slice(0, 4)).toEqual([
      "--no-pager",
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
    ]);
    expect(cmd.args).toContain("--no-ext-diff");
    expect(cmd.args).toContain("--no-textconv");
  });
});

describe("fitSections", () => {
  it("keeps small sections whole and cuts the large one with a count, header kept", () => {
    const small = ["## small", "a", "b"];
    const big = ["## big", ...Array.from({ length: 100 }, (_, i) => `line ${i}`)];
    const [s, b] = fitSections([small, big], 200) as [string[], string[]];
    expect(s).toEqual(small);
    expect(b[0]).toBe("## big");
    expect(b[b.length - 1]).toMatch(/… \d+ more lines/);
    expect(b.join("\n").length).toBeLessThan(260);
  });
});

describe("em_find", () => {
  let ctx: ProjectContext;
  const saved = process.env.EMINIAR_HOME;
  const sh = (...args: string[]) =>
    spawnSync("git", args, {
      cwd: ctx.root,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
    });
  const find = async (queries: unknown[], extra: Record<string, unknown> = {}) =>
    textOf(await emFind.handler({ queries, ...extra } as never, ctx));

  beforeAll(() => {
    const home = mkdtempSync(join(tmpdir(), "em-home-"));
    process.env.EMINIAR_HOME = home;
    const root = realpathSync(mkdtempSync(join(tmpdir(), "em-find-")));
    ctx = { root, id: "find", dbPath: join(home, "t.db"), config: ConfigSchema.parse({}) };
    const w = (rel: string, body: string) => {
      mkdirSync(join(root, rel, ".."), { recursive: true });
      writeFileSync(join(root, rel), body);
    };
    w("src/app.ts", "export function Alpha() {}\n// TODO(ryan): beta\nconst a = 1;\n");
    w("src/util/helpers.ts", "export const helper = 1;\n// todo later\n");
    w("src/util/helpers.test.ts", "it('x', () => {});\n");
    w("docs/guide.md", "# Guide\nTODO write\n");
    w("secret.env", "API_KEY=hunter2\n");
    w(".gitignore", "ignored.txt\nnode_modules/\n");
    w("ignored.txt", "TODO ignored\n");
    w("node_modules/pkg/index.js", "TODO dep\n");
    w(".claude/settings.json", JSON.stringify({ permissions: { deny: ["Read(./secret.env)"] } }));
    writeFileSync(join(root, "bin.dat"), Buffer.from([0x54, 0x4f, 0x44, 0x4f, 0, 1, 2]));
    symlinkSync("/etc/hosts", join(root, "link-out"));
    sh("init", "-q", "-b", "main");
    sh("add", "-A");
    w("src/untracked.ts", "TODO untracked\n");
    const old = new Date(2020, 0, 1);
    utimesSync(join(root, "docs/guide.md"), old, old);
  });
  afterAll(() => {
    closeAllStorage();
    if (saved === undefined) delete process.env.EMINIAR_HOME;
    else process.env.EMINIAR_HOME = saved;
  });

  it("globs: a bare name matches anywhere, braces work, .gitignore and node_modules stay out", async () => {
    const out = await find([
      { type: "glob", pattern: "*.ts" },
      { type: "glob", pattern: "src/**/*.{ts,md}", path: "src" },
      { type: "glob", pattern: "*.ts|*.md" },
    ]);
    expect(out).toContain("src/app.ts");
    expect(out).toContain("src/util/helpers.test.ts");
    expect(out).toContain("src/untracked.ts");
    expect(out).toContain("docs/guide.md");
    expect(out).not.toContain("ignored.txt");
    expect(out).not.toContain("node_modules");
  });

  it("sorts glob results newest first on request", async () => {
    const out = await find([{ type: "glob", pattern: "*.{ts,md}", sort: "mtime" }]);
    const lines = out.split("\n");
    expect(lines.indexOf("docs/guide.md")).toBeGreaterThan(lines.indexOf("src/app.ts"));
  });

  it("finds files by fuzzy name", async () => {
    const out = await find([{ type: "fuzzy", pattern: "hlptst" }]);
    expect(out.split("\n")[1]).toBe("src/util/helpers.test.ts");
  });

  it("searches text (smart-case, literal) and regex, with line numbers and context", async () => {
    const out = await find([
      { type: "text", pattern: "TODO(" },
      { type: "text", pattern: "todo", output: "files" },
      { type: "regex", pattern: "^export (function|const)", glob: "*.ts", output: "count" },
      { type: "text", pattern: "beta", context: 1 },
    ]);
    expect(out).toContain("src/app.ts:2:// TODO(ryan): beta");
    expect(out).toMatch(/## 2 text "todo" — 4 files/);
    expect(out).toContain("src/util/helpers.ts:1");
    expect(out).toContain("src/app.ts-1-export function Alpha() {}");
    expect(out).toContain("src/app.ts-3-const a = 1;");
  });

  it("never shows a file a Read deny rule covers, and says so", async () => {
    const out = await find([
      { type: "text", pattern: "hunter2" },
      { type: "glob", pattern: "*.env" },
    ]);
    expect(out).toContain('## 1 text "hunter2" — 0 matches in 0 files');
    expect(out).not.toContain("API_KEY");
    expect(out).toContain('## 2 glob "*.env" — 0 files');
    expect(out).toContain("withheld by Read permission rules");
  });

  it("skips binary files and symlinks", async () => {
    const out = await find([{ type: "text", pattern: "TODO", output: "files" }]);
    expect(out).not.toContain("bin.dat");
    expect(out).not.toContain("link-out");
    const hosts = await find([{ type: "text", pattern: "localhost", output: "files" }]);
    expect(hosts).toContain("0 files");
  });

  it("refuses a path outside the project and reports an invalid regex without failing the rest", async () => {
    const out = await find([
      { type: "glob", pattern: "*", path: "../" },
      { type: "regex", pattern: "(" },
      { type: "glob", pattern: "*.md" },
    ]);
    expect(out).toContain("refused: path ../ is outside the project");
    expect(out).toContain("invalid regex");
    expect(out).toContain("docs/guide.md");
  });

  it("runs read-only git and refuses the rest", async () => {
    const out = await find([
      { type: "git", pattern: "status --short" },
      { type: "git", pattern: "ls-files --others --exclude-standard" },
      { type: "git", pattern: "log -p" },
      { type: "git", pattern: "diff --stat --output=/tmp/em-find-x" },
    ]);
    expect(out).toContain("A  src/app.ts");
    expect(out).toContain("src/untracked.ts");
    expect(out).toMatch(/refused: git log/);
    expect(out).toMatch(/refused: git diff: flag --output/);
  });

  it("kills a catastrophic regex instead of hanging", async () => {
    mkdirSync(join(ctx.root, "evil"), { recursive: true });
    writeFileSync(join(ctx.root, "evil/a.txt"), `${"a".repeat(60)}b\n`);
    const t0 = Date.now();
    const out = await find([{ type: "regex", pattern: "^(a+)+$", path: "evil" }]);
    expect(out).toContain("search timed out");
    expect(Date.now() - t0).toBeLessThan(15_000);
  }, 20_000);

  it("shares the output budget and says what was cut", async () => {
    for (let i = 0; i < 80; i++) writeFileSync(join(ctx.root, `docs/many-${i}.md`), "TODO item\n");
    const out = await find(
      [
        { type: "text", pattern: "TODO", glob: "docs/*.md", limit: 200 },
        { type: "glob", pattern: "*.ts" },
      ],
      { max_tokens: 150 },
    );
    expect(out).toMatch(/… \d+ more lines/);
    expect(out).toContain("src/app.ts");
    expect(out.length).toBeLessThan(150 * 4 + 400);
  });
});
