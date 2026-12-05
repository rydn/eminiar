import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../../src/config.js";
import type { ProjectContext } from "../../src/context.js";
import { BOM, commitAll, readText, serialized } from "../../src/edit/commit.js";
import { guardPath, writeRules } from "../../src/edit/guard.js";
import { closestHint, isCrlf, planHunks, renderDiff } from "../../src/edit/plan.js";
import { parseRule } from "../../src/permissions/rules.js";
import { closeAllStorage, getStorage } from "../../src/storage/index.js";
import { emEdit } from "../../src/tools/em_edit.js";

const textOf = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content.map((c) => c.text ?? "").join("\n");

describe("planHunks", () => {
  const file = "alpha\nbeta\ngamma\nbeta\n";

  it("locates every hunk in the original text, so hunks do not see each other", () => {
    const p = planHunks("f", "a b c\n", [
      { target: "a", replacement: "b" },
      { target: "b", replacement: "c", startLine: 1 },
      { target: "c", replacement: "a" },
    ]);
    // "b" occurs twice once "a" is read as the original: it must be unique in the ORIGINAL (it is)
    expect(p.ok).toBe(true);
    if (p.ok) expect(p.content).toBe("b c a\n");
  });

  it("refuses a target that is missing, ambiguous, empty or overlapping", () => {
    const missing = planHunks("f", file, [{ target: "delta", replacement: "x" }]);
    expect(missing.ok).toBe(false);
    const many = planHunks("f", file, [{ target: "beta", replacement: "x" }]);
    expect(many.ok === false && many.errors[0]).toMatch(
      /occurs 2 times \(lines 2, 4\).*replace_all/,
    );
    const empty = planHunks("f", file, [{ target: "", replacement: "x" }]);
    expect(empty.ok === false && empty.errors[0]).toContain("empty target");
    const overlap = planHunks("f", file, [
      { target: "alpha\nbeta", replacement: "x" },
      { target: "beta\ngamma", replacement: "y" },
    ]);
    expect(overlap.ok === false && overlap.errors[0]).toMatch(/hunks 1 and 2 overlap at line 2/);
  });

  it("disambiguates with a line range, or replaces all", () => {
    const second = planHunks("f", file, [{ target: "beta", replacement: "B", startLine: 3 }]);
    expect(second.ok && second.content).toBe("alpha\nbeta\ngamma\nB\n");
    const none = planHunks("f", file, [{ target: "beta", replacement: "B", startLine: 5 }]);
    expect(none.ok === false && none.errors[0]).toContain("not found in lines 5-end");
    const all = planHunks("f", file, [{ target: "beta", replacement: "B", replaceAll: true }]);
    expect(all.ok && all.content).toBe("alpha\nB\ngamma\nB\n");
  });

  it("reports every failing hunk, not only the first", () => {
    const p = planHunks("f", file, [
      { target: "nope", replacement: "x" },
      { target: "beta", replacement: "x" },
      { target: "alpha", replacement: "ok" },
    ]);
    expect(p.ok === false && p.errors).toHaveLength(2);
  });

  it("keeps CRLF files CRLF when the hunk uses LF", () => {
    const crlf = "one\r\ntwo\r\nthree\r\n";
    expect(isCrlf(crlf)).toBe(true);
    const p = planHunks("f", crlf, [{ target: "one\ntwo", replacement: "uno\ndos\ndos2" }]);
    expect(p.ok && p.content).toBe("uno\r\ndos\r\ndos2\r\nthree\r\n");
    expect(isCrlf("a\r\nb\n")).toBe(false);
  });

  it("deletes with an empty replacement and counts lines", () => {
    const p = planHunks("f", "a\nb\nc\n", [{ target: "b\n", replacement: "" }]);
    expect(p.ok && p.content).toBe("a\nc\n");
    expect(p.ok && p.spans[0]).toMatchObject({ line: 2, removedLines: 1, addedLines: 0 });
  });
});

