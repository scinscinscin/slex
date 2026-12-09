import { readFileSync } from "fs";
import { CommonEngine, Slex } from "../src/index";

// prettier-ignore
enum TokenType {
  IDENTIFIER, NUMBER, EQUALS, PLUS, MINUS, STAR, L_PAREN, R_PAREN, SEMICOLON, STRING, EOF,
}

export const lexerGenerator = new Slex<TokenType, {}>({ EOF_TYPE: TokenType.EOF });

lexerGenerator.addRules([
  {
    name: "identifier",
    expression: "(${__letter}|$_)((${__letter}|${__decimal_digit}|$_)*)",
    emit: TokenType.IDENTIFIER,
  },
  { name: "number", expression: "(${__decimal_digit})+", emit: TokenType.NUMBER },
  { name: "equals", expression: "$=", emit: TokenType.EQUALS },
  { name: "plus", expression: "$+", emit: TokenType.PLUS },
  { name: "minus", expression: "$-", emit: TokenType.MINUS },
  { name: "star", expression: "$*", emit: TokenType.STAR },
  { name: "l_paren", expression: "$(", emit: TokenType.L_PAREN },
  { name: "r_paren", expression: "$)", emit: TokenType.R_PAREN },
  { name: "semicolon", expression: "$;", emit: TokenType.SEMICOLON },
  { name: "string", expression: '$"(${__letter}|${__decimal_digit}|$ )*$"', emit: TokenType.STRING },
]);

// const engine = lexerGenerator.generate(readFileSync("bench/minimal.txt", { encoding: "utf-8" }), () => ({}));
// for (const token of engine) {
//   console.log(token);
// }

// function lexAll(engine: CommonEngine<TokenType, {}>) {
//   let count = 0;
//   while (engine.hasNextToken()) {
//     engine.getNextToken();
//     count++;
//   }
//   return count;
// }

// function measure(label: string, run: () => number) {
//   const start = process.hrtime.bigint();
//   const tokens = run();
//   const milliseconds = Number(process.hrtime.bigint() - start) / 1e6;

//   console.log(
//     `${label}: ${tokens} tokens in ${milliseconds.toFixed(1)}ms (${Math.round(tokens / (milliseconds / 1000))} tokens/s)`
//   );
//   return milliseconds;
// }

// const source = readFileSync("bench/minimal.txt", { encoding: "utf-8" });
// const compiled = lexerGenerator.compile();

// // warm up the JIT
// lexAll(lexerGenerator.generate(source, () => ({})));
// lexAll(compiled.generate(source, () => ({})));

// const treeTime = measure("tree    ", () => lexAll(lexerGenerator.generate(source, () => ({}))));
// const dfaTime = measure("compiled", () => lexAll(compiled.generate(source, () => ({}))));

// console.log(`compiled lexer is ${(treeTime / dfaTime).toFixed(1)}x faster on this input`);
