import type { CommonEngine, SlexOptions, TokenResult } from "./index";
import type { RegexNode, StringTransformer } from "./internal";
import { PositionTracker } from "./PositionTracker";
import { Token } from "./Token";
import { initializeCharacter } from "./utils/Character";

/** What an engine's matcher reports when it finds a token at the current position. */
export interface EngineMatch<TokenType> {
  /** Number of input characters the match consumes. */
  length: number;
  /** Token type to emit for the match. */
  tokenType: TokenType;
  /** Transformer to apply to the raw lexeme, if the rule defined one. */
  transformer: StringTransformer | null;
}

/**
 * Tries every emitting rule against `rest` and returns the longest match,
 * resolving ties with `isHigherPrecedence`. Shared by the synchronous tree
 * engine and the streaming tree matcher so the two cannot drift apart.
 */
export function longestRuleMatch<TokenType>(
  rest: string,
  environment: Map<string, RegexNode<TokenType>>,
  isHigherPrecedence?: (options: { current: TokenType; next: TokenType }) => boolean
): EngineMatch<TokenType> | null {
  let bestLength = 0;
  let bestNode: RegexNode<TokenType> | null = null;

  for (const attemptNode of environment.values()) {
    if (attemptNode.getTokenType() === null) continue;

    const matches: string[] = attemptNode.getMatches(rest, environment, { caseInsensitive: false, negated: false });
    if (matches.length === 0) continue;

    let longest = "";
    for (const match of matches) if (match.length > longest.length) longest = match;

    if (
      bestNode === null ||
      longest.length > bestLength ||
      (longest.length === bestLength &&
        isHigherPrecedence?.({ current: bestNode.getTokenType()!, next: attemptNode.getTokenType()! }))
    ) {
      bestLength = longest.length;
      bestNode = attemptNode;
    }
  }

  if (bestNode === null) return null;

  return {
    length: bestLength,
    tokenType: bestNode.getTokenType()!,
    transformer: bestNode.getTransformer(),
  };
}

/**
 * Scanning machinery shared by the tree engine and the compiled DFA engine:
 * whitespace skipping, ignore-token handling, EOF emission, peeking, and
 * error reporting. Subclasses only implement {@link BaseEngine.matchAtPosition}
 * for the actual pattern matching.
 */
export abstract class BaseEngine<TokenType, Metadata> implements CommonEngine<TokenType, Metadata> {
  currentCharacterIndex: number = 0;
  startCharacterIndex: number = 0;
  Character: ReturnType<typeof initializeCharacter>;
  private readonly positions: PositionTracker;
  private hasReturnedEOFToken = false;

  public constructor(
    public readonly options: SlexOptions<TokenType>,
    public readonly metadataGenerator: () => Metadata,
    public readonly input: string
  ) {
    this.Character = initializeCharacter({ whitespace: this.options.whitespaceCharacters });
    this.positions = new PositionTracker(input);
  }

  /** Matches a token at the current position; returns null when no rule matches. */
  protected abstract matchAtPosition(): EngineMatch<TokenType> | null;

  private peek(): string {
    return this.currentCharacterIndex >= this.input.length ? "\0" : this.input.charAt(this.currentCharacterIndex);
  }

  // skips over every piece of whitespace
  private ignoreWhitespace() {
    while (this.currentCharacterIndex < this.input.length && this.Character.isWhitespace(this.peek())) {
      this.currentCharacterIndex++;
    }
  }

  public peekNextToken() {
    const result = this.tryPeekNextToken();
    if (result.success === false) throw new Error(result.reason);
    return result.token;
  }

  public tryPeekNextToken() {
    const save = this.currentCharacterIndex;
    const save2 = this.hasReturnedEOFToken;

    const response = this.tryGetNextToken();

    this.currentCharacterIndex = save;
    this.hasReturnedEOFToken = save2;

    return response;
  }

  public getNextToken(): Token<TokenType, Metadata> {
    const result = this.tryGetNextToken();
    if (result.success === false) throw new Error(result.reason);
    return result.token;
  }

  public tryGetNextToken(): TokenResult<TokenType, Metadata> {
    let ret: TokenResult<TokenType, Metadata> | null = null;

    do this.ignoreWhitespace();
    while ((ret = this.tryGetNextNonSkippedToken()) === null);

    return ret;
  }

  private tryGetNextNonSkippedToken() {
    let ret: TokenResult<TokenType, Metadata> | null = null;

    while ((ret = this._tryGetNextToken())) {
      if (ret.success === false) return ret;
      else if (this.options.ignoreTokens === undefined) return ret;
      else if (this.options.ignoreTokens.includes(ret.token.type)) return null;
      else break;
    }

    return ret;
  }

  private _tryGetNextToken(): TokenResult<TokenType, Metadata> {
    this.startCharacterIndex = this.currentCharacterIndex;

    if (this.currentCharacterIndex >= this.input.length) {
      const metadata = this.metadataGenerator();
      const position = this.positions.calculate(this.startCharacterIndex);

      this.hasReturnedEOFToken = true;
      return { success: true, token: new Token(this.options.EOF_TYPE, "", position, metadata) };
    }

    const match = this.matchAtPosition();

    if (match !== null) {
      this.currentCharacterIndex += match.length;

      const rawLexeme = this.input.substring(this.startCharacterIndex, this.startCharacterIndex + match.length);
      const lexeme = match.transformer !== null ? match.transformer(rawLexeme) : rawLexeme;

      const returnedToken = new Token<TokenType, Metadata>(
        match.tokenType,
        lexeme,
        this.positions.calculate(this.startCharacterIndex),
        this.metadataGenerator()
      );

      return { success: true, token: returnedToken };
    }

    const nextChar = this.input.charAt(this.startCharacterIndex);
    const position = this.positions.calculate(this.startCharacterIndex);

    this.currentCharacterIndex++;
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

  public hasNextToken(): boolean {
    return this.hasReturnedEOFToken == false;
  }

  public getAllTokens(): Token<TokenType, Metadata>[] {
    const tokens: Token<TokenType, Metadata>[] = [];
    while (this.hasNextToken()) tokens.push(this.getNextToken());
    return tokens;
  }

  public reset(): void {
    this.currentCharacterIndex = 0;
    this.startCharacterIndex = 0;
    this.hasReturnedEOFToken = false;
  }

  public *[Symbol.iterator](): Iterator<Token<TokenType, Metadata>> {
    while (this.hasNextToken()) yield this.getNextToken();
  }
}
