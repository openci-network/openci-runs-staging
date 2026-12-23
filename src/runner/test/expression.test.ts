import { describe, expect, test } from "bun:test";
import { condition, conditionReferencesSecrets, evaluate, interpolate, referencesSecrets, UNKNOWN, type Lookup } from "../src/expression.ts";

const contexts: Record<string, string | boolean | null> = { "matrix.os": "ubuntu-24.04", "matrix.shard": "6", "env.MODE": "fast", "runner.os": "Linux", "github.event_name": "push", "matrix.flag": true };
const lookup: Lookup = (path) => contexts[path.join(".")] ?? (path[0] === "matrix" || path[0] === "env" ? null : UNKNOWN);

describe("evaluate", () => {
  test.each([
    ["matrix.os", "ubuntu-24.04"],
    ["matrix['os']", "ubuntu-24.04"],
    ["matrix.shard == 6", true],
    ["matrix.shard == '6'", true],
    ["env.MODE == 'FAST'", true],
    ["runner.os != 'Linux'", false],
    ["matrix.missing", null],
    ["matrix.missing || 'fallback'", "fallback"],
    ["matrix.flag && 'yes' || 'no'", "yes"],
    ["!(matrix.os == 'x') && (1 < 2)", true],
    ["contains(matrix.os, 'UBUNTU') && startsWith(matrix.os, 'ubuntu') && endsWith(matrix.os, '24.04')", true],
    ["'it''s'", "it's"],
    ["always() && !cancelled() && success() && !failure()", true],
  ])("%s", (source, expected) => {
    expect(evaluate(source, lookup)).toBe(expected);
  });

  test("anything the runner cannot know is unknown, and && and || short-circuit around it", () => {
    expect(evaluate("steps.a.outputs.x", lookup)).toBe(UNKNOWN);
    expect(evaluate("github.ref == 'refs/heads/main'", lookup)).toBe(UNKNOWN);
    expect(evaluate("fromJSON('[1]')", lookup)).toBe(UNKNOWN);
    expect(evaluate("false && github.ref", lookup)).toBe(false);
    expect(evaluate("true || github.ref", lookup)).toBe(true);
    expect(evaluate("github.ref && true", lookup)).toBe(UNKNOWN);
    expect(evaluate("matrix.*.os", lookup)).toBe(UNKNOWN);
  });

  test("invalid syntax throws", () => {
    for (const source of ["matrix.os ==", "'open", "a b", "matrix..x", "1 +"]) expect(() => evaluate(source, lookup)).toThrow();
  });

  test.each([
    ["true == 1", true],
    ["0 == false", true],
    ["'0' == false", true],
    ["null == 0", true],
    ["null == ''", true],
    ["'   ' == 0", true],
    ["'0x10' == 16", true],
    ["'0xffffffff' == -1", true],
    ["'0x80000000' == -2147483648", true],
    ["'0o17' == 15", true],
    ["'1e3' == 1000", true],
    ["' 6 ' == 6", true],
    ["matrix.missing == null", true],
    ["'01' == 1", true],
    ["'01' == '1'", false],
    ["'true' == true", false],
    ["'false' == false", false],
    ["'abc' == 0", false],
    ["true != 1", false],
    ["0 != false", false],
    ["'0' != false", false],
    ["null != 0", false],
    ["'abc' != 0", true],
  ])("loose equality %s is %s", (source, expected) => {
    expect(evaluate(source, lookup)).toBe(expected);
  });

  test("unknown identifiers that exist on Object.prototype are context lookups, not keywords", () => {
    const lookup: Lookup = () => UNKNOWN;
    for (const word of ["constructor", "toString", "__proto__", "valueOf", "hasOwnProperty"]) {
      expect(evaluate(word, lookup), word).toBe(UNKNOWN);
      expect(condition("${{ " + word + " }}", lookup), word).toBeNull();
      expect(interpolate("[${{ " + word + " }}]", lookup), word).toBe("[]");
    }
    expect(evaluate("true", lookup)).toBe(true);
    expect(evaluate("false", lookup)).toBe(false);
    expect(evaluate("null", lookup)).toBeNull();
  });

  test("numeric literals accept decimal, exponent, hex and octal forms", () => {
    expect(evaluate("1e3", lookup)).toBe(1000);
    expect(evaluate("1.5e-2", lookup)).toBe(0.015);
    expect(evaluate("-1e3", lookup)).toBe(-1000);
    expect(evaluate("0xff", lookup)).toBe(255);
    expect(evaluate("0XFF", lookup)).toBe(255);
    expect(evaluate("-0x10", lookup)).toBe(-16);
    expect(evaluate("0o17", lookup)).toBe(15);
    expect(evaluate("0O17", lookup)).toBe(15);
    expect(evaluate("0xff == 255", lookup)).toBe(true);
    expect(evaluate("0o17 == 15", lookup)).toBe(true);
    expect(evaluate("1e3 == 1000", lookup)).toBe(true);
    expect(evaluate("1.5e-2 == 0.015", lookup)).toBe(true);
  });

  test("invalid numeric literals throw", () => {
    for (const source of ["0x", "0o8", "1e", "0xgg"]) expect(() => evaluate(source, lookup)).toThrow();
  });
});