describe("closestHint", () => {
  const src = "function go() {\n\treturn compute(1, 2);\n}\nconst unrelated = 5;\n";
  it("names a whitespace difference, with tabs made visible", () => {
    expect(closestHint(src, "    return compute(1, 2);")).toMatch(
      /line 2 has the same text with different indentation.*→/,
    );
    expect(closestHint(src, "return  compute(1,   2);")).toMatch(
      /line 2 differs only in inner spacing/,
    );
  });
  it("points at the nearest line by shared words, and admits when nothing is close", () => {
    expect(closestHint(src, "return compute(1, 3, 4);")).toMatch(/closest is near line 2/);
    expect(closestHint(src, "zzz qqq www")).toContain("nothing similar");
    expect(closestHint(src, "   \n  ")).toContain("only whitespace");
  });
});

describe("renderDiff", () => {
  it("shows context, removed and added lines, and cuts a long change", () => {
    const content = `${Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join("\n")}\n`;
    const p = planHunks("f", content, [
      { target: "line5\nline6\n", replacement: "five\nsix\nseven\n" },
    ]);
    if (!p.ok) throw new Error("plan");
    const d = renderDiff("f.ts", content, p.spans);
    expect(d).toBe(
      [
        "@@ f.ts:5 @@",
        " line3",
        " line4",
        "-line5",
        "-line6",
        "+five",
        "+six",
        "+seven",
        " line7",
        " line8",
      ].join("\n"),
    );
    // a change inside a line shows the whole line on both sides
    const mid = "const a = 1;\nconst b = 2;\n";
    const m = planHunks("f", mid, [{ target: "b = 2", replacement: "b = 3" }]);
    if (!m.ok) throw new Error("plan");
    expect(renderDiff("f.ts", mid, m.spans)).toBe(
      ["@@ f.ts:2 @@", " const a = 1;", "-const b = 2;", "+const b = 3;", " "].join("\n"),
    );
    const big = planHunks("f", `${"x\n".repeat(100)}`, [
      { target: "x\n".repeat(100), replacement: "" },
    ]);
    if (!big.ok) throw new Error("plan");
    expect(renderDiff("f", "x\n".repeat(100), big.spans, 5)).toContain("… 95 more line(s)");
  });
});

describe("guardPath", () => {
  let root: string;
  const rules = (deny: string[] = [], ask: string[] = []) =>
    writeRules(
      {
        allow: [],
        deny: deny.map((r) => parseRule(r)!),
        ask: ask.map((r) => parseRule(r)!),
        root,
      },
      root,
    );
  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "em-guard-")));
    for (const d of ["src", ".git", ".claude/hooks", ".eminiar", "secret"])
      mkdirSync(join(root, d), { recursive: true });
    writeFileSync(join(root, "src/a.ts"), "x");
    writeFileSync(join(root, ".git/config"), "[core]");
    writeFileSync(join(root, ".claude/settings.json"), "{}");
    symlinkSync("/etc", join(root, "out-dir"));
    symlinkSync("/etc/hosts", join(root, "out-file"));
    symlinkSync(join(root, ".git/config"), join(root, "to-git"));
    symlinkSync(join(root, "src/a.ts"), join(root, "alias.ts"));
    symlinkSync(join(root, "missing-target"), join(root, "dangling"));
  });

  it("allows files and new files in new folders inside the project", () => {
    expect(guardPath(root, "src/a.ts", rules())).toMatchObject({ ok: true, rel: "src/a.ts" });
    expect(guardPath(root, "new/deep/dir/file.ts", rules())).toMatchObject({
      ok: true,
      rel: "new/deep/dir/file.ts",
    });
    expect(guardPath(root, "./src/../src/a.ts", rules())).toMatchObject({
      ok: true,
      rel: "src/a.ts",
    });
  });

  it("refuses paths that leave the project, by name or by symlink", () => {
    for (const p of [
      "../x",
      "/etc/passwd",
      "src/../../x",
      "out-dir/passwd",
      "out-file",
      "out-dir/new/file",
    ]) {
      const g = guardPath(root, p, rules());
      expect(g.ok, p).toBe(false);
      expect(!g.ok && g.error, p).toMatch(/outside the project|resolves outside/);
    }
    expect(guardPath(root, "dangling", rules()).ok).toBe(false);
    expect(guardPath(root, "", rules()).ok).toBe(false);
    expect(guardPath(root, "a\0b", rules()).ok).toBe(false);
  });

  it("follows an in-project symlink to its real file", () => {
    expect(guardPath(root, "alias.ts", rules())).toMatchObject({ ok: true, rel: "src/a.ts" });
  });

  it("protects git internals, Claude settings and hooks, and eminiar's store, also through a symlink", () => {
    for (const p of [
      ".git/config",
      "sub/.git/HEAD",
      ".claude/settings.json",
      ".claude/settings.local.json",
      ".claude/hooks/x.sh",
      ".eminiar/db",
      ".mcp.json",
      "to-git",
    ]) {
      const g = guardPath(root, p, rules());
      expect(g.ok, p).toBe(false);
      expect(!g.ok && g.error, p).toContain("protected");
    }
    expect(guardPath(root, ".claude/commands/x.md", rules()).ok).toBe(true);
  });

  it("honours Edit, Write and Read deny and ask rules", () => {
    expect(guardPath(root, "src/a.ts", rules(["Edit(./src/**)"]))).toMatchObject({ ok: false });
    expect(guardPath(root, "src/a.ts", rules([], ["Write(src/*.ts)"])).ok).toBe(false);
    expect(guardPath(root, "secret/key.pem", rules(["Read(./secret/**)"])).ok).toBe(false);
    expect(guardPath(root, "alias.ts", rules(["Edit(./src/a.ts)"])).ok).toBe(false);
    const g = guardPath(root, "src/a.ts", rules(["Edit(./other/**)"]));
    expect(g.ok).toBe(true);
    const bash = guardPath(root, "src/a.ts", rules(["Bash(rm:*)"]));
    expect(bash.ok).toBe(true);
  });
});

