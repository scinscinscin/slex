# AGENTS.md

TypeScript lexer generator library (`@scinorandex/slex`). Lexer rules are written in a small regex-like DSL that the library itself lexes, parses, and evaluates at runtime. No runtime dependencies.

## Commands

- `yarn build` — typecheck + compile `src/` to `dist/` (tsc via `tsconfig.build.json`).
- `yarn tc` — typecheck only.
- `yarn test` — vitest suite; includes differential tests that assert the tree engine and the compiled DFA engine agree.
- `yarn bench` — benchmark comparing both engines.
- Verify changes with `yarn tc`, `yarn test`, and the examples: `tsx examples/basic.ts`, `tsx examples/sql.ts` (each prints "Results are equivalent" when both engines agree).

## Layout

- `src/index.ts` — public API: `Slex` (rule generator), `RegexEngine`, `DFAEngine`, `CompiledLexer`, `Token`, `ColumnAndRow`, `TokenResult`, `CommonEngine` / `AsyncCommonEngine` (engine contracts).
- `src/engine.ts` — `BaseEngine`, the scanning machinery shared by both engines (whitespace skipping, ignore tokens, EOF, peeking, error reporting); subclasses only implement `matchAtPosition`.
- `src/stream.ts` — `StreamEngine`: async scanning over `AsyncIterable<string>` sources (e.g. `fs.ReadStream`), implementing `AsyncCommonEngine` (the async counterpart of `CommonEngine`, without `reset()`). DFA mode streams with bounded memory; tree mode buffers the whole source. Shares `longestRuleMatch`/`bestRuleFor` with the sync engines.
- `src/internal.ts` — DSL tokenization (`RegexLexer`), parsing (`RegexParser`), and matching node classes (`RegexNode` hierarchy), including the node helpers `isNullable`, `isSingleCharacterPattern`, `validate`, and `clone`.
- `src/nfa.ts` — Thompson construction helpers and ε-closure.
- `src/dfa.ts` — subset construction plus lazily created union states for characters that satisfy several transitions at once.
- `src/resolve.ts` — inlines variable definitions, cloning nodes so that compiling never mutates the rule environment.
- `src/PositionTracker.ts` — precomputed line offsets for logarithmic line/column lookup.
- `src/utils/Character.ts` — Unicode character class checks.
- `test/` — vitest suites; `test/fuzz.test.ts` generates random lexers and compares both engines.
- `bench/bench.ts` — benchmark script.
- `examples/` — runnable demo lexers (LoL-flavored language, SQL keywords).

## Invariants

- Rules that emit tokens may not be nullable (rejected by `addRule`); negation only applies to single-character patterns.
- Neither `compile()` nor `generate()` may mutate the nodes stored in `Slex.environment`.
- Stream engines finalize a match only on a dead DFA transition or end of source. Tree-mode streaming buffers the whole source because incremental finality cannot be decided without automaton state.
- `StreamEngine` peeking restores cursor/line/EOF state and must never discard buffered text below the saved cursor (`peekFloor`), or the restored cursor points outside the buffer.
