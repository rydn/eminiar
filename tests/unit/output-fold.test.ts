import { describe, expect, it } from "vitest";
import { foldPassRuns, isErrorLine, previewOutput, stripAnsi } from "../../src/sandbox/fold.js";

describe("stripAnsi", () => {
  it("removes colours, cursor moves and OSC hyperlinks, and leaves plain text alone", () => {
    expect(stripAnsi("\x1b[31mred\x1b[0m \x1b[2K\x1b[1Gdone")).toBe("red done");
    expect(stripAnsi("\x1b]8;;https://x.test\x07link\x1b]8;;\x07")).toBe("link");
    expect(stripAnsi("plain")).toBe("plain");
  });
});

describe("isErrorLine", () => {
  it("flags errors and failures but not zero counts", () => {
    expect(isErrorLine("src/a.ts(3,1): error TS2322: nope")).toBe(true);
    expect(isErrorLine("FAIL tests/a.test.ts")).toBe(true);
    expect(isErrorLine("Traceback (most recent call last):")).toBe(true);
    expect(isErrorLine("Found 0 errors. Watching for file changes.")).toBe(false);
    expect(isErrorLine("12 passed, 0 failed")).toBe(false);
  });
});

describe("foldPassRuns", () => {
  const pass = (n: number) => Array.from({ length: n }, (_, i) => `✓ test ${i}`);

  it("collapses a run of four or more passing lines into one placeholder", () => {
    const { lines, collapsed } = foldPassRuns([
      "start",
      ...pass(30),
      "middle",
      ...Array(20).fill("tail"),
    ]);
    expect(collapsed).toBe(30);
    expect(lines).toContain("… (30 passing lines collapsed; last: ✓ test 29)");
    expect(lines.filter((l) => l.startsWith("✓")).length).toBe(0);
  });

  it("keeps short runs, failing lines inside a run, and the last 15 lines", () => {
    const short = foldPassRuns(["a", ...pass(3), "b", ...Array(20).fill("x")]);
    expect(short.collapsed).toBe(0);

    const broken = foldPassRuns([
      ...pass(5),
      "✓ but error: boom",
      ...pass(5),
      ...Array(20).fill("x"),
    ]);
    expect(broken.lines).toContain("✓ but error: boom");

    const tailOnly = foldPassRuns([...Array(5).fill("x"), ...pass(10)]);
    expect(tailOnly.collapsed).toBe(0);
  });
});

describe("previewOutput", () => {
  it("returns the plain head, marker and tail when there is nothing to fold", () => {
    const o = "x".repeat(2000);
    expect(previewOutput(o, 100, 50)).toBe(
      `${"x".repeat(100)}\n… 1850 chars omitted …\n${"x".repeat(50)}`,
    );
  });

  it("returns a short output whole, with escapes stripped", () => {
    expect(previewOutput("\x1b[32mok\x1b[0m\n", 100, 50)).toBe("ok\n");
  });

  it("keeps an error buried in the omitted middle", () => {
    const body = [
      "build started",
      ...Array.from({ length: 200 }, (_, i) => `step ${i} running`),
      "src/deep.ts(9,2): error TS2304: Cannot find name 'zzz'",
      ...Array.from({ length: 200 }, (_, i) => `step ${i + 200} running`),
      "Found 1 error.",
    ].join("\n");
    const out = previewOutput(body, 200, 200);
    expect(out).toContain("1 error line");
    expect(out).toContain("src/deep.ts(9,2): error TS2304");
    expect(out.length).toBeLessThan(200 + 200 + 400);
  });

  it("spends a passing run's budget on its summary, not on the progress lines", () => {
    const body = [
      ...Array.from({ length: 400 }, (_, i) => `✓ suite ${i} (${i % 9} ms)`),
      ...Array.from({ length: 14 }, (_, i) => `summary ${i}`),
      "Tests: 400 passed, 0 failed",
    ].join("\n");
    const out = previewOutput(body, 600, 600);
    expect(out).toContain("400 passing lines collapsed");
    expect(out).toContain("Tests: 400 passed, 0 failed");
    expect(out.length).toBeLessThan(body.length / 5);
  });

  it("caps the error lines it quotes and counts the rest", () => {
    const errs = Array.from({ length: 100 }, (_, i) => `error ${i}: ${"y".repeat(150)}`);
    const body = [
      "head",
      ...Array(100).fill("pad"),
      ...errs,
      ...Array(100).fill("pad"),
      "tail",
    ].join("\n");
    const out = previewOutput(body, 50, 50);
    expect(out).toContain("100 error lines");
    expect(out).toMatch(/\(first \d+ shown\)/);
    expect(out.length).toBeLessThan(50 + 50 + 1500);
  });

  it("stays linear on a very long single line", () => {
    const line = `${"a".repeat(2_000_000)} error`;
    const t0 = performance.now();
    previewOutput(line, 3000, 1000);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});
