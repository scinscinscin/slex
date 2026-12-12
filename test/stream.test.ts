import { describe, expect, it } from "vitest";
import { Readable } from "node:stream";
import { Slex, StreamEngine, TokenResult } from "../src/index";

enum Type {
  EOF,
  WORD,
  NUMBER,
  PLUS,
  STAR,
  COMMENT,
  KEYWORD,
}

function makeGenerator(): Slex<Type, {}> {
  const generator = new Slex<Type, {}>({
    EOF_TYPE: Type.EOF,
    // keywords beat words on ties, so "if" lexes as KEYWORD rather than WORD
    isHigherPrecedence: ({ current, next }) => current === Type.WORD && next === Type.KEYWORD,
    ignoreTokens: [Type.COMMENT],
  });

  generator.addRules([
    { name: "comment", expression: "$/$/(($\n)!)*", emit: Type.COMMENT },
    { name: "number", expression: "(${__decimal_digit})+", emit: Type.NUMBER, transformer: (s) => "N:" + s },
    { name: "word", expression: "(${__letter})+", emit: Type.WORD },
    { name: "plus", expression: "$+", emit: Type.PLUS },
    { name: "star", expression: "$*", emit: Type.STAR },
  ]);
  generator.addKeywords(["if", "then"], Type.KEYWORD);

  return generator;
}

const CORPUS: string[] = [
  "",
  "   \n  ",
  "ab 12 +34 cd",
  "if iffi the12 7*8",
  "//a comment\nab+1",
  "12//comment\n34 if then",
  "ab\ncd\n\nef 99",
  "//c1\n//c2\n//c3",
  "ab #cd",
  "ünïcödé wörld 42",
  // astral character: its surrogate pair gets split across small chunks
  "a😀b",
];

const CHUNK_SIZES = [1, 2, 3, 5, 7, 64, 10_000];

async function* chunked(input: string, size: number): AsyncGenerator<string> {
  for (let i = 0; i < input.length; i += size) yield input.slice(i, i + size);
}

function asyncFrom(chunks: string[]): AsyncIterable<string> {
  return (async function* () {
    yield* chunks;
  })();
}

type Collected = unknown[];