describe("commitAll and readText", () => {
  let dir: string;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "em-commit-")));
  });
  const leftovers = () => readdirSync(dir).filter((f) => f.includes(".em-edit-"));

  it("writes every file, keeps permissions, and leaves no temp files", () => {
    const a = join(dir, "a.sh");
    writeFileSync(a, "old");
    chmodSync(a, 0o755);
    commitAll([
      { abs: a, before: "old", after: "new" },
      { abs: join(dir, "deep/er/b.txt"), before: null, after: "created" },
    ]);
    expect(readFileSync(a, "utf8")).toBe("new");
    expect(statSync(a).mode & 0o777).toBe(0o755);
    expect(readFileSync(join(dir, "deep/er/b.txt"), "utf8")).toBe("created");
    expect(leftovers()).toEqual([]);
  });

  it("puts everything back when a later rename fails, and removes what it created", () => {
    const a = join(dir, "a.txt");
    writeFileSync(a, "one");
    const b = join(dir, "made/b.txt");
    const c = join(dir, "c.txt");
    writeFileSync(c, "three");
    expect(() =>
      commitAll(
        [
          { abs: a, before: "one", after: "ONE" },
          { abs: b, before: null, after: "TWO" },
          { abs: c, before: "three", after: "THREE" },
        ],
        {
          beforeRename: (i) => {
            if (i === 2) throw new Error("disk full");
          },
        },
      ),
    ).toThrow("disk full");
    expect(readFileSync(a, "utf8")).toBe("one");
    expect(readFileSync(c, "utf8")).toBe("three");
    expect(existsSync(b)).toBe(false);
    expect(existsSync(join(dir, "made"))).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it("writes nothing when a file changed on disk since it was read, or a new file appeared", () => {
    const a = join(dir, "a.txt");
    const b = join(dir, "b.txt");
    writeFileSync(a, "one");
    writeFileSync(b, "two");
    writeFileSync(a, "changed by someone else");
    expect(() =>
      commitAll([
        { abs: b, before: "two", after: "TWO" },
        { abs: a, before: "one", after: "ONE" },
      ]),
    ).toThrow(/changed on disk since it was read/);
    expect(readFileSync(b, "utf8")).toBe("two");
    expect(() => commitAll([{ abs: a, before: null, after: "x" }])).toThrow(/appeared on disk/);
    expect(leftovers()).toEqual([]);
  });

  it("reads strict UTF-8 with the BOM apart, and refuses binary, invalid and huge files", () => {
    writeFileSync(join(dir, "bom.txt"), `${BOM}héllo`);
    expect(readText(join(dir, "bom.txt"), 1000)).toEqual({ text: "héllo", bom: true });
    writeFileSync(join(dir, "bin"), Buffer.from([0x61, 0, 0x62]));
    expect(readText(join(dir, "bin"), 1000)).toEqual({ error: "binary file" });
    writeFileSync(join(dir, "bad"), Buffer.from([0xff, 0xfe, 0x41]));
    expect(readText(join(dir, "bad"), 1000)).toEqual({ error: "not valid UTF-8" });
    writeFileSync(join(dir, "big"), "x".repeat(50));
    expect(readText(join(dir, "big"), 10)).toEqual({ error: "larger than 10 bytes" });
    expect(readText(join(dir, "none"), 10)).toEqual({ error: "file not found" });
    expect(readText(dir, 10)).toEqual({ error: "not a regular file" });
  });

  it("runs serialized calls one after another, even when one throws", async () => {
    const order: string[] = [];
    const a = serialized(async () => {
      await new Promise((r) => setTimeout(r, 30));
      order.push("a");
      throw new Error("a failed");
    });
    const b = serialized(() => {
      order.push("b");
    });
    await expect(a).rejects.toThrow("a failed");
    await b;
    expect(order).toEqual(["a", "b"]);
  });
});

