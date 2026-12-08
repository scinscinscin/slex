import { ColumnAndRow } from "./ColumnAndRow";
import {
  RegexEngineParsingResult,
  RegexIntrinsicNode,
  RegexLexer,
  RegexNode,
  RegexParser,
  StringTransformer,
} from "./internal";
import { Token } from "./Token";
import { initializeCharacter } from "./utils/Character";
import { DFA, DFAState, buildDFA, dfaTransition } from "./dfa";
import { PositionTracker } from "./PositionTracker";
import { resolveVariables } from "./resolve";

export interface SlexOptions<TokenType> {
  EOF_TYPE: TokenType;
  /**
   * Decides which of two token types wins when two rules match the same lexeme.
   * When omitted, the rule that was added first wins.
   */
  isHigherPrecedence?: (options: { current: TokenType; next: TokenType }) => boolean;
  /** Characters skipped before a token is matched. Defaults to `[" ", "\t", "\n", "\r"]`. */
  whitespaceCharacters?: string[];
  /** Token types that are matched but not emitted. */
  ignoreTokens?: TokenType[];
}

export interface RuleSpec<TokenType> {
  /** Name of the rule; other rules can reference it with `${name}`. */
  name: string;
  /** Pattern written in the regular expression syntax. */
  expression: string;
  /** Token type to emit when this rule matches. Omit for definitions that are only referenced. */
  emit?: TokenType;
  /** Applied to the matched lexeme before the token is emitted. */
  transformer?: StringTransformer;
}

export class Slex<TokenType, Metadata> {
  public environment: Map<string, RegexNode<TokenType>> = new Map();
  public Character: ReturnType<typeof initializeCharacter>;

  constructor(public readonly options: SlexOptions<TokenType>) {
    this.Character = initializeCharacter({ whitespace: options.whitespaceCharacters });
    this.environment = new Map();

    this.environment.set(
      "__decimal_digit",
      new RegexIntrinsicNode<TokenType>("__decimal_digit", this.Character.isDigit)
    );

    this.environment.set("__letter", new RegexIntrinsicNode<TokenType>("__letter", this.Character.isAlphabetic));

    this.environment.set(
      "__uppercase_letter",
      new RegexIntrinsicNode<TokenType>("__uppercase_letter", this.Character.isAlphabeticUppercase)
    );

    this.environment.set(
      "__lowercase_letter",
      new RegexIntrinsicNode<TokenType>("__lowercase_letter", this.Character.isAlphabeticLowercase)
    );

    this.environment.set("__symbols", new RegexIntrinsicNode<TokenType>("__symbolic", this.Character.isSymbolic));

    this.environment.set(
      "__control_character",
      new RegexIntrinsicNode<TokenType>("__control_character", this.Character.isControl)
    );

    this.environment.set(
      "__word",
      new RegexIntrinsicNode<TokenType>(
        "__word",
        (ch) => this.Character.isAlphabetic(ch) || this.Character.isDigit(ch) || ch === "_"
      )
    );

    this.environment.set(
      "__whitespace",
      new RegexIntrinsicNode<TokenType>("__whitespace", this.Character.isWhitespace)
    );

    if (options.ignoreTokens != undefined && options.ignoreTokens.includes(options.EOF_TYPE))
      throw new Error(`TokenType EOF_TYPE cannot be included in ignoreTokens.`);
  }

  /**
   * Parses a regular expression and registers it under `name`.
   * Throws when the expression is invalid, negates a multi-character pattern,
   * or emits tokens while being able to match the empty string.
   */
  public addRule(name: string, expression: string, emit?: TokenType, transformer?: StringTransformer) {
    // need to lex the expression
    const lexer = new RegexLexer(expression);
    const tokens = lexer.lex();

    const parser = new RegexParser<TokenType>(tokens);
    const root = parser.parse();

    root.validate(this.environment, false);
    if (emit !== undefined && root.isNullable(this.environment)) {
      throw new Error("Rule '" + name + "' can match the empty string, which would make the lexer unable to advance");
    }

    if (emit !== undefined) root.setTokenType(emit);
    if (transformer !== undefined) root.setTransformer(transformer);

    this.environment.set(name, root);
  }

  /** Registers several rules using the same options as {@link addRule}. */
  public addRules(rules: RuleSpec<TokenType>[]) {
    for (const rule of rules) this.addRule(rule.name, rule.expression, rule.emit, rule.transformer);
  }

