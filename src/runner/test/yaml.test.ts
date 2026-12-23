import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { asText, parseYaml, YamlError, type YamlValue } from "../src/yaml.ts";

const parse = (...lines: string[]): YamlValue => parseYaml(`${lines.join("\n")}\n`);

describe("parseYaml structure", () => {
  test("nested mappings and sequences, including a sequence at the indent of its key", () => {
    expect(parse("a:", "  b: 1", "  c:", "    - x", "    - y: 2", "      z: 3", "d:", "- 1", "- 2", "e: end")).toEqual({
      a: { b: 1, c: ["x", { y: 2, z: 3 }] },
      d: [1, 2],
      e: "end",
    });
  });

  test("a sequence item may start a nested sequence or mapping on the dash line", () => {
    expect(parse("- - a", "  - b", "- k: v", "  l: w", "-", "  m: n")).toEqual([["a", "b"], { k: "v", l: "w" }, { m: "n" }]);
  });

  test("null, booleans and plain numbers resolve; quoted values stay text", () => {
    expect(parse("a: ~", "b:", "c: null", "d: true", "e: False", "f: 1.20", "g: 0x1F", "h: 'true'", 'i: ""')).toEqual({ a: null, b: null, c: null, d: true, e: false, f: 1.2, g: 31, h: "true", i: "" });
  });

  test("plain scalars follow GitHub YamlObjectReader numbers; quoted, block, keys and versions stay text", () => {
    const cases: Array<[string, YamlValue]> = [
      ["0", 0], ["42", 42], ["-7", -7], ["+1", 1], ["007", 7], ["0755", 755],
      ["0x1F", 31], ["0xFFFFFFFF", -1], ["0x00000000F", 15], ["0x000000000", 0], ["0x0FFFFFFFF", -1], ["0o10", 8], ["0o777", 511],
      ["1e3", 1000], ["1E-3", 0.001], [".5", 0.5], ["+.5", 0.5], ["5.", 5], ["3.10", 3.1], ["1.0", 1],
      ["12345678901234567890", 12345678901234567000],
      ["1_000", "1_000"], ["1.2.3", "1.2.3"], ["2024-01-01", "2024-01-01"], ["v1.2", "v1.2"], ["1e", "1e"], [".", "."],
      ["0x", "0x"], ["0o", "0o"], ["0X1F", "0X1F"], ["0O10", "0O10"], ["-0x10", "-0x10"], ["+0x10", "+0x10"], ["0o8", "0o8"],
      ["0xG", "0xG"], ["1e3x", "1e3x"], ["1 2", "1 2"], ["3.10.0", "3.10.0"], ["Infinity", "Infinity"], ["NaN", "NaN"], ["+.nan", "+.nan"], ["-.NaN", "-.NaN"],
      ["'3.10'", "3.10"], ['"8.0"', "8.0"], ["'0755'", "0755"], ['"0x1F"', "0x1F"], ["'1e3'", "1e3"],
    ];
    for (const [text, expected] of cases) expect(parse("v: " + text), text).toEqual({ v: expected });
    expect(parse("v: .inf", "w: +.Inf", "x: -.INF")).toEqual({ v: Infinity, w: Infinity, x: -Infinity });
    expect(parse("v: .nan", "w: .NaN", "x: .NAN")).toEqual({ v: NaN, w: NaN, x: NaN });
    expect(Object.is((parse("v: -0.0") as { v: number }).v, -0)).toBe(true);
    expect(parse("a: |", "  3.10", "b: >-", "  8.0", "c: |", "  echo 3.10", "  0755", "1.0: key", "3.10: other")).toEqual({
      a: "3.10\n",
      b: "8.0",
      c: "echo 3.10\n0755\n",
      "1.0": "key",
      "3.10": "other",
    });
    expect(parse("v: {1.0: 2.0, 3.10: 4}")).toEqual({ v: { "1.0": 2, "3.10": 4 } });
  });

  test("asText writes numbers with .NET G15, matching GitHub NumberToken and EvaluationResult text", () => {
    const cases: Array<[number, string]> = [
      [3.1, "3.1"], [8, "8"], [755, "755"], [1000, "1000"], [0.5, "0.5"], [5, "5"],
      [12345678901234567000, "1.23456789012346E+19"],
      [1e14, "100000000000000"], [1e15, "1E+15"], [1e20, "1E+20"],
      [1e-4, "0.0001"], [1e-5, "1E-05"], [1e-20, "1E-20"],
      [-0, "-0"], [0, "0"], [Infinity, "Infinity"], [-Infinity, "-Infinity"], [NaN, "NaN"],
      [123456789012344.4, "123456789012344"], [123456789012345.6, "123456789012346"],
      [999999999999999.5, "1E+15"], [5e-324, "4.94065645841247E-324"],
    ];
    for (const [value, expected] of cases) expect(asText(value), String(value)).toBe(expected);
    expect(asText((parse("v: 3.10") as { v: YamlValue }).v)).toBe("3.1");
    expect(asText((parse("v: 8.0") as { v: YamlValue }).v)).toBe("8");
    expect(asText((parse("v: 0755") as { v: YamlValue }).v)).toBe("755");
    expect(asText((parse("v: 12345678901234567890") as { v: YamlValue }).v)).toBe("1.23456789012346E+19");
    expect(asText((parse("v: .inf") as { v: YamlValue }).v)).toBe("Infinity");
    expect(asText((parse("v: -.inf") as { v: YamlValue }).v)).toBe("-Infinity");
    expect(asText((parse("v: .nan") as { v: YamlValue }).v)).toBe("NaN");
  });

  test("the on key is a plain string key and a document start marker is allowed", () => {
    expect(parse("---", "on: push")).toEqual({ on: "push" });
  });

  test("an empty document is null", () => {
    expect(parseYaml("# nothing\n")).toBeNull();
  });

  test("a document end marker may be followed only by blank and comment lines", () => {
    expect(parseYaml("a: 1\n...\n")).toEqual({ a: 1 });
    expect(parseYaml("a: 1\n...")).toEqual({ a: 1 });
    expect(parseYaml("a: 1\n... # end\n\n# done\n")).toEqual({ a: 1 });
  });
});