describe("interpolate and condition", () => {
  test("templates are replaced, unknown and invalid ones become empty", () => {
    expect(interpolate("a-${{ matrix.os }}-${{ github.ref }}-${{ env.MODE }}-${{ 1 + }}-${{ matrix.flag }}-${{ matrix.missing }}", lookup)).toBe("a-ubuntu-24.04--fast--true-");
  });

  test("numbers interpolate with .NET G15 text", () => {
    const values = new Map<string, number>([["n", 1e20], ["small", 1e-5], ["version", 3.1]]);
    const numberLookup: Lookup = (path) => values.get(path[0] as string) ?? UNKNOWN;
    expect(interpolate("${{ n }} ${{ small }} ${{ version }}", numberLookup)).toBe("1E+20 1E-05 3.1");
  });
  test("a condition is true, false, or null when it depends on something unknown", () => {
    expect(condition("always()", lookup)).toBe(true);
    expect(condition("${{ matrix.shard == 6 }}", lookup)).toBe(true);
    expect(condition("${{ 1e3 == 1000 }}", lookup)).toBe(true);
    expect(condition("${{ 0xff == 255 }}", lookup)).toBe(true);
    expect(condition("${{ 0o17 == 15 }}", lookup)).toBe(true);
    expect(condition("${{ always() && matrix.os == 'macos-latest' }}", lookup)).toBe(false);
    expect(condition("github.event_name != 'merge_group'", lookup)).toBe(true);
    expect(condition("${{ !cancelled() && steps.build.outcome == 'success' }}", lookup)).toBeNull();
    expect(condition("matrix.os ==", lookup)).toBeNull();
    expect(condition(false, lookup)).toBe(false);
  });

  test("loose equality drives a condition", () => {
    expect(condition("${{ null == 0 }}", lookup)).toBe(true);
  });

  test("a template closes at the first }} outside single-quoted strings", () => {
    expect(condition("${{ contains('a}}b', '}}') }}", lookup)).toBe(true);
    expect(interpolate("${{ contains('a}}b', '}}') }}", lookup)).toBe("true");
  });

  test("escaped single quotes do not close or reopen a string", () => {
    expect(condition("${{ contains('it''s }}', '}}') }}", lookup)).toBe(true);
    expect(interpolate("${{ contains('it''s }}', '}}') }}", lookup)).toBe("true");
  });

  test("multiple templates with brace-containing strings are replaced", () => {
    expect(interpolate("${{ contains('a}}b', '}}') }}-${{ env.MODE }}", lookup)).toBe("true-fast");
  });

  test("a literal string containing braces is not treated as the template end", () => {
    expect(interpolate("x ${{ '}}' }} y", lookup)).toBe("x }} y");
  });

  test("malformed templates with an unmatched single quote still end at the first }}", () => {
    expect(interpolate("${{ matrix.os == 'ubuntu }}", lookup)).toBe("");
    expect(interpolate("${{ 'oops }} and ${{ matrix.os }}", lookup)).toBe(" and ubuntu-24.04");
  });
});

describe("secret references", () => {
  test("a template mentioning secrets or the workflow token counts, plain words do not", () => {
    expect(referencesSecrets("echo ${{ secrets.TOKEN }}")).toBe(true);
    expect(referencesSecrets("echo ${{ toJSON(secrets) }}")).toBe(true);
    expect(referencesSecrets("x ${{ github.token }}")).toBe(true);
    expect(referencesSecrets("echo secrets are not templates")).toBe(false);
    expect(referencesSecrets("${{ matrix.os }}")).toBe(false);
    expect(conditionReferencesSecrets("secrets.X != ''")).toBe(true);
    expect(conditionReferencesSecrets("matrix.os == 'a'")).toBe(false);
  });

  test("a secret after a string containing }} is still detected", () => {
    expect(referencesSecrets("${{ contains('}}', secrets.TOKEN) }}")).toBe(true);
    expect(referencesSecrets("${{ contains('a}}b', '}}') }}")).toBe(false);
  });

  test("a secret after a malformed template with an unmatched quote is still detected", () => {
    expect(referencesSecrets("${{ 'oops }} ${{ secrets.TOKEN }}")).toBe(true);
  });

  test("quoted literals are not secret references, but real context references are", () => {
    expect(conditionReferencesSecrets("matrix.suite == 'secrets'")).toBe(false);
    expect(conditionReferencesSecrets('matrix.suite == "secrets"')).toBe(false);
    expect(conditionReferencesSecrets("contains('github.token', matrix.suite)")).toBe(false);
    expect(conditionReferencesSecrets("'it''s secrets' == matrix.suite")).toBe(false);
    expect(conditionReferencesSecrets("secrets['X'] != ''")).toBe(true);
    expect(conditionReferencesSecrets("toJSON(secrets) != ''")).toBe(true);
    expect(conditionReferencesSecrets("matrix.suite == 'secrets' && secrets.X != ''")).toBe(true);
    expect(conditionReferencesSecrets("matrix.suite == 'secrets' || github.token != ''")).toBe(true);
    expect(referencesSecrets("echo ${{ matrix.suite == 'secrets' }}")).toBe(false);
    expect(referencesSecrets("echo ${{ contains('secrets', matrix.suite) }}")).toBe(false);
    expect(referencesSecrets("echo ${{ secrets['X'] }}")).toBe(true);
    expect(referencesSecrets("echo ${{ toJSON(secrets) }}")).toBe(true);
    expect(referencesSecrets("echo ${{ matrix.suite == 'secrets' && secrets.X != '' }}")).toBe(true);
    expect(referencesSecrets("echo ${{ 'github.token' }}")).toBe(false);
  });
});
