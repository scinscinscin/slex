import { describe, expect, it } from "vitest";
import { Slex } from "../src/index";

// prettier-ignore
enum Type {
  IDENTIFIER, SELECT, NUMBER, CUSTOM, EOF,
}

function keywordGenerator() {
  return new Slex<Type, {}>({
    EOF_TYPE: Type.EOF,
    isHigherPrecedence: ({ current }) => current === Type.IDENTIFIER,
  });
}

describe("addKeywords", () => {
  it("adds case sensitive keywords that win over identifiers", () => {
    const generator = keywordGenerator();
    generator.addRule("identifier", "(${__letter})+", Type.IDENTIFIER);
    generator.addKeywords(["select", "from"], Type.SELECT);

    const treeTypes = generator
      .generate("select FROM from", () => ({}))
      .getAllTokens()
      .map((token) => token.type);
    expect(treeTypes).toEqual([Type.SELECT, Type.IDENTIFIER, Type.SELECT, Type.EOF]);

    const compiledTypes = generator
      .compile()
      .generate("select FROM from", () => ({}))
      .getAllTokens()
      .map((token) => token.type);
    expect(compiledTypes).toEqual(treeTypes);
  });

  it("adds case insensitive keywords", () => {
    const generator = keywordGenerator();
    generator.addRule("identifier", "(${__letter})+", Type.IDENTIFIER);
    generator.addKeywords(["select", "from"], Type.SELECT, { caseInsensitive: true });

    const types = generator
      .generate("SELECT From select", () => ({}))
      .getAllTokens()
      .map((token) => token.type);
    expect(types).toEqual([Type.SELECT, Type.SELECT, Type.SELECT, Type.EOF]);
  });

  it("escapes keywords that contain non alphanumeric characters", () => {
    const generator = new Slex<Type, {}>({ EOF_TYPE: Type.EOF });
    generator.addKeywords(["__proto__"], Type.CUSTOM);

    const tokens = generator.generate("__proto__", () => ({})).getAllTokens();
    expect(tokens.map((token) => [token.type, token.lexeme])).toEqual([
      [Type.CUSTOM, "__proto__"],
      [Type.EOF, ""],
    ]);
  });
});

describe("addRules", () => {
  it("adds multiple rules at once", () => {
    const generator = new Slex<Type, {}>({ EOF_TYPE: Type.EOF });
    generator.addRules([
      { name: "number", expression: "(${__decimal_digit})+", emit: Type.NUMBER },
      { name: "value", expression: "value", emit: Type.CUSTOM },
    ]);

    const tokens = generator.generate("value 42", () => ({})).getAllTokens();
    expect(tokens.map((token) => [token.type, token.lexeme])).toEqual([
      [Type.CUSTOM, "value"],
      [Type.NUMBER, "42"],
      [Type.EOF, ""],
    ]);
  });
});

describe("addCharacterClass", () => {
  it("exposes a custom character class as a variable", () => {
    const generator = new Slex<Type, {}>({ EOF_TYPE: Type.EOF });
    generator.addCharacterClass("__vowel", (ch) => "aeiou".includes(ch));
    generator.addRule("vowels", "(${__vowel})+", Type.CUSTOM);

    const lexemes = generator
      .generate("aeiou", () => ({}))
      .getAllTokens()
      .map((token) => token.lexeme);
    expect(lexemes).toEqual(["aeiou", ""]);

    const compiledLexemes = generator
      .compile()
      .generate("aeiou", () => ({}))
      .getAllTokens()
      .map((token) => token.lexeme);
    expect(compiledLexemes).toEqual(lexemes);
  });

  it("works inside negated groups", () => {
    const generator = new Slex<Type, {}>({ EOF_TYPE: Type.EOF });
    generator.addCharacterClass("__vowel", (ch) => "aeiou".includes(ch));
    generator.addRule("consonants", "(${__vowel})!", Type.CUSTOM);

    const lexemes = generator
      .generate("bcd", () => ({}))
      .getAllTokens()
      .map((token) => token.lexeme);
    expect(lexemes).toEqual(["b", "c", "d", ""]);
  });
});

describe("engines", () => {
  it("supports iteration, getAllTokens and reset without an isHigherPrecedence callback", () => {
    const generator = new Slex<Type, {}>({ EOF_TYPE: Type.EOF });
    generator.addRule("number", "(${__decimal_digit})+", Type.NUMBER);

    const engine = generator.generate("1 2", () => ({}));
    expect([...engine].map((token) => token.lexeme)).toEqual(["1", "2", ""]);

    engine.reset();
    expect(engine.getAllTokens().map((token) => token.lexeme)).toEqual(["1", "2", ""]);

    const compiled = generator.compile().generate("1 2", () => ({}));
    expect(compiled.getAllTokens().map((token) => token.lexeme)).toEqual(["1", "2", ""]);

    compiled.reset();
    expect([...compiled].map((token) => token.lexeme)).toEqual(["1", "2", ""]);
  });
});
