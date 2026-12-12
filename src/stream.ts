import type { AsyncCommonEngine, SlexOptions, TokenResult } from "./index";
import { DFA, dfaTransition, bestRuleFor } from "./dfa";
import { EngineMatch, longestRuleMatch } from "./engine";
import type { RegexNode, StringTransformer } from "./internal";
import { ColumnAndRow } from "./ColumnAndRow";
import { Token } from "./Token";
import { initializeCharacter } from "./utils/Character";

/**
 * Async source of string chunks. `fs.createReadStream(path, { encoding: "utf8" })`
 * satisfies this type. Streams must be read in string mode: Node's StringDecoder
 * reassembles multi-byte characters that are split across chunk boundaries, which
 * a byte-wise decode in this library could not do.
 */
export type StreamSource = AsyncIterable<string>;

/** Which matching strategy a {@link StreamEngine} uses. */
export type StreamMatcher<TokenType> =
  | { kind: "tree"; environment: Map<string, RegexNode<TokenType>> }
  | {
      kind: "dfa";
      dfa: DFA;
      ruleMetadata: Map<string, { tokenType: TokenType; transformer: StringTransformer | null }>;
      ruleOrder: string[];
    };

/** Internal scan outcome: a token result plus whether it is the EOF token. */
type ScanResult<TokenType, Metadata> =
  | { success: true; token: Token<TokenType, Metadata>; isEof: boolean }
  | { success: false; reason: string; line: number; column: number };

/**
 * Asynchronous token scanner for stream input. Created by
 * `Slex.generate(stream)` (tree matching) or `CompiledLexer.generate(stream)`
 * (DFA matching). Chunks are pulled lazily from the source, and a token is
 * emitted as soon as no rule can match longer.
 *
 * The engine is forward-only in the source: chunks are consumed once and the
 * source cannot be rewound, so there is no `reset()`. Peeking is supported —
 * a peeked scan may pull additional chunks into the buffer, but the cursor is
 * restored afterwards. The async iterator yields the EOF token once and then
 * completes; {@link StreamEngine.tryGetNextToken} keeps returning the EOF
 * token once the stream has ended, mirroring the synchronous engines.
 *
 * This class implements {@link AsyncCommonEngine}, the asynchronous
 * counterpart of `CommonEngine`, rather than `CommonEngine` itself: that
 * contract is synchronous, while producing or peeking a token here requires
 * awaiting more input from the source.
 */
export class StreamEngine<TokenType, Metadata> implements AsyncCommonEngine<TokenType, Metadata> {
  public readonly Character: ReturnType<typeof initializeCharacter>;

  private sourceIterator: AsyncIterator<string> | undefined;
  /** Buffered, not yet discarded text. `buffer[0]` sits at global index `bufferBase`. */
  private buffer = "";
  private bufferBase = 0;
  /** Global index of the next unconsumed character. */
  private cursor = 0;
  /** True once the source iterator is exhausted. */
  private done = false;
  /** True once {@link StreamEngine.return} closed the engine. */
  private closed = false;
  /** True once the async iterator has yielded the EOF token. */
  private eofYielded = false;
  /** True once a non-peeked scan has produced the EOF token. */
  private hasReturnedEOFToken = false;
  /** While peeking, the buffer must not discard committed text below this global index. */
  private peekFloor: number | null = null;
  /** 0-based row of the cursor and the global index its line started at. */
  private line = 0;
  private lineStart = 0;

  public constructor(
    public readonly options: SlexOptions<TokenType>,
    public readonly metadataGenerator: () => Metadata,
    private readonly source: StreamSource,
    private readonly matcher: StreamMatcher<TokenType>
  ) {
    this.Character = initializeCharacter({ whitespace: this.options.whitespaceCharacters });
  }

  /**
   * Scans the next token without throwing on lexer errors. Once the stream has
   * ended, every call returns the EOF token, mirroring the synchronous engines.
   */
  public async tryGetNextToken(): Promise<TokenResult<TokenType, Metadata>> {
    return this.scanNext();
  }

  /** Alias of {@link StreamEngine.tryGetNextToken}. */
  public async tryNext(): Promise<TokenResult<TokenType, Metadata>> {
    return this.tryGetNextToken();
  }

  /** Scans the next token, throwing on lexer errors like the synchronous engines. */
  public async getNextToken(): Promise<Token<TokenType, Metadata>> {
    const result = await this.tryGetNextToken();
    if (result.success === false) throw new Error(result.reason);
    return result.token;
  }