describe("parseYaml comments and scalars", () => {
  test("comments are dropped except inside quotes and when glued to a word", () => {
    expect(parse("# top", "a: 1 # trailing", "b: 'x # y'", 'c: "p # q"', "d: a#b", "e: # own line", "  - f # item", "  # between", "  - g")).toEqual({ a: 1, b: "x # y", c: "p # q", d: "a#b", e: ["f", "g"] });
  });

  test("plain scalars continue on more indented lines and fold into one line", () => {
    expect(parse("run: echo one", "  two", "", "  three", "next: ${{", "  (a &&", "  b) }}")).toEqual({ run: "echo one two\nthree", next: "${{ (a && b) }}" });
  });

  test("single quotes double their quote, double quotes take escapes and fold lines", () => {
    expect(parse("a: 'it''s'", 'b: "tab\\tq\\"\\u0041\\x42"', "c: 'one", "  two'", 'd: "x', "", '  y"')).toEqual({ a: "it's", b: 'tab\tq"AB', c: "one two", d: "x\ny" });
  });

  test("single-quoted folded lines keep trailing spaces before the closing quote", () => {
    expect(parse("a: 'x", "  y  '")).toEqual({ a: "x y  " });
    expect(parse("a: ' x ", " y '")).toEqual({ a: " x y " });
    expect(parse("a: 'x", "  y  ", "  z'")).toEqual({ a: "x y z" });
    expect(parse("a: 'x  '")).toEqual({ a: "x  " });
  });

  test("single-quoted folded lines treat a whitespace-only final line as a folded line break", () => {
    expect(parse("a: 'x", "  '")).toEqual({ a: "x " });
    expect(parse("a: 'x", "     '")).toEqual({ a: "x " });
    expect(parse("a: 'x", "  y", "  '")).toEqual({ a: "x y " });
    expect(parse("a: 'x", "  ", "  '")).toEqual({ a: "x\n" });
    expect(parse("a: 'x", "  y", "", "  '")).toEqual({ a: "x y\n" });
    expect(parse("a: 'x", "  ", "  ", "  '")).toEqual({ a: "x\n\n" });
    expect(parse("a: '", "  '")).toEqual({ a: " " });
  });

  test("an escaped line break in a double-quoted scalar is removed instead of folded to a space", () => {
    expect(parse('a: "foo\\', '  bar"')).toEqual({ a: "foobar" });
    expect(parse('a: "foo\\', '  bar\\', '  baz"')).toEqual({ a: "foobarbaz" });
    expect(parse('a: "foo\\', "", '  bar"')).toEqual({ a: "foo\nbar" });
    expect(parse('a: "foo  \\', '  bar"')).toEqual({ a: "foo  bar" });
    expect(parse('a: "foo\\\\', '  bar"')).toEqual({ a: "foo\\ bar" });
    expect(parse('a: ["foo\\', '  bar"]')).toEqual({ a: ["foobar"] });
    expect(parse('a: "foo\\', '  \\ ', '  foo"')).toEqual({ a: "foo  foo" });
    expect(parse('a: "foo\\ ', '  bar"')).toEqual({ a: "foo  bar" });
    expect(parse('a: "foo\\', '  "')).toEqual({ a: "foo" });
    expect(parse('a: "foo\\', "", '  "')).toEqual({ a: "foo\n" });
    expect(parse('a: "foo\\', '  bar\\', '  "')).toEqual({ a: "foobar" });
  });

  test("quoted keys and keys with colons that are not mapping indicators", () => {
    expect(parse('"a b": 1', "'c': 2", "url: http://x:80/y")).toEqual({ "a b": 1, c: 2, url: "http://x:80/y" });
  });
});

