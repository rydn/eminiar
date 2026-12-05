import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigSchema } from "../../src/config.js";
import type { ProjectContext } from "../../src/context.js";
import { closeAllStorage } from "../../src/storage/index.js";
import { emSymbols, shareBudget } from "../../src/tools/em_symbols.js";

const textOf = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content.map((c) => c.text ?? "").join("\n");

describe("shareBudget", () => {
  it("gives small sections all they need and shares the rest", () => {
    expect(shareBudget([10, 20, 1000], 100)).toEqual([10, 20, 70]);
    expect(shareBudget([500, 500], 100)).toEqual([50, 50]);
    expect(shareBudget([5, 5], 1000)).toEqual([5, 5]);
    expect(shareBudget([], 100)).toEqual([]);
    expect(shareBudget([10], -5)).toEqual([0]);
  });
});

describe("em_symbols overview over several files", () => {
  let ctx: ProjectContext;
  const saved = process.env.EMINIAR_HOME;
  const overview = async (args: Record<string, unknown>) =>
    textOf(await emSymbols.handler({ mode: "overview", ...args } as never, ctx));

  beforeAll(() => {
    const home = mkdtempSync(join(tmpdir(), "em-home-"));
    process.env.EMINIAR_HOME = home;
    const root = realpathSync(mkdtempSync(join(tmpdir(), "em-ov-")));
    ctx = { root, id: "ov", dbPath: join(home, "t.db"), config: ConfigSchema.parse({}) };
    const w = (rel: string, body: string) => {
      mkdirSync(join(root, rel, ".."), { recursive: true });
      writeFileSync(join(root, rel), body);
    };
    w("package.json", "{}");
    w("src/app.ts", "export function alpha() { return 1; }\nexport class Beta { run() {} }\n");
    w(
      "lib/core.rs",
      "pub struct Engine { n: u32 }\nimpl Engine {\n    pub fn start(&self) {}\n}\n",
    );
    w("Service.java", "public class Service {\n    public void run() { }\n}\n");
    w("README.md", "# Guide\n## Setup\n");
    w("secret/keys.rs", "pub fn leak() {}\n");
    w("big.rs", Array.from({ length: 400 }, (_, i) => `pub fn f${i}() {}`).join("\n"));
    w("notes.txt", "plain text\n");
    w(".claude/settings.json", JSON.stringify({ permissions: { deny: ["Read(./secret/**)"] } }));
    symlinkSync("/etc/hosts", join(root, "outside.rs"));
  });
  afterAll(() => {
    closeAllStorage();
    if (saved === undefined) delete process.env.EMINIAR_HOME;
    else process.env.EMINIAR_HOME = saved;
  });

  it("outlines graph files and lexical files in one call, each under its own header", async () => {
    const out = await overview({
      files: ["src/app.ts", "lib/core.rs", "Service.java", "README.md"],
    });
    expect(out).toMatch(/src\/app\.ts — 3 symbol\(s\)\n\s*function alpha L1-1 exported/);
    expect(out).toContain(
      "lib/core.rs — 3 symbol(s) (rust, lexical outline: line patterns, not a parse)",
    );
    expect(out).toContain("struct Engine L1-1");
    expect(out).toContain("impl impl Engine L2-4");
    expect(out).toContain("  function start L3-3 exported");
    expect(out).toContain("class Service L1-3");
    expect(out).toContain("heading Guide L1-2");
  });

  it("still takes a single `file`, and merges it with `files` without repeating it", async () => {
    const one = await overview({ file: "lib/core.rs" });
    expect(one.startsWith("lib/core.rs — 3 symbol(s)")).toBe(true);
    const both = await overview({ file: "lib/core.rs", files: ["lib/core.rs", "README.md"] });
    expect(both.match(/lib\/core\.rs — /g)).toHaveLength(1);
    expect(both).toContain("README.md — 2 symbol(s)");
  });

  it("asks for a file, and rejects more than 40", async () => {
    const r = await emSymbols.handler({ mode: "overview" } as never, ctx);
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("`file` or `files`");
    const tooMany = emSymbols.schema.files.safeParse(
      Array.from({ length: 41 }, (_, i) => `f${i}.rs`),
    );
    expect(tooMany.success).toBe(false);
  });

  it("does not read a file a Read deny rule covers, or one outside the project", async () => {
    const out = await overview({ files: ["secret/keys.rs", "outside.rs", "missing.rs"] });
    expect(out).not.toContain("leak");
    expect(out).toContain("secret/keys.rs: refused by permission rule");
    expect(out).toContain("outside.rs: ");
    expect(out).toMatch(/outside\.rs: .*outside the project root/);
    expect(out).toContain("missing.rs: file not found");
  });

  it("says plainly when there is nothing to show", async () => {
    const out = await overview({ files: ["notes.txt"] });
    expect(out).toMatch(/^notes\.txt: no symbols \(not indexed, not TS\/JS\/Python\/Go\/PHP/);
  });

  it("shares max_tokens between files and says how many symbols were cut", async () => {
    const out = await overview({ files: ["big.rs", "README.md"], max_tokens: 150 });
    expect(out).toContain("README.md — 2 symbol(s)");
    expect(out).toContain("heading Setup L2-2");
    expect(out).toMatch(/… \d+ more symbol\(s\); raise max_tokens/);
    expect(out.length).toBeLessThan(150 * 4 + 200);
  });
});
