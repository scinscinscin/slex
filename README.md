## Slex - Scin's Lexing Library

Slex allows developers to easily create lexers using regular expressions that can emit tokens.

## Getting started

To get started, create a new TypeScript project and install `@scinorandex/slex`.

Enumerate the types of tokens your language has, make sure to implement an `EOF` (end of file) token too: 

```ts
enum TokenType {
  PLUS, MINUS, STAR, SLASH, NUMBER, EOF
}
```

Then create your lexer generator and define the rules it uses to generate tokens:

```ts
// You can define metadata that the tokens will have, like source file paths
type Metadata = {};

const lexerGenerator = new Slex<TokenType, Metadata>({
  EOF_TYPE: TokenType.EOF,
});
```

lexerGenerator.addRule("plus", "$+", TokenType.PLUS);
lexerGenerator.addRule("minus", "$-", TokenType.MINUS);
lexerGenerator.addRule("star", "$*", TokenType.STAR);
lexerGenerator.addRule("forward_slash", "$/", TokenType.SLASH);
lexerGenerator.addRule("float_number", "(${__decimal_digit})+$.(${__decimal_digit})+");
lexerGenerator.addRule("decimal_number", "(${__decimal_digit})+");
lexerGenerator.addRule("number_literal", "${float_number}|${decimal_number}", TokenType.NUMBER);
```

Rules are added using the `addRule()` method, which has the following parameters:
 - `name` - provide a name to the regular definition, allowing other definitions to refer to this definition
 - `expression` - this is the actual regular expression used when scanning. Refer to [the following section](#regular-expression-syntax) to see how it works.
 - `token_type` (optional) - this associates a token type to the regular defintion, meaning the lexer will output tokens of this type. When not provided, the definition will not be used to begin new tokens, and can only be referred by other definitions.
 - `transformer` (optional) - transforms the lexeme detected.

Finally, you can begin lexing:

```ts
// Generate your lexer by providing the input string and the metadata generator
const lexer = lexerGenerator.generate(`2.4 + 3.5 * 1 / 456.789`, () => ({}));

while (lexer.hasNextToken()) {
  const token = lexer.getNextToken();
  console.log(
    "Token: " + TokenType[token.type] +  ". Lexeme: " + token.lexeme + 
    ". Column: " + token.column + ". Line: " + token.line
  );
}
```

**Output:**

```
Token: NUMBER. Lexeme: 2.4. Column: 0. Line: 1
Token: PLUS. Lexeme: +. Column: 4. Line: 1
Token: NUMBER. Lexeme: 3.5. Column: 6. Line: 1
Token: STAR. Lexeme: *. Column: 10. Line: 1
Token: NUMBER. Lexeme: 1. Column: 12. Line: 1
Token: SLASH. Lexeme: /. Column: 14. Line: 1
Token: NUMBER. Lexeme: 456.789. Column: 16. Line: 1
```

### Regular Expression Syntax

|     Construct      |                                                    Action                                                    |  Example   |
| :----------------: | :----------------------------------------------------------------------------------------------------------: | :--------: |
|   Concatenation    |                           Represents the concatenation of multiple rules together.                           |   $R1R2$   |
|       Either       |                              Represents possibilities between different rules.                               | $R1 \| R2$ |
|    Kleene-star     | Groups multiple rules together and dictates that they may appear zero or multiple times in the input string. |  $(R1)*$   |
|    Kleene-plus     |     Groups multiple rules together and dictate that they must appear at least once in the input string.      |  $(R1)+$   |
|      Optional      |      Groups multiple rules together and dictates that they may appear zero or one time in the input string.  |  $(R1)?$   |
|  Character class   |                      Matches any single character inside the brackets. Ranges are supported.                 | $[a-z0-9]$ |
|      Negation      |   Groups multiple rules together and negates them. This can only be applied to single-character patterns.    |  $(R1)!$   |
| Case insensitivity |                       Groups multiple rules together and makes them case insensitive.                        |  $(R1)$^   |
|      Grouping      |                     Groups multiple rules together so they are treated as a single rule.                     |   $(R1)$   |
|      Literal       |                                    Represents a single character literal.                                    |    $a$     |
|      Variable      |                                    Represents another regular definition.                                    | `${name}`  |

For literals, non-alphanumeric characters must be escaped using the $ symbol. Example: to represent the tab character as a character literal, it must be encoded in the regular expression as "$\t"

A rule that emits tokens is rejected when it can match the empty string, because it would stop the lexer from making progress. Definitions that are only referenced by other patterns are allowed to match the empty string. Negation can only be applied to patterns that consume exactly one character.


### Built in character classes

Slex contains built-in unicode character classes to match frequently used sets of literals. These are available as variables inside regular expression strings.

 - `__decimal_digit` - matches `0` - `9`
 - `__letter` - matches Unicode character classes `L`
 - `__uppercase_letter` - matches Unicode character classes `Lu`
 - `__lowercase_letter` - matches Unicode character classes `Ll`
 - `__symbols` - matches Unicode character `P` and `S`
 - `__control_character` - matches Unicode character classes `Cc`
 - `__word` - matches letters, digits, and `_`
 - `__whitespace` - matches the whitespace characters configured in `SlexOptions.whitespaceCharacters`

## Lexing from a Stream

`generate()` also accepts an async iterable of string chunks, such as an `fs.ReadStream`:

```ts
import { createReadStream } from "node:fs";