describe("em_edit", () => {
  let ctx: ProjectContext;
  let root: string;
  const saved = process.env.EMINIAR_HOME;
  const run = async (args: Record<string, unknown>) => emEdit.handler(args as never, ctx);
  const read = (rel: string) => readFileSync(join(root, rel), "utf8");
  const write = (rel: string, body: string) => {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), body);
  };

  beforeAll(() => {
    const home = mkdtempSync(join(tmpdir(), "em-home-"));
    process.env.EMINIAR_HOME = home;
    root = realpathSync(mkdtempSync(join(tmpdir(), "em-edit-")));
    ctx = {
      root,
      id: "edit",
      dbPath: join(home, "t.db"),
      config: ConfigSchema.parse({ edit: { enabled: true, maxFiles: 5 } }),
    };
    write(
      ".claude/settings.json",
      JSON.stringify({ permissions: { deny: ["Edit(./locked/**)", "Bash(rm:*)"] } }),
    );
  });
  afterAll(() => {
    closeAllStorage();
    if (saved === undefined) delete process.env.EMINIAR_HOME;
    else process.env.EMINIAR_HOME = saved;
  });
  beforeEach(() => {
    write("src/a.ts", "export const a = 1;\nexport const b = 2;\n");
    write("src/b.ts", "function f() {\n  return 1;\n}\n");
    write("locked/c.ts", "keep\n");
  });

  it("is only listed when edit.enabled is on", () => {
    expect(emEdit.available?.(ConfigSchema.parse({}))).toBe(false);
    expect(emEdit.available?.(ConfigSchema.parse({ edit: { enabled: true } }))).toBe(true);
    expect(ConfigSchema.parse({}).edit).toEqual({ enabled: false, maxFiles: 50 });
  });

  it("edits several files at once and reports each with its lines", async () => {
    const r = await run({
      edits: [
        {
          path: "src/a.ts",
          hunks: [
            { target: "a = 1", replacement: "a = 10" },
            { target: "b = 2", replacement: "b = 20" },
          ],
        },
        { path: "src/b.ts", hunks: [{ target: "return 1;", replacement: "return 2;" }] },
        { path: "src/new/c.ts", create: "export {};\n" },
      ],
      diff: true,
    });
    const out = textOf(r);
    expect(r.isError).toBeUndefined();
    expect(out).toContain("3 file(s) written");
    expect(out).toContain("src/a.ts  L1 (-1 +1), L2 (-1 +1)");
    expect(out).toContain("src/new/c.ts  new file, 1 line(s)");
    expect(out).toContain("-export const a = 1;");
    expect(out).toContain("+export const a = 10;");
    expect(read("src/a.ts")).toBe("export const a = 10;\nexport const b = 20;\n");
    expect(read("src/b.ts")).toContain("return 2;");
    expect(read("src/new/c.ts")).toBe("export {};\n");
  });

  it("writes nothing at all when one file fails, and says which and why", async () => {
    const r = await run({
      edits: [
        { path: "src/a.ts", hunks: [{ target: "a = 1", replacement: "a = 10" }] },
        { path: "src/b.ts", hunks: [{ target: "return   1;", replacement: "return 2;" }] },
      ],
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("nothing written, 1 of 2 file(s) failed");
    expect(textOf(r)).toContain("src/b.ts: hunk 1 target not found");
    expect(textOf(r)).toContain("line 2 differs only in inner spacing");
    expect(read("src/a.ts")).toBe("export const a = 1;\nexport const b = 2;\n");
  });

  it("with best_effort writes the valid files and reports the others", async () => {
    const r = await run({
      best_effort: true,
      edits: [
        { path: "src/a.ts", hunks: [{ target: "a = 1", replacement: "a = 10" }] },
        { path: "src/b.ts", hunks: [{ target: "no such text", replacement: "x" }] },
      ],
    });
    expect(r.isError).toBeUndefined();
    expect(textOf(r)).toContain("1 file(s) written, 1 failed");
    expect(read("src/a.ts")).toContain("a = 10");
    expect(read("src/b.ts")).toContain("return 1;");
  });

  it("dry_run plans without writing and skips verify", async () => {
    const r = await run({
      dry_run: true,
      verify: "echo should-not-run > ran.txt",
      edits: [{ path: "src/a.ts", hunks: [{ target: "a = 1", replacement: "a = 10" }] }],
    });
    expect(textOf(r)).toContain("dry run");
    expect(read("src/a.ts")).toContain("a = 1;");
    expect(existsSync(join(root, "ran.txt"))).toBe(false);
  });

  it("refuses protected, locked, outside and duplicate paths, and too many files", async () => {
    const r = await run({
      best_effort: true,
      edits: [
        { path: ".git/config", create: "x", overwrite: true },
        { path: "locked/c.ts", hunks: [{ target: "keep", replacement: "gone" }] },
        { path: "../escape.txt", create: "x" },
        { path: "src/a.ts", hunks: [{ target: "a = 1", replacement: "a = 3" }] },
      ],
    });
    const out = textOf(r);
    expect(out).toContain("protected");
    expect(out).toContain("refused by permission rule Edit(./locked/**)");
    expect(out).toContain("outside the project");
    expect(read("locked/c.ts")).toBe("keep\n");
    expect(read("src/a.ts")).toContain("a = 3");
    const dup = await run({
      edits: [
        { path: "src/a.ts", create: "x", overwrite: true },
        { path: "./src/a.ts", create: "y", overwrite: true },
        { path: "src/a.ts", create: "z", overwrite: true },
      ],
    });
    expect(textOf(dup)).toMatch(/same path appears twice|nothing written/);
    const many = await run({
      edits: Array.from({ length: 6 }, (_, i) => ({ path: `f${i}.txt`, create: "x" })),
    });
    expect(textOf(many)).toContain("too many files: 6 (edit.maxFiles is 5)");
  });

  it("creates only what does not exist unless overwrite is set, and needs hunks XOR create", async () => {
    const exists = await run({ edits: [{ path: "src/a.ts", create: "replaced" }] });
    expect(exists.isError).toBe(true);
    expect(textOf(exists)).toContain("exists; pass overwrite: true");
    expect(read("src/a.ts")).toContain("a = 1");
    const over = await run({
      edits: [{ path: "src/a.ts", create: "replaced\n", overwrite: true }],
    });
    expect(textOf(over)).toContain("overwritten, 1 line(s)");
    expect(read("src/a.ts")).toBe("replaced\n");
    const both = await run({
      edits: [{ path: "src/b.ts", create: "x", hunks: [{ target: "f", replacement: "g" }] }],
    });
    expect(textOf(both)).toContain("give either hunks or create");
    const neither = await run({ edits: [{ path: "src/b.ts" }] });
    expect(textOf(neither)).toContain("give either hunks or create");
  });

  it("keeps CRLF and a BOM through an edit", async () => {
    writeFileSync(join(root, "win.txt"), `${BOM}one\r\ntwo\r\n`);
    await run({
      edits: [{ path: "win.txt", hunks: [{ target: "one\ntwo", replacement: "uno\ndos" }] }],
    });
    expect(readFileSync(join(root, "win.txt"), "utf8")).toBe(`${BOM}uno\r\ndos\r\n`);
  });

  it("refuses to edit a binary file", async () => {
    writeFileSync(join(root, "img.bin"), Buffer.from([1, 2, 0, 3]));
    const r = await run({
      edits: [{ path: "img.bin", hunks: [{ target: "a", replacement: "b" }] }],
    });
    expect(textOf(r)).toContain("img.bin: binary file");
  });

  it("queues edited code files for re-parsing", async () => {
    const db = getStorage(ctx);
    db.reindexQueueDrain();
    await run({
      edits: [
        { path: "src/a.ts", hunks: [{ target: "a = 1", replacement: "a = 5" }] },
        { path: "notes.txt", create: "x" },
      ],
    });
    expect(db.reindexQueueDrain()).toEqual(["src/a.ts"]);
  });

  it("runs verify after writing: pass, fail (files stay written) and refused by a Bash rule", async () => {
    const ok = await run({
      edits: [{ path: "src/a.ts", hunks: [{ target: "a = 1", replacement: "a = 7" }] }],
      verify: "grep -q 'a = 7' src/a.ts && echo verified",
    });
    expect(ok.isError).toBeUndefined();
    expect(textOf(ok)).toContain("verify passed");
    expect(textOf(ok)).toContain("verified");

    const fail = await run({
      edits: [{ path: "src/b.ts", hunks: [{ target: "return 1;", replacement: "return 9;" }] }],
      verify: "echo 'typecheck error TS2322' >&2; exit 2",
    });
    expect(fail.isError).toBe(true);
    expect(textOf(fail)).toContain("VERIFY FAILED (the files above ARE written");
    expect(textOf(fail)).toContain("TS2322");
    expect(read("src/b.ts")).toContain("return 9;");

    const refused = await run({
      edits: [{ path: "src/a.ts", hunks: [{ target: "a = 7", replacement: "a = 8" }] }],
      verify: "rm -rf src",
    });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("VERIFY NOT RUN (the files above ARE written)");
    expect(textOf(refused)).toContain("refused by permission rule");
    expect(read("src/a.ts")).toContain("a = 8");
    expect(existsSync(join(root, "src"))).toBe(true);
  });
});