describe("parseYaml block scalars", () => {
  test("literal keeps lines, strip drops the final newline, keep preserves trailing blank lines", () => {
    expect(parse("a: |", "  one", "    two", "", "  three", "", "b: |-", "  x", "", "c: |+", "  y", "", "", "d: z")).toEqual({ a: "one\n  two\n\nthree\n", b: "x", c: "y\n\n\n", d: "z" });
  });

  test("keep chomping at end of input does not count the terminating line break twice", () => {
    expect(parseYaml("a: |+\n  x\n")).toEqual({ a: "x\n" });
    expect(parseYaml("a: >+\n  x\n")).toEqual({ a: "x\n" });
    expect(parseYaml("a: |+\n  x\n\n")).toEqual({ a: "x\n\n" });
    expect(parseYaml("a: |+\n  x\n\nb: y\n")).toEqual({ a: "x\n\n", b: "y" });
    expect(parseYaml("a: |+\n")).toEqual({ a: "" });
  });

  test("keep chomping ignores an unterminated whitespace-only final line but keeps deeper-indented whitespace (#320)", () => {
    expect(parseYaml("a: |+\n  x\n  ")).toEqual({ a: "x\n" });
    expect(parseYaml("a: >+\n  x\n  ")).toEqual({ a: "x\n" });
    expect(parseYaml("a: |+\n  x\n  \n")).toEqual({ a: "x\n\n" });
    expect(parseYaml("a: |+\n  x\n\n  ")).toEqual({ a: "x\n\n" });
    expect(parseYaml("a: |+\n  x")).toEqual({ a: "x\n" });
    expect(parseYaml("a: |+\n  x\n    ")).toEqual({ a: "x\n  \n" });
    expect(parseYaml("a: |+\n  x\n    \n")).toEqual({ a: "x\n  \n" });
    expect(parseYaml("a: |+\n  ")).toEqual({ a: "\n" });
    expect(parseYaml("a: |+\n  \n  ")).toEqual({ a: "\n\n" });
    expect(parseYaml("a: |-\n  x\n  ")).toEqual({ a: "x" });
    expect(parseYaml("a: |\n  x\n  ")).toEqual({ a: "x\n" });
    expect(parseYaml("a: |+\n  x\n  \nb: y\n")).toEqual({ a: "x\n\n", b: "y" });
  });

  test("folded joins lines with spaces, keeps blank lines and more indented lines", () => {
    expect(parse("a: >", "  one", "  two", "", "  three", "    indented", "  four", "b: >-", "  x", "  y")).toEqual({ a: "one two\nthree\n  indented\nfour\n", b: "x y" });
  });

  test("block scalar lines are not comments or keys, and an explicit indent indicator is honoured", () => {
    expect(parse("run: |", "  # not a comment", "  key: value", "x: |2", "    two extra", "y: 1")).toEqual({ run: "# not a comment\nkey: value\n", x: "  two extra\n", y: 1 });
  });

  test("a block scalar in a sequence ends at the next dash and an empty one is an empty string", () => {
    expect(parse("- |", "  a", "  b", "- >-", "  c", "  d", "- e: |", "    f", "  g: h", "- i: |")).toEqual(["a\nb\n", "c d", { e: "f\n", g: "h" }, { i: "" }]);
  });
});