const engine = lexerGenerator.compile().generate(
  createReadStream("input.txt", { encoding: "utf8" }),
  () => ({})
);

for await (const token of engine) {
  console.log(TokenType[token.type] + ". Lexeme: " + token.lexeme + ". Line: " + token.line);
}
```

The stream must be read in string mode (`{ encoding: "utf8" }`) so Node reassembles multi-byte characters that are split across chunk boundaries; byte chunks are rejected with an explanatory error.

- The compiled engine streams with bounded memory: each token is emitted as soon as no rule can match longer, pulling only the input it needs.
- The tree engine cannot know whether a rule could still match longer against input it has not seen, so it buffers the whole stream before emitting the first token. Prefer `compile()` for large files.
- `StreamEngine` is forward-only: there is no peek or reset. The async iterator yields the EOF token once and then completes; `tryNext()` keeps returning the EOF token afterwards, mirroring the synchronous engines.

## API Reference

### `Slex<TokenType, Metadata>` class

**Constructor**

`new Slex<TokenType, Metadata>(SlexOptions)` - creates a new lexer generator instance. `SlexOptions` interface has the following properties:
 - `EOF_TYPE: TokenType;` - specifies the TokenType to be used when the end of the file has been reached.
 - `isHigherPrecedence?: (options: { current: TokenType; next: TokenType }) => boolean;` - specifies the precedence order of token types when two rules match the same lexeme. When omitted, the rule that was added first wins.
 - `whitespaceCharacters?: string[];` - specifies the list of whitespace tokens to skip in the input. Defaults to `[" ", "\n", "\r", "\t"]`
   -  Before attempting to match a token, the scanner removes all characters at the beginning of the input belogning in this array. 
 - `ignoreTokens?: TokenType[];` - specify a list of tokens to match but not emit, skipping them when encountered

**Methods:**

 - `addRule(definitionName: string, regularExpression: string, emit?: TokenType, transformer?: (lexeme: string) => string): void`
   -  `definitionName: string` - the name of the regular definition
   -  `regularExpression: string` - the regular expression that matches the token
   -  `emit?: TokenType` - the type of the token to be emitted when the regular expression has been matched. When not provided, the definition is only used when called from a variable in another definition's pattern.
   -  `transformer?: (lexeme: string) => string` - a transformer to be applied on the matched lexeme
 - `addRules(rules: RuleSpec<TokenType>[]): void`
   -  Adds multiple rules at once. Each entry has the same `name`, `expression`, `emit`, and `transformer` fields as `addRule`.
 - `addKeywords(keywords: string[], emit: TokenType, options?: { caseInsensitive?: boolean }): void`
   -  Registers each keyword as its own rule. Keywords are escaped automatically, so they can contain any character.
   -  `options.caseInsensitive` - when true, each keyword is wrapped in a case insensitive group.
 - `addCharacterClass(name: string, predicate: (ch: string) => boolean): void`
   -  Registers a custom character class that can be referenced as `${name}` in any pattern and negated like a built-in class.
-  `generate(input, metadataGenerator)` - creates a scanning engine for `input`.
   -  `input: string` - the input to be scanned, producing a `RegexEngine`
   -  `input: AsyncIterable<string>` - chunks pulled lazily (e.g. an `fs.ReadStream` read in `"utf8"` mode), producing a `StreamEngine`; see [Lexing from a Stream](#lexing-from-a-stream)
   -  `metadataGenerator: () => Metadata` - a function which generates the metadata for the emitted token
-  `compile(): CompiledLexer<TokenType, Metadata>`
   -  Compiles the regular expressions into a single detemrinistic finite automation (DFA)
   -  DFA compilation offers a 60-90% performance improvement over the regular backtracking engine at the cost of initial compilation time.
   -  The returned object has a `generate(input, metadataGenerator)` method with the same string/stream overloads, producing a `DFAEngine` or a `StreamEngine`.

---

### `RegexEngine<TokenType, Metadata>` and `DFAEngine<TokenType, Metadata>` classes

**Methods**

 - `hasNextToken(): boolean` - returns true if the lexer is not at the end of the input yet
 - `peekNextToken(): Token<TokenType, Metadata>` - returns the next token in the input, **without consuming it**
   - this method throws an Error if the scanner failed to match any tokens
 - `tryPeekNextToken(): TokenResult<TokenType, Metadata>` - returns the next token in the input, **without consuming it**
 - `getNextToken(): Token<TokenType, Metadata>` - returns the next token in the input, consuming it in the process
   - this method throws an Error if the scanner failed to match any tokens
 - `tryGetNextToken(): TokenResult<TokenType, Metadata>` - returns the next token in the input, consuming it in the process
 - `getAllTokens(): Token<TokenType, Metadata>[]` - collects every remaining token, including the EOF token
 - `reset(): void` - rewinds the engine back to the start of the input it was generated with
 - `[Symbol.iterator]()` - allows reading tokens with `for (const token of engine)` or spreading with `[...engine]`

Both classes adhere to the `CommonEngine<TokenType, Metadata>` interface.

---

### `TokenResult<TokenType, Metadata` interface

This interface is used to represent the result of scanning, without throwing an Error.

```ts
export type TokenResult<TokenType, Metadata> =
  | { success: true; token: Token<TokenType, Metadata> }
  | { success: false; reason: string; line: number; column: number };
