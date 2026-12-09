import { Token as SlexToken, Slex } from "../src/index";

// prettier-ignore
export enum TokenType {
  EOF,
  IDENTIFIER,
  STRING, INTEGER, FLOAT, NULL, TRUE, FALSE, 
  LEFT_BRACE, RIGHT_BRACE, LEFT_BRACKET, RIGHT_BRACKET, COLON, COMMA,
  SINGLE_LINE_COMMENT, MULTI_LINE_COMMENT,
}

export type TokenMetadata = {};
export type JsonAppendToken = SlexToken<TokenType, TokenMetadata>;

export const toStringifiedTokenType = (type: TokenType) => TokenType[type];
export const lexerGenerator = new Slex<TokenType, TokenMetadata>({
  EOF_TYPE: TokenType.EOF,
  isHigherPrecedence: ({ current, next }) => current === TokenType.IDENTIFIER,
  ignoreTokens: [TokenType.MULTI_LINE_COMMENT, TokenType.SINGLE_LINE_COMMENT],
});

lexerGenerator.addRule("lowercase", "a|b|c|d|e|f|g|h|i|j|k|l|m|n|o|p|q|r|s|t|u|v|w|x|y|z");
lexerGenerator.addRule("uppercase", "A|B|C|D|E|F|G|H|I|J|K|L|M|N|O|P|Q|R|S|T|U|V|W|X|Y|Z");
lexerGenerator.addRule("letter", "${lowercase}|${uppercase}");
lexerGenerator.addRule(
  "symbols",
  "$ | $! | $@ | $# | $$ | $% | $^ | $& | $* | $( | $) | ${ | $[ | $} | $] | $; | $: | $< | $, | $. | $> | $? | $/ | $` | $~ | $- | $_ | $+ | $= | $|"
);
lexerGenerator.addRule("escape_character", "$\\ | $\n | $\t | $\r | $\\$\" | $\\$'");
lexerGenerator.addRule("digit", "0|1|2|3|4|5|6|7|8|9");
lexerGenerator.addRule("character", "${letter}|${digit}|${symbols}|${escape_character}");
lexerGenerator.addRule("identifier", "((${letter}|$_)(${letter}|${digit}|$_)*)^", TokenType.IDENTIFIER);

// handle literal tokens
lexerGenerator.addRule(
  "string_literal",
  "$\"(${character} | $')*$\" | $'(${character} | $\")*$'",
  TokenType.STRING,
  (str) => str.substring(1, str.length - 1).replaceAll("\\n", "\n")
);

lexerGenerator.addRule("integer_literal", "(${__decimal_digit})+", TokenType.INTEGER);
lexerGenerator.addRule("float_literal", "(${__decimal_digit})+$.(${__decimal_digit})+", TokenType.FLOAT);
lexerGenerator.addRule("null_literal", "null", TokenType.NULL);
lexerGenerator.addRule("true_literal", "true", TokenType.TRUE);
lexerGenerator.addRule("false_literal", "false", TokenType.FALSE);

lexerGenerator.addRule("l_brace", "$[", TokenType.LEFT_BRACKET);
lexerGenerator.addRule("r_brace", "$]", TokenType.RIGHT_BRACKET);
lexerGenerator.addRule("l_curly_brace", "${", TokenType.LEFT_BRACE);
lexerGenerator.addRule("r_curly_brace", "$}", TokenType.RIGHT_BRACE);
lexerGenerator.addRule("colon", "$:", TokenType.COLON);
lexerGenerator.addRule("comma", "$,", TokenType.COMMA);

// handle single and multi line comments
lexerGenerator.addRule("single_line_comment", "$/$/(($\n)!)*", TokenType.SINGLE_LINE_COMMENT);
lexerGenerator.addRule("multi_line_comment", "$/$*(($*)!|($*($/)!))*$*$/", TokenType.MULTI_LINE_COMMENT);
