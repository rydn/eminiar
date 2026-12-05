import { describe, expect, it } from "vitest";
import { lexicalLanguageOf, lexicalOutline, maskSource } from "../../src/code/lexical.js";

type Lang = Parameters<typeof lexicalOutline>[0];
const show = (lang: Lang, text: string) =>
  lexicalOutline(lang, text).map(
    (s) => `${"  ".repeat(s.depth)}${s.kind} ${s.name} L${s.start}-${s.end}`,
  );

describe("lexicalLanguageOf", () => {
  it("maps extensions and leaves tree-sitter languages alone", () => {
    expect(lexicalLanguageOf("src/lib.rs")).toBe("rust");
    expect(lexicalLanguageOf("A.KT")).toBe("kotlin");
    expect(lexicalLanguageOf("x/y.h")).toBe("cpp");
    expect(lexicalLanguageOf("styles/app.scss")).toBe("css");
    expect(lexicalLanguageOf("a.ts")).toBeUndefined();
    expect(lexicalLanguageOf("a.py")).toBeUndefined();
    expect(lexicalLanguageOf("Makefile")).toBeUndefined();
    expect(lexicalLanguageOf("dir.rs/readme")).toBeUndefined();
  });
});

describe("maskSource", () => {
  it("blanks comments and string contents but keeps columns and lines", () => {
    const src = 'let s = "a { b"; // c {\n/* x {\n y */ let t = 1;';
    const [a, b, c] = maskSource(src, { line: ["//"], block: true }) as [string, string, string];
    expect(a).toBe(`let s = "     ";${" ".repeat(7)}`);
    expect([a, b, c].map((l) => l.length)).toEqual(src.split("\n").map((l) => l.length));
    expect(a).not.toContain("{");
    expect(b.trim()).toBe("");
    expect(c.trim()).toBe("let t = 1;");
  });

  it("does not take a Rust lifetime for a char literal, and handles escapes", () => {
    const [l] = maskSource("fn go<'a>(s: &'a str) -> char { '{' }", { line: ["//"] }) as [string];
    expect(l).toContain("<'a>");
    expect(l.match(/\{/g)).toHaveLength(1);
    const [e] = maskSource('x = "a\\"{";', { line: ["//"] }) as [string];
    expect(e).not.toContain("{");
  });
});

describe("lexicalOutline by language", () => {
  it("rust: items, impl members, skipped bodies, where clauses, lifetimes", () => {
    const out = show(
      "rust",
      `use std::fmt;
/// doc with fn fake() {
pub struct Point { x: i32, y: i32 }
pub enum Kind { A, B }
const MAX: usize = 10;
impl<T: Clone> Point<T> where T: Copy {
    pub fn new(x: i32) -> Self {
        let s = "fn not_a_fn() {";
        Point { x, y: 0 }
    }
    fn helper(&self, v: [u8; 4]) -> bool
    where
        Self: Sized,
    {
        true
    }
}
pub trait Shape { fn area(&self) -> f64; }
pub mod util { pub fn go<'a>(s: &'a str) -> &'a str { s } }
macro_rules! twice { ($e:expr) => { $e * 2 }; }
`,
    );
    expect(out).toEqual([
      "struct Point L3-3",
      "enum Kind L4-4",
      "constant MAX L5-5",
      "impl impl Point<T> L6-17",
      "  function new L7-10",
      "  function helper L11-16",
      "trait Shape L18-18",
      "module util L19-19",
      "macro twice L20-20",
    ]);
  });

  it("java: classes, members, annotations on the line, generics, no calls or fields", () => {
    const out = show(
      "java",
      `package a;
public class Foo<T> extends Bar {
    private final Map<String, List<Foo>> cache = new HashMap<>();
    public Foo(int x) { this.x = x; }
    @Override public String toString() { return "x(" + x + ") {"; }
    static <U> U id(U u) {
        if (u == null) { return null; }
        new Thread(() -> {}).start();
        return u;
    }
    interface Inner { void run(); }
    enum Color { RED, GREEN }
}
`,
    );
    expect(out).toEqual([
      "class Foo L2-13",
      "  method Foo L4-4",
      "  method toString L5-5",
      "  method id L6-10",
      "  interface Inner L11-11",
      "  enum Color L12-12",
    ]);
  });

  it("kotlin: classes, functions with expression bodies and receivers", () => {
    const out = show(
      "kotlin",
      `package a
class Repo(val db: Db) : Base() {
    fun find(id: Int): Item? {
        return db.get(id)
    }
    private fun quick(x: Int) = x * 2
    fun String.shout(): String = uppercase()
}
object Util { fun go() {} }
interface Api { fun call(): Int }
`,
    );
    expect(out).toEqual([
      "class Repo L2-8",
      "  function find L3-5",
      "  function quick L6-6",
      "  function shout L7-7",
      "object Util L9-9",
      "interface Api L10-10",
    ]);
  });

  it("csharp: namespace, classes, async methods, expression-bodied members, no properties", () => {
    const out = show(
      "csharp",
      `namespace App.Core {
    public class Service {
        public int Count { get; set; }
        public Service(int n) { Count = n; }
        public async Task<int> RunAsync(string s) {
            if (s == null) { return 0; }
            return await Inner(s);
        }
        private static void Log(string m) => Console.WriteLine(m);
    }
    public interface IRepo { void Save(); }
}
`,
    );
    expect(out).toEqual([
      "namespace App.Core L1-12",
      "  class Service L2-10",
      "    method Service L4-4",
      "    method RunAsync L5-8",
      "    method Log L9-9",
      "  interface IRepo L11-11",
    ]);
  });

  it("swift: types, extensions, init and operators", () => {
    const out = show(
      "swift",
      `import Foundation
public struct Point {
    var x: Int
    public init(x: Int) { self.x = x }
    mutating func move(by d: Int) { x += d }
}
extension Point: Equatable {
    static func == (a: Point, b: Point) -> Bool { a.x == b.x }
}
protocol Shape { func area() -> Double }
func free() {}
`,
    );
    expect(out).toEqual([
      "struct Point L2-6",
      "  function init L4-4",
      "  function move L5-5",
      "extension Point L7-9",
      "  function == L8-8",
      "protocol Shape L10-10",
      "function free L11-11",
    ]);
  });

  it("c++: namespaces, class members including prototypes, definitions; not initialisers", () => {
    const out = show(
      "cpp",
      `#include <vector>
namespace geo {
class Shape {
public:
    virtual ~Shape();
    virtual double area() const = 0;
    void scale(double k) { s *= k; }
};
struct Pt { int x; int y; };
int add(int a, int b) {
    if (a > b) { return a; }
    return a + b;
}
}
static int counter = compute(3);
void helper(int x);
`,
    );
    expect(out).toEqual([
      "namespace geo L2-14",
      "  class Shape L3-8",
      "    function ~Shape L5-5",
      "    function area L6-6",
      "    function scale L7-7",
      "  struct Pt L9-9",
      "  function add L10-13",
      "function helper L16-16",
    ]);
  });

  it("c: structs and functions, skipping loop and call bodies", () => {
    expect(
      show(
        "c",
        `struct node { int v; struct node *next; };
typedef struct { int a; } T;
int main(int argc, char **argv) {
    while (1) { foo(); }
    return 0;
}
`,
      ),
    ).toEqual(["struct node L1-1", "function main L3-6"]);
  });

  it("ruby: modules, classes, methods, endless and one-line defs", () => {
    const out = show(
      "ruby",
      `module App
  class User < Base
    def initialize(name)
      @name = name
    end
    def self.build(n) = new(n)
    def greet; "hi"; end
    def full
      if true
        1
      end
    end
  end
end
`,
    );
    expect(out).toEqual([
      "module App L1-14",
      "  class User L2-13",
      "    method initialize L3-5",
      "    method self.build L6-6",
      "    method greet L7-7",
      "    method full L8-12",
    ]);
  });

  it("shell: both function forms, ignoring comments and braces in strings", () => {
    expect(
      show(
        "shell",
        `#!/bin/sh
# helper() { not real
log() {
  echo "x"
}
function build {
  if [ -f x ]; then echo '}'; fi
}
`,
      ),
    ).toEqual(["function log L3-5", "function build L6-8"]);
  });

  it("css: selectors, one-line rules, at-rules with members", () => {
    expect(
      show(
        "css",
        `:root { --a: 1; }
.btn:hover {
  color: red;
}
@media (max-width: 600px) {
  .btn { color: blue; }
  .card { margin: 0; }
}
@keyframes spin { from { opacity: 0 } to { opacity: 1 } }
`,
      ),
    ).toEqual([
      "selector :root L1-1",
      "selector .btn:hover L2-4",
      "at-rule @media (max-width: 600px) L5-8",
      "  selector .btn L6-6",
      "  selector .card L7-7",
      "at-rule @keyframes spin L9-9",
    ]);
  });

  it("markdown: nested headings, none inside code fences, ends before the next peer", () => {
    expect(
      show("markdown", "# Title\ntext\n## Install\n```sh\n# not a heading\n```\n### Sub\n## Use\n"),
    ).toEqual([
      "heading Title L1-8",
      "  heading Install L3-7",
      "    heading Sub L7-7",
      "  heading Use L8-8",
    ]);
  });

  it("json: top-level keys with the lines their values span; braces in strings do not count", () => {
    expect(
      show(
        "json",
        `{
  "name": "x { y",
  "scripts": {
    "build": "tsc",
    "test": "vitest"
  },
  "files": [
    "dist"
  ],
  "version": "1.0.0"
}
`,
      ),
    ).toEqual(["key name L2-2", "key scripts L3-6", "key files L7-9", "key version L10-10"]);
    expect(show("json", '[{"a": 1}]')).toEqual([]);
  });

  it("yaml: top-level keys, sections end before trailing comments and blanks", () => {
    expect(
      show(
        "yaml",
        `name: ci
on:
  push:
    branches: [main]
jobs:
  build:
    runs-on: ubuntu
# comment

env: x
`,
      ),
    ).toEqual(["key name L1-1", "key on L2-4", "key jobs L5-7", "key env L10-10"]);
  });
});

describe("lexicalOutline limits", () => {
  it("returns nothing for empty or unrecognisable input and never throws on garbage", () => {
    for (const lang of ["rust", "java", "c", "ruby", "css", "json", "yaml", "markdown"] as const) {
      expect(lexicalOutline(lang, "")).toEqual([]);
      expect(() => lexicalOutline(lang, '}}}{{{ ((( """ /* \u0000\n\n)))')).not.toThrow();
    }
  });

  it("stops at the symbol cap on a generated file", () => {
    const text = Array.from({ length: 5000 }, (_, i) => `fn f${i}() {}`).join("\n");
    expect(lexicalOutline("rust", text)).toHaveLength(2000);
  });

  it("is linear on a long unterminated declaration", () => {
    const text = `fn a(${"x, ".repeat(200_000)}\n`;
    const t0 = performance.now();
    lexicalOutline("rust", text);
    expect(performance.now() - t0).toBeLessThan(1500);
  });
});