function collectString(engine: { hasNextToken(): boolean; tryGetNextToken(): TokenResult<Type, {}> }): Collected {
  const tokens: Collected = [];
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

async function collectStream(engine: StreamEngine<Type, {}>): Promise<Collected> {
  const tokens: Collected = [];
  for (;;) {
    const result = await engine.tryNext();
    if (result.success) {
      tokens.push({
        type: result.token.type,
        lexeme: result.token.lexeme,
        line: result.token.line,
        column: result.token.column,
      });
      if (result.token.type === Type.EOF) return tokens;
    } else {
      tokens.push({ error: result.reason, line: result.line, column: result.column });
    }
  }
}

describe("stream engines", () => {
  it("tree-mode streaming matches string mode for every chunk size", async () => {
    const generator = makeGenerator();

    for (const input of CORPUS) {
      const expected = collectString(generator.generate(input, () => ({})));

      for (const size of CHUNK_SIZES) {
        const engine = generator.generate(chunked(input, size), () => ({}));
        expect(await collectStream(engine), `input ${JSON.stringify(input)} chunk size ${size}`).toEqual(expected);
      }
    }
  });

  it("compiled-mode streaming matches string mode for every chunk size", async () => {
    const generator = makeGenerator();

    for (const input of CORPUS) {
      const expected = collectString(generator.compile().generate(input, () => ({})));

      for (const size of CHUNK_SIZES) {
        const engine = generator.compile().generate(chunked(input, size), () => ({}));
        expect(await collectStream(engine), `input ${JSON.stringify(input)} chunk size ${size}`).toEqual(expected);
      }
    }
  });

  it("agrees with string mode when split at every possible boundary", async () => {
    const generator = makeGenerator();
    const input = "ab//c\n12+if";

    const expectedTree = collectString(generator.generate(input, () => ({})));
    const expectedDfa = collectString(generator.compile().generate(input, () => ({})));

    for (let i = 0; i <= input.length; i++) {
      const chunks = [input.slice(0, i), input.slice(i)];
      const label = `split at ${i}`;

      expect(await collectStream(generator.generate(asyncFrom(chunks), () => ({}))), label).toEqual(expectedTree);
      expect(await collectStream(generator.compile().generate(asyncFrom(chunks), () => ({}))), label).toEqual(
        expectedDfa
      );
    }
  });

  it("emits only EOF for an empty stream", async () => {
    const generator = makeGenerator();
    const engine = generator.compile().generate(chunked("", 4), () => ({}));

    expect(await collectStream(engine)).toEqual([{ type: Type.EOF, lexeme: "", line: 1, column: 0 }]);
  });

  it("keeps returning EOF from tryNext after the stream ends", async () => {
    const generator = makeGenerator();
    const engine = generator.compile().generate(chunked("ab", 1), () => ({}));

    // drain the stream: the first EOF arrives, then every further call keeps returning it
    let sawEof = false;
    while (!sawEof) {
      const result = await engine.tryNext();
      expect(result.success).toBe(true);
      sawEof = result.success && result.token.type === Type.EOF;
    }

    for (let i = 0; i < 3; i++) {
      const result = await engine.tryNext();
      expect(result.success && result.token.type).toBe(Type.EOF);
    }
  });

  it("yields every token including EOF once through the async iterator", async () => {
    const generator = makeGenerator();
    const engine = generator.compile().generate(chunked("ab+cd", 1), () => ({}));

    const seen: Type[] = [];
    for await (const token of engine) seen.push(token.type);

    expect(seen).toEqual([Type.WORD, Type.PLUS, Type.WORD, Type.EOF]);
  });

  it("throws from next() on lexer errors", async () => {
    const generator = makeGenerator();
    const engine = generator.generate(chunked("#ab", 1), () => ({}));

    await expect(engine.next()).rejects.toThrow(/Unexpected character '#'/);
  });

  it("rejects non-string chunks with guidance", async () => {
    const generator = makeGenerator();
    const byteStream = Readable.from([Buffer.from("ab")]);
    const engine = generator.generate(byteStream, () => ({}));

    await expect(engine.tryNext()).rejects.toThrow(/encoding/);
  });

  it("compiled mode pulls only the chunks it needs", async () => {
    const generator = makeGenerator();
    let yielded = 0;
    async function* counting(): AsyncGenerator<string> {
      for (const ch of "ab+cd") {
        yielded++;
        yield ch;
      }
    }

    const engine = generator.compile().generate(counting(), () => ({}));
    const first = await engine.tryNext();

    expect(first.success && first.token.lexeme).toBe("ab");
    // the word "ab" plus the "+" that proves no longer match exists; the rest is untouched
    expect(yielded).toBeLessThanOrEqual(3);
  });

  it("tree mode buffers the whole source before emitting", async () => {
    const generator = makeGenerator();
    let yielded = 0;
    async function* counting(): AsyncGenerator<string> {
      for (const ch of "ab+cd") {
        yielded++;
        yield ch;
      }
    }

    const engine = generator.generate(counting(), () => ({}));
    const first = await engine.tryNext();

    expect(first.success && first.token.lexeme).toBe("ab");
    // documented trade-off: without automaton state the tree matcher cannot know
    // whether a rule could match longer against unseen input, so it buffers everything
    expect(yielded).toBe(5);
  });

  it("closes the source when the async iterator breaks early", async () => {
    const generator = makeGenerator();
    let closed = false;
    async function* source(): AsyncGenerator<string> {
      try {
        yield "ab+cd";
        yield "ef";
      } finally {
        closed = true;
      }
    }

    const engine = generator.compile().generate(source(), () => ({}));
    for await (const _ of engine) break;

    expect(closed).toBe(true);
  });

  it("closes the source when the loop body throws", async () => {
    const generator = makeGenerator();
    let closed = false;
    async function* source(): AsyncGenerator<string> {
      try {
        yield "ab+cd";
        yield "ef";
      } finally {
        closed = true;
      }
    }

    const engine = generator.compile().generate(source(), () => ({}));
    await expect(
      (async () => {
        for await (const _ of engine) throw new Error("body failure");
      })()
    ).rejects.toThrow("body failure");

    expect(closed).toBe(true);
  });

  it("accepts an fs.ReadStream", async () => {
    const { createReadStream } = await import("node:fs");
    const { writeFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");

    const generator = makeGenerator();
    const input = "streamed 12+input from a file";
    const file = join(tmpdir(), `slex-stream-test-${process.pid}.txt`);
    await writeFile(file, input, "utf8");

    try {
      const stream = createReadStream(file, { encoding: "utf8", highWaterMark: 4 });
      const engine = generator.compile().generate(stream, () => ({}));
      const streamed = await collectStream(engine);

      expect(streamed).toEqual(collectString(generator.generate(input, () => ({}))));
    } finally {
      await rm(file, { force: true });
    }
  });
});

describe("stream engine async contract", () => {
  it("peek returns the same token the next scan returns, repeatedly", async () => {
    const generator = makeGenerator();
    const engine = generator.compile().generate(chunked("ab+cd", 1), () => ({}));

    for (let i = 0; i < 3; i++) {
      const peeked = await engine.tryPeekNextToken();
      const scanned = await engine.tryGetNextToken();
      expect(peeked, `iteration ${i}`).toEqual(scanned);
    }
  });

  it("peek keeps buffered text intact when chunks arrive mid-token", async () => {
    const generator = makeGenerator();
    // whitespace arrives in an earlier chunk than the token it precedes: without
    // the peek floor, trimming during the peek would discard text the restored
    // cursor still needs
    const engines = [
      generator.generate(asyncFrom(["  ", "ab"]), () => ({})),
      generator.compile().generate(asyncFrom(["  ", "ab"]), () => ({})),
    ];

    for (const engine of engines) {
      const peeked = await engine.tryPeekNextToken();
      expect(peeked.success && peeked.token.lexeme).toBe("ab");

      const scanned = await engine.tryGetNextToken();
      expect(scanned.success && scanned.token.lexeme).toBe("ab");
    }
  });

  it("peeking across a chunk boundary does not consume the lookahead", async () => {
    const generator = makeGenerator();
    const engine = generator.compile().generate(asyncFrom(["ab", "+cd"]), () => ({}));

    // the DFA needs "+" to prove "ab" is final; the peek must leave it buffered
    const peeked = await engine.tryPeekNextToken();
    expect(peeked.success && peeked.token.lexeme).toBe("ab");

    const scanned = await engine.tryGetNextToken();
    expect(scanned.success && scanned.token.lexeme).toBe("ab");

    const plus = await engine.tryGetNextToken();
    expect(plus.success && plus.token.type).toBe(Type.PLUS);
  });

  it("getNextToken throws on lexer errors", async () => {
    const generator = makeGenerator();
    const engine = generator.generate(chunked("#ab", 1), () => ({}));

    await expect(engine.getNextToken()).rejects.toThrow(/Unexpected character '#'/);
  });

  it("peekNextToken throws on lexer errors and leaves the scan position alone", async () => {
    const generator = makeGenerator();
    const engine = generator.compile().generate(chunked("#ab", 1), () => ({}));

    await expect(engine.peekNextToken()).rejects.toThrow(/Unexpected character '#'/);
    await expect(engine.tryGetNextToken()).resolves.toMatchObject({
      success: false,
      reason: expect.stringContaining("Unexpected character '#'"),
    });
  });

  it("hasNextToken tracks EOF like the synchronous engines", async () => {
    const generator = makeGenerator();
    const engine = generator.compile().generate(chunked("ab", 1), () => ({}));

    expect(await engine.hasNextToken()).toBe(true);
    expect((await engine.getNextToken()).type).toBe(Type.WORD);
    expect(await engine.hasNextToken()).toBe(true);
    expect((await engine.getNextToken()).type).toBe(Type.EOF);
    expect(await engine.hasNextToken()).toBe(false);
  });

  it("peeking at EOF does not advance the EOF state", async () => {
    const generator = makeGenerator();
    const engine = generator.compile().generate(chunked("", 4), () => ({}));

    const peeked = await engine.tryPeekNextToken();
    expect(peeked.success && peeked.token.type).toBe(Type.EOF);
    expect(await engine.hasNextToken()).toBe(true);

    expect((await engine.getNextToken()).type).toBe(Type.EOF);
    expect(await engine.hasNextToken()).toBe(false);
  });

  it("getAllTokens collects every token including EOF, then nothing", async () => {
    const generator = makeGenerator();
    const engine = generator.compile().generate(chunked("ab+cd", 1), () => ({}));

    const tokens = await engine.getAllTokens();
    expect(tokens.map((token) => token.type)).toEqual([Type.WORD, Type.PLUS, Type.WORD, Type.EOF]);

    // mirrors BaseEngine.getAllTokens: a second call finds nothing left
    expect(await engine.getAllTokens()).toEqual([]);
  });
});