describe("parseYaml flow collections", () => {
  test("flow sequences and mappings nest, take quotes and keep ${{ }} whole", () => {
    expect(parse("a: [x, 'y, z', \"w\", [1, 2], {k: v}]", "b: {k: [1, 2], 'q r': ~, s}", "c: []", "d: [${{ matrix.a }}, b, ]")).toEqual({
      a: ["x", "y, z", "w", [1, 2], { k: "v" }],
      b: { k: [1, 2], "q r": null, s: null },
      c: [],
      d: ["${{ matrix.a }}", "b"],
    });
  });

  test("a flow collection may span lines and carry comments", () => {
    expect(parse("a: [", "  1, # one", "  2,", "]", "b: after")).toEqual({ a: [1, 2], b: "after" });
  });

  test("a flow sequence is a valid sequence item and top-level node", () => {
    expect(parse("- [a, b]", "- {c: d}")).toEqual([["a", "b"], { c: "d" }]);
    expect(parse("[a, b]")).toEqual(["a", "b"]);
  });
});

describe("parseYaml rejects what it does not support", () => {
  test.each([
    ["an anchor", "a: &x 1"],
    ["an alias", "a: *x"],
    ["a merge key", "<<: *base"],
    ["a tag", "a: !!str 1"],
    ["tab indentation", "a:\n\tb: 1"],
    ["a duplicate key", "a: 1\na: 2"],
    ["a second document", "a: 1\n---\nb: 2"],
    ["content after a document end marker", "a: 1\n...\nb: 2"],
    ["a second document after a document end marker", "a: 1\n...\n---\nb: 2"],
    ["content on the document end marker line", "a: 1\n... b: 2"],
    ["an unterminated quote", "a: 'x"],
    ["an unterminated flow sequence", "a: [1, 2"],
    ["text after a quoted scalar", "a: 'x' y"],
    ["a bad indent", "a:\n    b: 1\n  c: 2"],
    ["an unknown escape", 'a: "\\q"'],
    ["a bare scalar after a mapping", "a: 1\nb"],
    ["a zero block scalar indent indicator", "a: |0\nb: 1"],
    ["a zero folded block scalar indent indicator", "a: >0\nb: 1"],
    ["a zero block scalar indent indicator after chomp", "a: |+0\nb: 1"],
    ["a zero block scalar indent indicator before chomp", "a: |0-\nb: 1"],
    ["NUL", "a: 1\0"],
  ])("%s throws YamlError", (_label, text) => {
    expect(() => parseYaml(text)).toThrow(YamlError);
  });

  test("nesting beyond the depth limit throws instead of overflowing the stack", () => {
    expect(() => parseYaml("a: " + "[".repeat(100) + "]".repeat(100))).toThrow(YamlError);
    expect(() => parseYaml(Array.from({ length: 100 }, (_, i) => `${" ".repeat(i)}k:`).join("\n"))).toThrow(YamlError);
  });

  test("a large unterminated flow collection or quoted scalar rejects in linear time", () => {
    // Rescanning the accumulated buffer on every appended line made these quadratic (~4 s and ~2 s here).
    const flow = ["a: [", ...Array.from({ length: 12000 }, (_, i) => `  x${i},`)].join("\n");
    const quote = ['a: "', ...Array.from({ length: 12000 }, (_, i) => `line${i}`)].join("\n");
    for (const text of [flow, quote]) {
      const started = performance.now();
      expect(() => parseYaml(text)).toThrow(YamlError);
      expect(performance.now() - started).toBeLessThan(1000);
    }
  });
});

describe("parseYaml on real workflow files", () => {
  const normalize = (value: unknown): unknown => {
    if (value === null || typeof value === "boolean" || typeof value === "number") return value;
    if (Array.isArray(value)) return value.map(normalize);
    if (typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, child]) => [key === "true" ? "on" : key, normalize(child)]));
    return value;
  };

  test.each(["starpilot-tests.yaml", "mhc-ci.yml"])("%s parses to the same document as Bun.YAML", (file) => {
    const text = readFileSync(join(import.meta.dir, "fixtures/workflows", file), "utf8");
    expect(JSON.parse(JSON.stringify(parseYaml(text)))).toEqual(normalize(Bun.YAML.parse(text)));
  });
});
