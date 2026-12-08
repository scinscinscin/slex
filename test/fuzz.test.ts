import { describe, expect, it } from "vitest";
import { CommonEngine, Slex } from "../src/index";

// Deterministic PRNG so that fuzz failures are reproducible
function makeRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

type Random = () => number;

function pick<T>(random: Random, items: T[]): T {
  return items[Math.floor(random() * items.length)];
}

const ATOMS = [
  "a",
  "b",
  "c",
  "1",
  "[ab]",
  "[a-c]",
  "[0-9]",
  "[A-Z]",
  "${__letter}",
  "${__uppercase_letter}",
  "${__decimal_digit}",
  "${__word}",
  "${__whitespace}",
];

// negation is only valid on single-character patterns
const NEGATABLE_ATOMS = [
  "a",
  "b",
  "c",
  "1",
  "[ab]",
  "[a-c]",
  "[A-Z]",
  "${__letter}",
  "${__decimal_digit}",
  "${__uppercase_letter}",
];

function randomPattern(random: Random, depth: number, names: string[]): string {
  if (names.length > 0 && random() < 0.2) return "${" + pick(random, names) + "}";
  if (depth <= 0 || random() < 0.35) return pick(random, ATOMS);

  const choice = random();
  if (choice < 0.3) return randomPattern(random, depth - 1, names) + randomPattern(random, depth - 1, names);
  if (choice < 0.55)
    return "(" + randomPattern(random, depth - 1, names) + "|" + randomPattern(random, depth - 1, names) + ")";
  if (choice < 0.75) return "(" + randomPattern(random, depth - 1, names) + ")" + pick(random, ["*", "+", "?"]);
  if (choice < 0.85) return "(" + randomPattern(random, depth - 1, names) + ")^";
  return "(" + pick(random, NEGATABLE_ATOMS) + ")!";
}

function collectTokens(engine: CommonEngine<number, {}>) {
  const tokens: unknown[] = [];

  while (engine.hasNextToken()) {
    const result = engine.tryGetNextToken();
    if (result.success) {
      tokens.push({
        type: result.token.type,
        lexeme: result.token.lexeme,
        line: result.token.line,
        column: result.token.column,
      });
    } else {
      tokens.push({ error: result.reason, line: result.line, column: result.column });
    }
  }

  return tokens;
}

describe("randomized tree/DFA differential tests", () => {
  it("produces identical tokens for randomly generated lexers", () => {
    const random = makeRandom(0xc0ffee);
    let comparedCases = 0;

    for (let iteration = 0; iteration < 250; iteration++) {
      const generator = new Slex<number, {}>({ EOF_TYPE: 0, isHigherPrecedence: () => false });
      const ruleCount = 1 + Math.floor(random() * 4);
      const names: string[] = [];

      for (let i = 0; i < ruleCount; i++) {
        const expression = randomPattern(random, 2, names);
        if (expression.length > 120) continue;

        try {
          generator.addRule("rule" + i, expression, i + 1);
          names.push("rule" + i);
        } catch {
          // nullable or otherwise invalid rules are rejected for both engines before they are registered
        }
      }

      if (generator.environment.size === 0) continue;

      const inputLength = Math.floor(random() * 9);
      let input = "";
      for (let i = 0; i < inputLength; i++) input += pick(random, ["a", "b", "c", "1", "A", "_", " ", "\n"]);

      const treeEngine = generator.generate(input, () => ({}));
      const dfaEngine = generator.compile().generate(input, () => ({}));

      const message = "input: " + JSON.stringify(input);
      expect(collectTokens(dfaEngine), message).toEqual(collectTokens(treeEngine));
      comparedCases++;
    }

    expect(comparedCases).toBeGreaterThan(0);
  });
});