```

---

### `StreamEngine<TokenType, Metadata>` class

Scans an async iterable of string chunks (such as an `fs.ReadStream`), created by passing a stream to `generate()` instead of a string. It is forward-only: there is no peek or reset. See [Lexing from a Stream](#lexing-from-a-stream).

**Methods**

- `tryNext(): Promise<TokenResult<TokenType, Metadata>>` - returns the next token as a `TokenResult`, pulling chunks from the source as needed. Once the stream has ended it keeps returning the EOF token, mirroring `tryGetNextToken`.
- `next(): Promise<IteratorResult<Token<TokenType, Metadata>>>` - the async-iterator step; throws an Error if the scanner failed to match a token, like `getNextToken`.
- `[Symbol.asyncIterator]()` - allows reading tokens with `for await (const token of engine)`; yields the EOF token once, then completes.

## Realistic Examples

You can view an example lexer for a toy programming language based on League of Legends in [examples/basic.ts](./examples/basic.ts). This example shows common usecases like keywords, specific symbols, and comment handling. For examples of case insensitive matching, see [examples/sql.ts](./examples/sql.ts).

## Development

 - `yarn tc` - typecheck the library
 - `yarn test` - run the test suite, including the differential tests that compare the tree engine against the compiled DFA engine
 - `yarn bench` - run the benchmark comparing both engines