describe("the MCP server", () => {
  const repo = join(__dirname, "..", "..");
  const TSX = join(repo, "node_modules", ".bin", process.platform === "win32" ? "tsx.cmd" : "tsx");

  /** Starts src/server.ts in a project whose eminiar.config.json is `config`; `fn` gets a connected client. */
  async function withServer(
    config: object | undefined,
    fn: (c: Client, project: string) => Promise<void>,
  ) {
    // A short path: tsx's socket under a long macOS TMPDIR overflows the 104-char limit.
    const dir = realpathSync(
      mkdtempSync(join(process.platform === "win32" ? tmpdir() : "/tmp", "em-edsrv-")),
    );
    const project = join(dir, "p");
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env))
      if (v !== undefined && k !== "CLAUDE_PROJECT_DIR") env[k] = v;
    env.EMINIAR_HOME = join(dir, "h");
    env.EMINIAR_PROJECT_ROOT = project;
    env.TMPDIR = join(dir, "t");
    for (const d of [project, env.EMINIAR_HOME, env.TMPDIR]) mkdirSync(d);
    writeFileSync(join(project, "package.json"), "{}");
    if (config) writeFileSync(join(project, "eminiar.config.json"), JSON.stringify(config));
    const client = new Client({ name: "edit-test", version: "0" });
    await client.connect(
      new StdioClientTransport({
        command: TSX,
        args: [join(repo, "src", "server.ts")],
        cwd: project,
        env,
        stderr: "pipe",
      }),
    );
    try {
      await fn(client, project);
    } finally {
      await client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("does not list em_edit by default, lists it when enabled, and edits a file through it", {
    timeout: 90_000,
  }, async () => {
    await withServer(undefined, async (c) => {
      expect((await c.listTools()).tools.map((t) => t.name)).not.toContain("em_edit");
    });
    await withServer({ edit: { enabled: true } }, async (c, project) => {
      const listed = (await c.listTools()).tools.find((t) => t.name === "em_edit");
      expect(listed?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
      writeFileSync(join(project, "x.txt"), "hello world\n");
      const r = (await c.callTool({
        name: "em_edit",
        arguments: {
          edits: [{ path: "x.txt", hunks: [{ target: "world", replacement: "there" }] }],
          diff: true,
        },
      })) as { content: Array<{ text: string }>; isError?: boolean };
      expect(r.isError).toBeFalsy();
      expect(r.content[0]?.text).toContain("1 file(s) written");
      expect(readFileSync(join(project, "x.txt"), "utf8")).toBe("hello there\n");
    });
  });
});
