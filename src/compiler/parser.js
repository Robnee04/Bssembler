import { Tokenizer } from './tokenizer.js';

export class Parser {
  constructor() {
    this.string = '';
    this.tokenizer = new Tokenizer();
  }

  parse(string) {
    this.string = string;
    this.tokenizer.init(string);

    this.lookahead = this.tokenizer.getNextToken();

    return this.Program();
  }

  Program() {
    return {
      type: 'Program',
      body: this.StatementList()
    }
  }

  StatementList() {
    const statements = [];
    while(this.lookahead) {
      statements.push(this.Statement());
    }
    return statements;
  }

  Statement() {
    const line = this.lookahead && this.lookahead.line ? this.lookahead.line : 0;
    const expression = this.Expression();//this.Expression();
    if(this.lookahead?.type === ';') this.eat(';');
    if(expression.type === 'Identifier') expression.type = 'Bssembly';
    return {
      type: 'Statement',
      expression,
      line
    }
  }

  Expression() {
    if(this.lookahead?.type === 'VAR') {
      return this.VariableAssignment();
    } else if(this.lookahead?.type === 'ID') {
      const token = this.Identifier();
      // console.log(token, this.lookahead);
      if(this.lookahead?.type === '(') return this.FunctionCall(token);
      else if(this.lookahead?.type === '=') return this.Assignment(token);
      else if(this.lookahead?.type === 'BINARY_EQUALS') return this.BinaryAssignment(token);
      else if(this.lookahead?.type === ':') return this.Location(token);
      else if(this.lookahead?.type === 'ID') return token;
      else if(this.lookahead?.type === 'VAR') return token;
      else return this.AdditiveExpression(token);
    } else if(this.lookahead?.type === 'NUMBER') return this.AdditiveExpression();
    else if(this.lookahead?.type === 'NUMBERTYPE') return this.AdditiveExpression();
    else return {
      type: 'Expression',
      value: this.AdditiveExpression()
    }
  }

  FunctionCall(token) {
    // const token = this.eat('ID');
    this.eat('(');
    const args = this.ArgumentList();
    if(ARGs[token.value.toUpperCase()] > 0 && ARGs[token.value.toUpperCase()] !== args.length) throw new Error(`Wrong number of arguments for function ${token.value} at line ${token.line}`);
    this.eat(')');
    return {
      type: 'FunctionCall',
      name: token.value,
      args,
      line: token.line
    };
  }

  ArgumentList() {
    const args = [];
    while(this.lookahead?.type !== ')') {
      args.push(this.Expression());
      if(this.lookahead?.type === ',') this.eat(',');
      else break;
    }
    return args;
  }

  VariableAssignment() {
    this.eat('VAR');
    const left = this.Identifier();
    let varType = 'u8';
    if(this.lookahead?.type === ':') {
      this.eat(':');
      varType = this.Identifier().value;
    }
    const right = this.Assignment(left).right;
    return {
      type: 'VariableAssignment',
      left,
      right,
      varType,
      line: left.line
    };
  }

  Assignment(left) {
    // const left = this.Identifier();
    this.eat('=');
    const right = this.Expression();
    return {
      type: 'Assignment',
      left,
      right,
      line: left.line
    };
  }

  BinaryAssignment(left) {
    // const left = this.Identifier();
    const operator = this.eat('BINARY_EQUALS').value;
    const right = this.Expression();
    return {
      type: 'BinaryAssignment',
      operator,
      left,
      right,
      line: left.line
    };
  }

  Location(left) {
    // const left = this.Identifier();
    this.eat(':');
    let right; 
    if(this.lookahead?.type === 'ID') right = this.Identifier();
    else right = this.NumericLiteral();
    return { 
      type: 'Location',
      left,
      right,
      line: left.line
    };
  }

  AdditiveExpression(token) {
    let left = this.MultiplicativeExpression(token);
    while(this.lookahead?.type === 'ADDITIVE_OPERATOR') {
      const operator = this.eat(this.lookahead.type).value;
      const right = this.MultiplicativeExpression();
      left = {
        type: 'BinaryExpression',
        operator,
        left,
        right
      };
    }
    return left;
  }

  MultiplicativeExpression(token) {
    let left = this.UnaryExpression(token);
    while(this.lookahead?.type === 'MULTIPLICATIVE_OPERATOR') {
      const operator = this.eat(this.lookahead.type).value;
      const right = this.UnaryExpression();
      left = {
        type: 'BinaryExpression',
        operator,
        left,
        right
      };
    }
    return left;
  }

  UnaryExpression(token) {
    if(token) return token;
    return this.PrimaryExpression();
  }

  PrimaryExpression() {
    if(this.lookahead?.type == null) throw new SyntaxError(`Unexpected end of input, expected PrimaryExpression at line ${this.lookahead.line}`);
    switch(this.lookahead.type) {
      case '(': return this.ParenthesizedExpression();
      case 'ID': return this.Identifier();
      default: return this.Literal();
    }
  }

  ParenthesizedExpression() {
    this.eat('(');
    const expression = this.Expression();
    this.eat(')');
    return expression;
  }

  Literal() {
    switch(this.lookahead.type) {
      case 'ADDITIVE_OPERATOR': return this.NumericLiteral();
      case 'NUMBER': return this.NumericLiteral();
      case 'NUMBERTYPE': return this.NumericLiteralType();
      case 'STRING': return this.StringLiteral();
    }
    throw new Error(`Unexpected literal type ${this.lookahead.type} at line ${this.lookahead.line}`);
  }

  NumericLiteral() {
    let operator = "";
    if(this.lookahead?.type === 'ADDITIVE_OPERATOR') operator = this.eat('ADDITIVE_OPERATOR').value;
    const token = this.eat('NUMBER');
    // if(token.value > 255) throw new Error(`Number ${token.value} too big for an 8 bit register at line ${token.line}`);
    return {
      type: 'NumericLiteral', 
      value: Number(operator+token.value),
      line: token.line,
      varType: 'u8'
    };
  }
  NumericLiteralType() {
    let operator = "";
    if(this.lookahead?.type === 'ADDITIVE_OPERATOR') operator = this.eat('ADDITIVE_OPERATOR').value;
    const token = this.eat('NUMBERTYPE');
    const number = +token.value.match(/^\d+/ig)[0];
    const varType = token.value.match(/[a-z]\d+/ig)[0];
    // if(token.value > 255) throw new Error(`Number ${token.value} too big for an 8 bit register at line ${token.line}`);
    return {
      type: 'NumericLiteral', 
      value: Number(operator+number),
      line: token.line,
      varType
    };
  }

  StringLiteral() {
    const token = this.eat('STRING');
    return {
      type: 'StringLiteral',
      value: token.value.slice(1, -1),
      line: token.line
    };
  }

  Identifier() {
    const token = this.eat('ID');
    return {
      type: 'Identifier',
      value: token.value,
      line: token.line
    };
  }

  eat(tokenType) {
    const token = this.lookahead;
    if(token == null) {
      throw new SyntaxError(`Unexpected end of input, expected ${tokenType}`);
    }
    if(token.type === tokenType) {
      this.lookahead = this.tokenizer.getNextToken();
      return token;
    }
    throw new SyntaxError(`Unexpected token ${token.type}, expected ${tokenType} at line ${token.line}`);
  }
}