  /**
   * Registers every keyword as its own rule, escaping any special characters.
   * Pass `{ caseInsensitive: true }` to match keywords regardless of case.
   */
  public addKeywords(keywords: string[], emit: TokenType, options: { caseInsensitive?: boolean } = {}) {
    for (const keyword of keywords) {
      const escaped = [...keyword].map((ch) => (/[\p{L}\p{N}]/u.test(ch) ? ch : "$" + ch)).join("");
      const expression = options.caseInsensitive ? "(" + escaped + ")^" : escaped;

      this.addRule(keyword, expression, emit);
    }
  }

  /** Registers a custom character class that patterns can reference as `${name}`. */
  public addCharacterClass(name: string, predicate: (ch: string) => boolean) {
    this.environment.set(name, new RegexIntrinsicNode<TokenType>(name, predicate));
  }

  /** Creates the tree engine for `input`. Rules added after this call are not part of the engine. */
  public generate(input: string, metadataGenerator: () => Metadata): RegexEngine<TokenType, Metadata> {
    this.validateRules();
    // snapshot the environment so rules added later cannot affect this engine
    return new RegexEngine<TokenType, Metadata>(this.options, new Map(this.environment), metadataGenerator, input);
  }

  private validateRules() {
    for (const [name, node] of this.environment) {
      if (node.getTokenType() === null) continue;

      node.validate(this.environment, true);
      if (node.isNullable(this.environment)) {
        throw new Error("Rule '" + name + "' can match the empty string, which would make the lexer unable to advance");
      }
    }
  }

  /**
   * Compiles the rules into a deterministic finite automaton for faster scanning.
   * Compilation has an upfront cost, so reuse the returned lexer for many inputs.
   */
  public compile(): CompiledLexer<TokenType, Metadata> {
    const ruleOrder: string[] = [];
    for (const [name, node] of this.environment) if (node.getTokenType() !== null) ruleOrder.push(name);
    const resolved = resolveVariables(this.environment);

    for (const name of ruleOrder) {
      const node = resolved.get(name)!;

      node.validate(resolved, true);
      if (node.isNullable(resolved)) {
        throw new Error("Rule '" + name + "' can match the empty string, which would make the lexer unable to advance");
      }
    }

    const rulesForDFA = new Map<string, RegexNode<TokenType>>();
    for (const name of ruleOrder) rulesForDFA.set(name, resolved.get(name)!);

    const dfa = buildDFA(rulesForDFA, ruleOrder);

    const ruleMetadata = new Map<string, { tokenType: TokenType; transformer: StringTransformer | null }>();
    for (const name of ruleOrder) {
      const node = resolved.get(name)!;
      ruleMetadata.set(name, { tokenType: node.getTokenType()!, transformer: node.getTransformer() });
    }

    return new CompiledLexer<TokenType, Metadata>(this.options, dfa, ruleMetadata, ruleOrder);
  }
}

export interface CommonEngine<TokenType, Metadata> {
  hasNextToken(): boolean;
  getNextToken(): Token<TokenType, Metadata>;
  tryGetNextToken(): TokenResult<TokenType, Metadata>;
  tryPeekNextToken(): TokenResult<TokenType, Metadata>;
  peekNextToken(): Token<TokenType, Metadata>;
  getAllTokens(): Token<TokenType, Metadata>[];
  reset(): void;
  [Symbol.iterator](): Iterator<Token<TokenType, Metadata>>;
}

export type TokenResult<TokenType, Metadata> =
  | { success: true; token: Token<TokenType, Metadata> }
  | { success: false; reason: string; line: number; column: number };

/** Scans an input by matching every rule at each position. Prefer the compiled engine for large inputs. */
export class RegexEngine<TokenType, Metadata> {
  currentCharacterIndex: number = 0;
  startCharacterIndex: number = 0;
  Character: ReturnType<typeof initializeCharacter>;
  private readonly positions: PositionTracker;

  public constructor(
    public readonly options: SlexOptions<TokenType>,
    public readonly environment: Map<string, RegexNode<TokenType>>,
    public readonly metadataGenerator: () => Metadata,
    public readonly input: string
  ) {
    this.Character = initializeCharacter({ whitespace: this.options.whitespaceCharacters });
    this.positions = new PositionTracker(input);
  }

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

    let ret = new RegexEngineParsingResult(false, "", null);
    let retNode: RegexNode<TokenType> | null = null;

