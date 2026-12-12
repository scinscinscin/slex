import { ColumnAndRow } from "./ColumnAndRow";
import { RegexIntrinsicNode, RegexLexer, RegexNode, RegexParser, StringTransformer } from "./internal";
import { Token } from "./Token";
import { initializeCharacter } from "./utils/Character";
import { DFA, DFAState, bestRuleFor, buildDFA, dfaTransition } from "./dfa";
import { resolveVariables } from "./resolve";
import { BaseEngine, EngineMatch, longestRuleMatch } from "./engine";
import { StreamEngine } from "./stream";
import type { StreamMatcher, StreamSource } from "./stream";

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

  /**
   * Creates the tree engine for `input`. Rules added after this call are not
   * part of the engine. Passing an async iterable of string chunks (such as an
   * `fs.ReadStream` read in `"utf8"` mode) creates a {@link StreamEngine}
   * instead; see its documentation for the buffering trade-offs.
   */
  public generate(input: string, metadataGenerator: () => Metadata): RegexEngine<TokenType, Metadata>;
  public generate(input: StreamSource, metadataGenerator: () => Metadata): StreamEngine<TokenType, Metadata>;
  public generate(
    input: string | StreamSource,
    metadataGenerator: () => Metadata
  ): RegexEngine<TokenType, Metadata> | StreamEngine<TokenType, Metadata> {
    this.validateRules();

    // snapshot the environment so rules added later cannot affect this engine
    const environment = new Map(this.environment);

    if (typeof input === "string")
      return new RegexEngine<TokenType, Metadata>(this.options, environment, metadataGenerator, input);
    return new StreamEngine<TokenType, Metadata>(this.options, metadataGenerator, input, { kind: "tree", environment });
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

/**
 * Asynchronous counterpart of {@link CommonEngine} for engines that pull from
 * an async source. Mirrors the synchronous contract with async iterators
 * instead of sync ones, and without `reset()`: an async source cannot be
 * rewound, and committed input is discarded to keep memory bounded. Only
 * {@link StreamEngine} implements this interface — the synchronous engines
 * satisfy {@link CommonEngine}, and their plain (non-`Promise`) methods are
 * not assignable to the signatures here.
 */
export interface AsyncCommonEngine<TokenType, Metadata> {
  hasNextToken(): Promise<boolean>;
  getNextToken(): Promise<Token<TokenType, Metadata>>;
  tryGetNextToken(): Promise<TokenResult<TokenType, Metadata>>;
  tryPeekNextToken(): Promise<TokenResult<TokenType, Metadata>>;
  peekNextToken(): Promise<Token<TokenType, Metadata>>;
  getAllTokens(): Promise<Token<TokenType, Metadata>[]>;
  [Symbol.asyncIterator](): AsyncIterator<Token<TokenType, Metadata>>;
}

export type TokenResult<TokenType, Metadata> =
  | { success: true; token: Token<TokenType, Metadata> }
  | { success: false; reason: string; line: number; column: number };

/** Scans an input by matching every rule at each position. Prefer the compiled engine for large inputs. */
export class RegexEngine<TokenType, Metadata> extends BaseEngine<TokenType, Metadata> {
  public constructor(
    options: SlexOptions<TokenType>,
    public readonly environment: Map<string, RegexNode<TokenType>>,
    metadataGenerator: () => Metadata,
    input: string
  ) {
    super(options, metadataGenerator, input);
  }

  /** Tries every emitting rule at the current position and keeps the longest match. */
  protected matchAtPosition(): EngineMatch<TokenType> | null {
    return longestRuleMatch(
      this.input.substring(this.currentCharacterIndex),
      this.environment,
      this.options.isHigherPrecedence
    );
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

  /**
   * Scans `input` with the compiled DFA. Passing an async iterable of string
   * chunks (such as an `fs.ReadStream` read in `"utf8"` mode) creates a
   * {@link StreamEngine} that streams with bounded memory.
   */
  public generate(input: string, metadataGenerator: () => Metadata): DFAEngine<TokenType, Metadata>;
  public generate(input: StreamSource, metadataGenerator: () => Metadata): StreamEngine<TokenType, Metadata>;
  public generate(
    input: string | StreamSource,
    metadataGenerator: () => Metadata
  ): DFAEngine<TokenType, Metadata> | StreamEngine<TokenType, Metadata> {
    if (typeof input === "string") {
      return new DFAEngine<TokenType, Metadata>(
        this.options,
        this.dfa,
        this.ruleMetadata,
        this.ruleOrder,
        metadataGenerator,
        input
      );
    }

    return new StreamEngine<TokenType, Metadata>(this.options, metadataGenerator, input, {
      kind: "dfa",
      dfa: this.dfa,
      ruleMetadata: this.ruleMetadata,
      ruleOrder: this.ruleOrder,
    });
  }
}

/** Scans an input using a compiled DFA. Created by `CompiledLexer.generate`. */
export class DFAEngine<TokenType, Metadata> extends BaseEngine<TokenType, Metadata> {
  public constructor(
    options: SlexOptions<TokenType>,
    private readonly dfa: DFA,
    private readonly ruleMetadata: Map<string, { tokenType: TokenType; transformer: StringTransformer | null }>,
    private readonly ruleOrder: string[],
    metadataGenerator: () => Metadata,
    input: string
  ) {
    super(options, metadataGenerator, input);
  }

  /** Walks the DFA from the current position and keeps the longest accepting match. */
  protected matchAtPosition(): EngineMatch<TokenType> | null {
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

    if (bestMatchRule === null || bestMatchLength === 0) return null;

    const meta = this.ruleMetadata.get(bestMatchRule)!;
    return { length: bestMatchLength, tokenType: meta.tokenType, transformer: meta.transformer };
  }

  private selectBestRule(state: DFAState): string {
    return bestRuleFor(state, this.ruleOrder, this.ruleMetadata, this.options.isHigherPrecedence);
  }
}

export { Token, ColumnAndRow };
export { StreamEngine };
export type { StreamMatcher, StreamSource };