  /**
   * Scans the next token without consuming it. The scan may pull additional
   * chunks from the source and they stay buffered, but the cursor, line
   * tracker, and EOF flag are restored afterwards, so the next
   * {@link StreamEngine.tryGetNextToken} returns the same token.
   */
  public async tryPeekNextToken(): Promise<TokenResult<TokenType, Metadata>> {
    const saveCursor = this.cursor;
    const saveLine = this.line;
    const saveLineStart = this.lineStart;
    const saveEOF = this.hasReturnedEOFToken;

    // keep prefix trimming during the peek from moving bufferBase past the restored cursor
    this.peekFloor = saveCursor;
    try {
      return await this.scanNext();
    } finally {
      this.cursor = saveCursor;
      this.line = saveLine;
      this.lineStart = saveLineStart;
      this.hasReturnedEOFToken = saveEOF;
      this.peekFloor = null;
    }
  }

  /** Peeks at the next token, throwing on lexer errors like the synchronous engines. */
  public async peekNextToken(): Promise<Token<TokenType, Metadata>> {
    const result = await this.tryPeekNextToken();
    if (result.success === false) throw new Error(result.reason);
    return result.token;
  }

  /** False once an EOF token has been produced, mirroring the synchronous engines. */
  public async hasNextToken(): Promise<boolean> {
    return this.hasReturnedEOFToken === false;
  }

  /** Collects every token including the EOF token, mirroring the synchronous engines. */
  public async getAllTokens(): Promise<Token<TokenType, Metadata>[]> {
    const tokens: Token<TokenType, Metadata>[] = [];
    while (await this.hasNextToken()) {
      const result = await this.tryGetNextToken();
      if (result.success === false) throw new Error(result.reason);
      tokens.push(result.token);
    }
    return tokens;
  }

  /**
   * Async-iterator step: yields every token including the EOF token, which is
   * yielded once before the iterator completes. Throws on lexer errors, like
   * `getNextToken`.
   */
  public async next(): Promise<IteratorResult<Token<TokenType, Metadata>, undefined>> {
    if (this.eofYielded) return { done: true, value: undefined };

    const result = await this.scanNext();
    if (result.success === false) throw new Error(result.reason);
    if (result.isEof) this.eofYielded = true;

    return { value: result.token, done: false };
  }

  public [Symbol.asyncIterator](): AsyncIterator<Token<TokenType, Metadata>> {
    return this;
  }

  /** Closes the engine so an early `for await` break does not leak the stream. */
  public async return(): Promise<IteratorResult<Token<TokenType, Metadata>, undefined>> {
    this.closed = true;
    const iterator = this.sourceIterator;
    if (iterator !== undefined && typeof iterator.return === "function") await iterator.return();
    return { done: true, value: undefined };
  }

  /** Closes the source when the `for await` body throws. */
  public async throw(reason?: unknown): Promise<IteratorResult<Token<TokenType, Metadata>, undefined>> {
    const iterator = this.sourceIterator;
    if (iterator !== undefined && typeof iterator.throw === "function") await iterator.throw(reason);
    throw reason;
  }

  private async scanNext(): Promise<ScanResult<TokenType, Metadata>> {
    let ret: ScanResult<TokenType, Metadata> | null = null;

    do await this.skipWhitespace();
    while ((ret = await this.tryNextNonSkippedToken()) === null);

    return ret;
  }

  private async tryNextNonSkippedToken(): Promise<ScanResult<TokenType, Metadata> | null> {
    let ret: ScanResult<TokenType, Metadata> | null = null;

    while ((ret = await this.scanNextToken())) {
      if (ret.success === false) return ret;
      else if (this.options.ignoreTokens === undefined) return ret;
      else if (this.options.ignoreTokens.includes(ret.token.type)) return null;
      else break;
    }

    return ret;
  }

  private async scanNextToken(): Promise<ScanResult<TokenType, Metadata>> {
    if (this.closed) return this.makeEofResult();

    // make sure at least one character is buffered, or the stream is at its end
    while (this.cursor >= this.bufferBase + this.buffer.length) {
      if (this.done) return this.makeEofResult();
      await this.fetchMore();
    }

    const start = this.cursor;
    const match = await this.matchAtCursor();

    if (match !== null) {
      const offset = start - this.bufferBase;
      const rawLexeme = this.buffer.substring(offset, offset + match.length);
      const lexeme = match.transformer !== null ? match.transformer(rawLexeme) : rawLexeme;
      const position = new ColumnAndRow(this.line, start - this.lineStart);

      this.advanceCursor(match.length);

      return {
        success: true,
        token: new Token(match.tokenType, lexeme, position, this.metadataGenerator()),
        isEof: false,
      };
    }

    const nextChar = this.buffer.charAt(start - this.bufferBase);
    const position = new ColumnAndRow(this.line, start - this.lineStart);

    this.advanceCursor(1);
    return {
      success: false,
      line: position.getActualRow(),
      column: position.getActualColumn(),
      reason:
        "Unexpected character '" +
        nextChar +
        "' at Line: " +
        position.getActualRow() +
        ", Column: " +
        position.getActualColumn(),
    };
  }