    for (const [ruleName, attemptNode] of this.environment.entries()) {
      if (attemptNode.getTokenType() === null) continue;

      const matches: string[] = attemptNode.getMatches(
        this.input.substring(this.currentCharacterIndex),
        this.environment,
        { caseInsensitive: false, negated: false }
      );

      if (matches.length > 0) {
        let longest = "";

        for (const match of matches) if (match.length > longest.length) longest = match;
        if (
          !ret.success ||
          ret.lexeme.length < longest.length ||
          (ret.lexeme.length === longest.length &&
            retNode != null &&
            this.options.isHigherPrecedence?.({ current: retNode.getTokenType()!, next: attemptNode.getTokenType()! }))
        ) {
          ret = new RegexEngineParsingResult(true, longest, ruleName);
          retNode = attemptNode;
        }
      }
    }

    if (retNode != null && retNode.getTokenType() != null) {
      this.currentCharacterIndex += ret.lexeme.length;

      const transformer = retNode.getTransformer();
      const lexeme = transformer != null ? transformer(ret.lexeme) : ret.lexeme;

      const returnedToken = new Token<TokenType, Metadata>(
        retNode.getTokenType()!,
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

  private hasReturnedEOFToken = false;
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

/** A compiled set of rules. Reuse it to scan many inputs with {@link DFAEngine}. */
export class CompiledLexer<TokenType, Metadata> {
  public constructor(
    private readonly options: SlexOptions<TokenType>,
    private readonly dfa: DFA,
    private readonly ruleMetadata: Map<string, { tokenType: TokenType; transformer: StringTransformer | null }>,
    private readonly ruleOrder: string[]
  ) {}

  public generate(input: string, metadataGenerator: () => Metadata): DFAEngine<TokenType, Metadata> {
    return new DFAEngine<TokenType, Metadata>(
      this.options,
      this.dfa,
      this.ruleMetadata,
      this.ruleOrder,
      metadataGenerator,
      input
    );
  }
}

/** Scans an input using a compiled DFA. Created by `CompiledLexer.generate`. */
export class DFAEngine<TokenType, Metadata> {
  currentCharacterIndex: number = 0;
  startCharacterIndex: number = 0;
  Character: ReturnType<typeof initializeCharacter>;
  private readonly positions: PositionTracker;

  public constructor(
    public readonly options: SlexOptions<TokenType>,
    private readonly dfa: DFA,
    private readonly ruleMetadata: Map<string, { tokenType: TokenType; transformer: StringTransformer | null }>,
    private readonly ruleOrder: string[],
    public readonly metadataGenerator: () => Metadata,
    public readonly input: string
  ) {
    this.Character = initializeCharacter({ whitespace: this.options.whitespaceCharacters });
    this.positions = new PositionTracker(input);
  }

  private peek(): string {
    return this.currentCharacterIndex >= this.input.length ? "\0" : this.input.charAt(this.currentCharacterIndex);
  }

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

    let bestMatchLength = 0;
    let bestMatchRule: string | null = null;
    let currentState = this.dfa.start;

    for (let i = this.currentCharacterIndex; i < this.input.length; i++) {
      const ch = this.input.charAt(i);
      const nextState = dfaTransition(this.dfa, currentState, ch);
      if (nextState === null) break;

      currentState = nextState;
      const state = this.dfa.states[currentState];

      if (state.acceptRules.size > 0) {
        const matchLength = i - this.currentCharacterIndex + 1;
        if (matchLength > bestMatchLength) {
          bestMatchLength = matchLength;
          bestMatchRule = this.selectBestRule(state);
        }
      }
    }

    if (bestMatchRule !== null && bestMatchLength > 0) {
      this.currentCharacterIndex += bestMatchLength;

      const meta = this.ruleMetadata.get(bestMatchRule)!;
      const rawLexeme = this.input.substring(this.startCharacterIndex, this.startCharacterIndex + bestMatchLength);
      const lexeme = meta.transformer !== null ? meta.transformer(rawLexeme) : rawLexeme;

      const returnedToken = new Token<TokenType, Metadata>(
        meta.tokenType,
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

  private selectBestRule(state: DFAState): string {
    if (state.bestRule === undefined) state.bestRule = this.computeBestRule(state.acceptRules);
    return state.bestRule;
  }

  private computeBestRule(acceptRules: Map<string, number>): string {
    let bestRule: string | null = null;

    for (const rule of this.ruleOrder) {
      if (!acceptRules.has(rule)) continue;

      if (bestRule === null) {
        bestRule = rule;
        continue;
      } else {
        const current = this.ruleMetadata.get(bestRule)!.tokenType;
        const next = this.ruleMetadata.get(rule)!.tokenType;
        if (this.options.isHigherPrecedence?.({ current, next })) bestRule = rule;
      }
    }

    return bestRule!;
  }

  private hasReturnedEOFToken = false;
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

export { Token, ColumnAndRow };
