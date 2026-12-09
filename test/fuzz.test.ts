import { describe, expect, it } from "vitest";
import { CommonEngine, Slex, StreamEngine } from "../src/index";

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

// Builds a generator from random rules; returns null when every rule was rejected
function buildRandomGenerator(random: Random): Slex<number, {}> | null {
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

  return generator.environment.size === 0 ? null : generator;
}

function randomInput(random: Random): string {
  const inputLength = Math.floor(random() * 9);
  let input = "";
  for (let i = 0; i < inputLength; i++) input += pick(random, ["a", "b", "c", "1", "A", "_", " ", "\n"]);
  return input;
}

// Splits the input at up to three random boundaries
function chunkRandomly(input: string, random: Random): string[] {
  const cuts = new Set<number>([0, input.length]);
  const extraCuts = Math.floor(random() * 3);
  for (let i = 0; i < extraCuts; i++) cuts.add(Math.floor(random() * (input.length + 1)));

  const sorted = [...cuts].sort((a, b) => a - b);
  const chunks: string[] = [];
  for (let i = 0; i < sorted.length - 1; i++) chunks.push(input.slice(sorted[i], sorted[i + 1]));
  return chunks;
}

async function* asyncFrom(chunks: string[]): AsyncGenerator<string> {
  yield* chunks;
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

async function collectStreamTokens(engine: StreamEngine<number, {}>) {
  const tokens: unknown[] = [];

  for (;;) {
    const result = await engine.tryNext();
    if (result.success) {
      tokens.push({
        type: result.token.type,
        lexeme: result.token.lexeme,
        line: result.token.line,
        column: result.token.column,
      });
      if (result.token.type === 0) return tokens; // EOF_TYPE
    } else {
      tokens.push({ error: result.reason, line: result.line, column: result.column });
    }
  }
}

describe("randomized tree/DFA differential tests", () => {
  it("produces identical tokens for randomly generated lexers", async () => {
    const random = makeRandom(0xc0ffee);
    let comparedCases = 0;

    for (let iteration = 0; iteration < 250; iteration++) {
      const generator = buildRandomGenerator(random);
      if (generator === null) continue;

      const input = randomInput(random);
      const message = "input: " + JSON.stringify(input);

      const stringTree = collectTokens(generator.generate(input, () => ({})));
      const stringDfa = collectTokens(generator.compile().generate(input, () => ({})));
      expect(stringDfa, message).toEqual(stringTree);

      // stream engines on the same input, split at random chunk boundaries
      const chunks = chunkRandomly(input, random);
      const chunkMessage = message + ", chunks: " + JSON.stringify(chunks);

      const streamTree = await collectStreamTokens(generator.generate(asyncFrom(chunks), () => ({})));
      const streamDfa = await collectStreamTokens(generator.compile().generate(asyncFrom(chunks), () => ({})));
      expect(streamTree, chunkMessage).toEqual(stringTree);
      expect(streamDfa, chunkMessage).toEqual(stringTree);

      comparedCases++;
    }

    expect(comparedCases).toBeGreaterThan(0);
  });
});