
const spec = [
  [/^\n/, 'NEW_LINE'],
  [/^\s+/, null],
  [/^\d+[a-z]\d+/, 'NUMBERTYPE'],
  [/^\d+/, 'NUMBER'],
  [/^"[^"]*"/, 'STRING'],
  [/^'[^']*'/, 'STRING'],
  [/^[+\-\*]\=/, 'BINARY_EQUALS'],
  [/^[+\-]/, 'ADDITIVE_OPERATOR'],
  [/^[*\/]/, 'MULTIPLICATIVE_OPERATOR'],
  [/^var/i, 'VAR'],
  [/^\w+/, 'ID'],
  [/^\,/, ','],
  [/^\;/, ';'],
  [/^\:/, ':'],
  [/^\=/, '='],
  [/^\{/, '{'],
  [/^\}/, '}'],
  [/^\(/, '('],
  [/^\)/, ')'],
];

export class Tokenizer {

  init(string) {
    this.cursor = 0;
    this.string = string;
    this.line = 1;
  }

  isEOF() {
    return this.cursor >= this.string.length;
  }

  getNextToken() {
    if(this.isEOF()) return null;
    const string = this.string.slice(this.cursor);
    for(const [regexp, tokenType] of spec) {
      const match = this.match(regexp, string);
      if(match == null) continue;
      if(tokenType == 'NEW_LINE') {
        this.line++;
        return this.getNextToken();
      }
      if(tokenType == null) return this.getNextToken();
      return {
        type: tokenType,
        value: match,
        line: this.line
      };
    }

    throw new SyntaxError(`Unexpected token ${string[0]}`);
  }

  match(regexp, string) {
    const matched = regexp.exec(string);
    if(matched) {
      this.cursor += matched[0].length;
      return matched[0];
    }
    return null;
  }
}