  private makeEofResult(): ScanResult<TokenType, Metadata> {
    this.hasReturnedEOFToken = true;
    const metadata = this.metadataGenerator();
    const position = new ColumnAndRow(this.line, this.cursor - this.lineStart);
    return { success: true, token: new Token(this.options.EOF_TYPE, "", position, metadata), isEof: true };
  }

  // skips over every piece of whitespace, fetching chunks as needed
  private async skipWhitespace(): Promise<void> {
    for (;;) {
      while (
        this.cursor < this.bufferBase + this.buffer.length &&
        this.Character.isWhitespace(this.buffer.charAt(this.cursor - this.bufferBase))
      ) {
        this.advanceCursor(1);
      }

      if (this.cursor < this.bufferBase + this.buffer.length) return;
      if (this.done) return;
      if (!(await this.fetchMore())) return;
    }
  }

  /** Commits consumption of `count` buffered characters, keeping the line tracker in sync. */
  private advanceCursor(count: number): void {
    for (let offset = 0; offset < count; offset++) {
      if (this.buffer.charAt(this.cursor - this.bufferBase + offset) === "\n") {
        this.line++;
        this.lineStart = this.cursor + offset + 1;
      }
    }
    this.cursor += count;
  }

  /** Appends the next chunk, discarding committed prefixes. False once the source is exhausted. */
  private async fetchMore(): Promise<boolean> {
    if (this.sourceIterator === undefined) this.sourceIterator = this.source[Symbol.asyncIterator]();

    const next = await this.sourceIterator.next();
    if (next.done === true) {
      this.done = true;
      return false;
    }

    const value = next.value;
    if (typeof value !== "string") {
      throw new Error(
        'Stream chunks must be strings. Create the stream with an encoding, e.g. fs.createReadStream(path, { encoding: "utf8" }).'
      );
    }

    // while peeking, never discard below the cursor the state will be restored to
    const discardTo = this.peekFloor ?? this.cursor;
    if (discardTo > this.bufferBase) {
      this.buffer = this.buffer.substring(discardTo - this.bufferBase);
      this.bufferBase = discardTo;
    }
    this.buffer += value;
    return true;
  }

  private async matchAtCursor(): Promise<EngineMatch<TokenType> | null> {
    const matcher = this.matcher;
    if (matcher.kind === "tree") return this.matchAtCursorTree(matcher);
    return this.matchAtCursorDfa(matcher);
  }

  /**
   * The tree matcher has no automaton state, so whether a rule could still
   * grow past the buffered prefix cannot be decided without building one:
   * with rules `a` and `abc`, the buffer `"ab"` yields the match `"a"` even
   * though `"abc"` is coming. Sound incremental matching would need the DFA,
   * so tree mode buffers the whole stream and matches once, exactly like the
   * synchronous engine. Use `compile()` for bounded-memory streaming.
   */
  private async matchAtCursorTree(
    matcher: Extract<StreamMatcher<TokenType>, { kind: "tree" }>
  ): Promise<EngineMatch<TokenType> | null> {
    while (!this.done) await this.fetchMore();

    const rest = this.buffer.substring(this.cursor - this.bufferBase);
    return longestRuleMatch(rest, matcher.environment, this.options.isHigherPrecedence);
  }

  /**
   * Walks the DFA incrementally. The walk is final on a dead transition (no
   * rule can consume the next character, so no match can grow longer) or at
   * the end of the stream; otherwise more characters are fetched and the walk
   * continues from the state it reached. Characters are only exploratory: the
   * cursor stays at the token start and is committed by the caller once the
   * final match length is known.
   */
  private async matchAtCursorDfa(
    matcher: Extract<StreamMatcher<TokenType>, { kind: "dfa" }>
  ): Promise<EngineMatch<TokenType> | null> {
    const start = this.cursor;
    let currentState = matcher.dfa.start;
    let bestMatchLength = 0;
    let bestMatchRule: string | null = null;
    let walked = 0;

    const finalize = (): EngineMatch<TokenType> | null => {
      if (bestMatchRule === null || bestMatchLength === 0) return null;
      const meta = matcher.ruleMetadata.get(bestMatchRule)!;
      return { length: bestMatchLength, tokenType: meta.tokenType, transformer: meta.transformer };
    };

    for (;;) {
      while (start + walked < this.bufferBase + this.buffer.length) {
        const ch = this.buffer.charAt(start + walked - this.bufferBase);
        const nextState = dfaTransition(matcher.dfa, currentState, ch);
        if (nextState === null) return finalize();

        currentState = nextState;
        const state = matcher.dfa.states[currentState];

        if (state.acceptRules.size > 0) {
          const matchLength = walked + 1;
          if (matchLength > bestMatchLength) {
            bestMatchLength = matchLength;
            bestMatchRule = bestRuleFor(
              state,
              matcher.ruleOrder,
              matcher.ruleMetadata,
              this.options.isHigherPrecedence
            );
          }
        }

        walked++;
      }

      if (this.done) return finalize();
      await this.fetchMore();
    }
  }
}
