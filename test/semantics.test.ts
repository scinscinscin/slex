import { describe, expect, it } from "vitest";
import { Slex } from "../src/index";
import { lex, makeEngine, RuleSpec, tryFirstToken } from "./helpers/makeEngine";

describe("nullable rules", () => {
  it("rejects emitting rules that can match the empty string", () => {
    expect(() => makeEngine([["star", "(a)*"]])).toThrow(/empty string/);
    expect(() => makeEngine([["optional", "(a)?"]])).toThrow(/empty string/);
    expect(() => makeEngine([["either", "(a)*|b"]])).toThrow(/empty string/);
  });

  it("allows non-emitting definitions that can match the empty string", () => {
    const rules: RuleSpec[] = [
      ["maybe_a", "(a)*", false],
      ["word", "(${maybe_a})b"],
    ];
    expect(lex(rules, "b ab aab")).toEqual(["MATCH", "MATCH", "MATCH", "EOF"]);
  });

  it("rejects emitting rules that become nullable through a variable", () => {
    const rules: RuleSpec[] = [
      ["maybe_a", "(a)*", false],
      ["word", "${maybe_a}"],
    ];
    expect(() => makeEngine(rules)).toThrow(/empty string/);
  });

  it("rejects nullable rules even when the variable is defined afterwards", () => {
    const rules: RuleSpec[] = [
      ["word", "${later}"],
      ["later", "(a)*", false],
    ];
    expect(() => makeEngine(rules).generate("", () => ({}))).toThrow(/empty string/);
  });

  it("rejects empty expressions", () => {
    expect(() => makeEngine([["nothing", ""]])).toThrow(/empty regular expression/);
  });
});

describe("negation", () => {
  it("rejects negating patterns longer than one character", () => {
    const rules: RuleSpec[] = [["neg", "(ab)!"]];
    expect(() => makeEngine(rules)).toThrow(/single-character/);
  });

  it("rejects negating a variable that resolves to multiple characters", () => {
    const rules: RuleSpec[] = [
      ["neg", "(${pair})!"],
      ["pair", "ab", false],
    ];
    expect(() => makeEngine(rules).generate("xy", () => ({}))).toThrow(/single-character/);
  });

  it("allows negating a variable that resolves to a single character", () => {
    const rules: RuleSpec[] = [
      ["one", "a", false],
      ["neg", "(${one})!"],
    ];
    expect(lex(rules, "bc")).toEqual(["MATCH", "MATCH", "EOF"]);
  });
});

describe("negated intrinsics", () => {
  it("matches lowercase letters for negated uppercase letters", () => {
    const rules: RuleSpec[] = [["not_upper", "(${__uppercase_letter})!"]];
    expect(lex(rules, "aaa")).toEqual(["MATCH", "MATCH", "MATCH", "EOF"]);
  });

  it("does not match uppercase letters for negated uppercase letters", () => {
    expect(tryFirstToken([["not_upper", "(${__uppercase_letter})!"]], "A").success).toBe(false);
  });
});

describe("compile()", () => {
  it("does not mutate the rules it compiles", () => {
    enum Type {
      A,
      B,
      EOF,
    }

    const generator = new Slex<Type, {}>({ EOF_TYPE: Type.EOF, isHigherPrecedence: () => false });
    generator.addRule("a", "a", Type.A);
    generator.addRule("ref", "${a}", Type.B);

    const compiled = generator.compile();

    expect(generator.environment.get("a")!.getTokenType()).toBe(Type.A);

    // both rules match "a", so the first registered rule wins in either engine
    const compiledToken = compiled.generate("a", () => ({})).getNextToken();
    expect(compiledToken.type).toBe(Type.A);

    const treeToken = generator.generate("a", () => ({})).getNextToken();
    expect(treeToken.type).toBe(Type.A);
  });
});

describe("whitespace configuration", () => {
  it("restricts __whitespace to the configured whitespace characters", () => {
    const generator = new Slex<number, {}>({ EOF_TYPE: 0, whitespaceCharacters: ["\t"] });
    generator.addRule("ws", "${__whitespace}", 1);

    // space is no longer part of the whitespace set, so it is neither skipped nor matched
    expect(generator.generate(" ", () => ({})).tryGetNextToken().success).toBe(false);
  });

  it("matches non configured whitespace through negated __whitespace", () => {
    const generator = new Slex<number, {}>({ EOF_TYPE: 0, whitespaceCharacters: ["\t"] });
    generator.addRule("not_ws", "(${__whitespace})!", 1);

    const result = generator.generate(" ", () => ({})).tryGetNextToken();
    expect(result.success).toBe(true);
    if (result.success) expect(result.token.lexeme).toBe(" ");
  });

  it("keeps matching non whitespace under the default configuration", () => {
    const generator = new Slex<number, {}>({ EOF_TYPE: 0 });
    generator.addRule("not_ws", "(${__whitespace})!", 1);

    const result = generator.generate("x", () => ({})).tryGetNextToken();
    expect(result.success).toBe(true);
    if (result.success) expect(result.token.lexeme).toBe("x");
  });
});

describe("generate()", () => {
  it("does not pick up rules added after the engine was created", () => {
    enum Type {
      A,
      B,
      EOF,
    }

    const generator = new Slex<Type, {}>({ EOF_TYPE: Type.EOF, isHigherPrecedence: () => false });
    generator.addRule("a", "a", Type.A);

    const engine = generator.generate("b", () => ({}));
    generator.addRule("b", "b", Type.B);

    expect(engine.tryGetNextToken().success).toBe(false);
  });
});
