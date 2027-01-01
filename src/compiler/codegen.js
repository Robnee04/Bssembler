export class Codegen {
  constructor() {
    this.indent = 0;
    this.indentString = '  ';
    this.output = '';
  }

  parse(node) {
    this.output = this.generate(node);
    return this.output;
  }

  generate(node) {
    switch(node.type) {
      case 'Program':
        return this.Program(node);
      case 'Statement':
        return this.Statement(node);
      case 'Expression':
        return this.Expression(node);
      case 'BinaryExpression':
        return this.BinaryExpression(node);
      case 'PrimaryExpression':
        return this.PrimaryExpression(node);
      case 'VariableAssignment':
        return this.VariableAssignment(node);
      case 'Assignment':
        return this.Assignment(node);
      case 'FunctionCall':
        return this.FunctionCall(node);
      case 'Location':
        return this.Location(node);
      case 'Identifier':
        return this.Identifier(node);
      case 'NumericLiteral':
        return this.NumericLiteral(node);
      case 'StringLiteral':
        return this.NumericLiteral(node);
      default:
        throw new Error(`Unknown node type ${node.type}`);
    }
  }

  Program(node) {
    return node.body.map(child => this.generate(child)).join('\n');
  }

  Statement(node) {
    return this.generate(node.expression);
  }

  Expression(node) {
    return this.generate(node.value);
  }

  BinaryExpression(node) {
    return this.generate(node.left) + node.operator + this.generate(node.right);
  }

  PrimaryExpression(node) {
    return node.value;
  }

  VariableAssignment(node) {
    return `var ${this.generate(node.left)} = ${this.generate(node.right)}`;
  }

  Assignment(node) {
    return `${this.generate(node.left)} = ${this.generate(node.right)}`;
  }

  FunctionCall(node) {
    return `${node.name}(${node.args.map(arg => this.generate(arg)).join(', ')})`;
  }

  Location(node) {
    return `${this.generate(node.left)}:${this.generate(node.right)}`;
  }

  Identifier(node) {
    return node.value;
  }
  
  NumericLiteral(node) {
    return node.value;
  }

  StringLiteral(node) {
    return node.value;
  }
}

const U16_ARG_INSTRUCTIONS = {
  'FPS16': [0],
  'RAMH16': [0],
  'MESHDEF': [1, 2, 3, 4],
  'SCENE': [0, 1, 2],
  'MESH': [1, 2, 3, 7],
  'TEXPOLY': [1, 2],
  'TEXMESHDEF': [1, 2, 3, 4, 5, 7],
  'BILLB': [1, 2, 3, 4],
  'FOG': [3, 4],
  'PTAB': [0],
  'COLDEF': [1, 2, 3, 4],
  'COLFLOOR': [1, 2, 3],
  'COLCEIL': [1, 2, 3],
  'COLWALL': [1, 2, 3, 4, 5],
  'SMPTAB': [1],
};

export class Bssemblygen {
  constructor() {
    this.indent = 0;
    this.indentString = '  ';
    this.output = '';
    this.registries = [];
    this.beenTemp = [];
    this.storedVars = {};//TODO: RAM storing variables
    this.constants = {};
    this.constSets = "";
    this.sourceLineMap = [];
    this.outputSourceLines = [];
  }

  parse(node) {
    this.constSets = "";
    this.registries = [];
    this.beenTemp = [];
    this.storedVars = {};//TODO: RAM storing variables
    this.varTypes = {};
    this.constants = {};
    this.sourceLineMap = [];
    this.outputSourceLines = [];
    this.output = this.generate(node);
    const prefixLines = this.constSets
      ? this.constSets.replace(/\n$/, '').split('\n').map(() => 0)
      : [];
    this.sourceLineMap = prefixLines.concat(this.outputSourceLines);
    return this.constSets+this.output;
  }

  generate(node) {
    switch(node.type) {
      case 'Program':
        return this.Program(node);
      case 'Statement':
        return this.Statement(node);
      case 'Expression':
        return this.Expression(node);
      case 'BinaryExpression':
        return this.BinaryExpression(node);
      case 'PrimaryExpression':
        return this.PrimaryExpression(node);
      case 'VariableAssignment':
        return this.VariableAssignment(node);
      case 'Assignment':
        return this.Assignment(node);
      case 'BinaryAssignment':
        return this.BinaryAssignment(node);
      case 'FunctionCall':
        return this.FunctionCall(node);
      case 'Location':
        return this.Location(node);
      case 'Identifier':
        return this.Identifier(node);
      case 'NumericLiteral':
        return this.NumericLiteral(node);
      case 'StringLiteral':
        return this.NumericLiteral(node);
      case 'Bssembly':
        return this.Bssembly(node);
      default:
        throw new Error(`Unknown node type ${node.type}`);
    }
  }

  Program(node) {
    const lines = [];
    const sourceLines = [];
    for(const child of node.body) {
      const out = this.generate(child);
      const sourceLine = child.line || (child.expression && child.expression.line) || 0;
      const childLines = String(out).split('\n');
      for(const line of childLines) {
        lines.push(line);
        sourceLines.push(sourceLine);
      }
    }
    this.outputSourceLines = sourceLines;
    return lines.join('\n');
  }

  Statement(node) {
    return this.generate(node.expression);
  }

  Expression(node) {
    return this.generate(node.value);
  }

  BinaryExpression(node) {
    const [pre1, pointer1] = this.getPointer(node.left);
    const [pre2, pointer2] = this.getPointer(node.right);
    const pre = pre1+pre2;
    const pointer = this.getTemp();
    this.useTemp(pointer1);
    this.useTemp(pointer2);
    // const bits = Math.max(this.getBits(type1), this.getBits(type2));
    switch(node.operator) {
      case '+':
        return [pre+`ADD ${pointer1} ${pointer2} ${pointer}\n`, pointer];
      case '-':
        return [pre+`SUB ${pointer1} ${pointer2} ${pointer}\n`, pointer];
      case '*':
        return [pre+`MLT ${pointer1} ${pointer2} ${pointer}\n`, pointer];
      default:
        return new Error(`Unknown binary operator type ${node.operator}`);
    }
    // return this.generate(node.left) + node.operator + this.generate(node.right);
  }

  PrimaryExpression(node) {
    return node.value;
  }

  VariableAssignment(node) {
    const index = this.getVarIndex(node.left.value, node.varType);
    console.log(node.varType, this.getBits(node.varType), node.right.type);
    const bits = this.getBits(node.varType);
    if(node.right.type == 'NumericLiteral') {
      this.checkType(node.right, node.varType);
      console.log(bits, node.right.value);
      if(node.right.value != 0) return `SET${bits} ${index} ${node.right.value+node.varType}`;
      else return `;SET${bits} ${index} ${node.right.value+node.varType}`;
    } else if(node.right.type == 'Identifier') {
      const rightBits = this.getBits(this.varTypes[node.right.value]);
      return `CPY${rightBits} ${this.generate(node.right)} ${index}`;
    } else {
      const [pre, pointer] = this.getPointer(node.right);
      return pre+`CPY${bits} ${this.useTemp(pointer)} ${index} `;
    }
  }

  Assignment(node) {
    const bits = this.getBits(this.varTypes[node.left.value]);
    this.checkType(node.right, this.varTypes[node.left.value]);
    if(node.right.type == 'NumericLiteral') { 
      return `SET${bits} ${this.generate(node.left)} ${node.right.value+this.varTypes[node.left.value]}`;
    } else if(node.right.type == 'Identifier') return `CPY${bits} ${this.generate(node.right)} ${this.generate(node.left)}`;
    else {
      const [pre, pointer] = this.getPointer(node.right);
      if(this.beenTemp[pointer]) {
        const cutoff = pre.replace(/\d+\n$/g, this.generate(node.left));
        this.useTemp(pointer);
        return cutoff;
      }
      const code = pre+`CPY${bits} ${pointer} ${this.generate(node.left)}`
      this.useTemp(pointer);
      return code;
    }
  }

  BinaryAssignment(node) {
    const operator = ({"+=": "ADD", "-=": "SUB", "*=": "MLT"})[node.operator];
    if(node.right.type == 'NumericLiteral') {
      const bits = this.getBits(this.varTypes[node.left.value]);
      return operator+`${bits} ${this.generate(node.left)} ${this.generate(node.right)} ${this.generate(node.left)}`;
    } else if(node.right.type == 'Identifier') return operator+` ${this.generate(node.left)} ${this.generate(node.right)} ${this.generate(node.left)}`;
    else {
      const [pre, pointer] = this.getPointer(node.right);
      const code = pre+operator+` ${this.generate(node.left)} ${pointer} ${this.generate(node.left)}`
      this.useTemp(pointer);
      return code;
    }
  }

  FunctionCall(node) {
    const pres = [];
    const pointers = [];
    let args = node.args;
    if(node.name.toUpperCase() == 'BMP') {
      //TODO: fix width height
       args = node.args.slice(0, 2);
    }
    const u16ArgPositions = U16_ARG_INSTRUCTIONS[node.name.toUpperCase()] || [];
    args.map((arg, index) => {
      if(arg.type == 'NumericLiteral') {
        if(u16ArgPositions.includes(index)) pointers.push(this.parseParam(arg.value, 'u16'));
        else pointers.push(this.generate(arg));
      }
      else if(arg.type == 'Identifier') {
        const knownType = this.varTypes[arg.value];
        if(u16ArgPositions.includes(index) && knownType && knownType != 'u16') {
          throw new Error(`Expected a u16 variable for argument ${index + 1} of ${node.name} at line ${arg.line}`);
        }
        pointers.push(this.generate(arg));
      }
      else if(arg.type == 'Location') pointers.push(this.generate(arg));
      else {
        const [pre, pointer] = this.getPointer(arg);
        pres.push(pre);
        pointers.push(pointer);
      }
    });
    pointers.map((pointer) => this.useTemp(pointer));
    if(node.name.toUpperCase() == 'BMP') {
      return pres.join('')+`${node.name.toUpperCase()} ${pointers.join(' ')+' '+node.args.slice(2).map((arg)=>arg.value).join(' ')}`;
    } else if(node.args.length == 0) return pres.join('')+`${node.name.toUpperCase()}`;
    return pres.join('')+`${node.name.toUpperCase()} ${pointers.join(' ')}`;
  }

  Location(node) {
    return `${node.left.value}:${node.right.value}`;
  }

  Identifier(node) {
    return this.parseParam(node.value, node.varType);
  }
  
  NumericLiteral(node) {
    return this.parseParam(node.value, node.varType);
  }

  StringLiteral(node) {
    return node.value;
  }

  Bssembly(node) {
    return node.value;
  }

  parseParam(param, type='u8') {
    // let p = param.replace(/\s/g, ''); //TODO: better number parsing
    let int = parseInt(param);
    if(!isNaN(int)) {
      return this.getNumIndex(int, type);
    } else if(param.match(/^\s*TO:/i)) {
      return param;
    } else {
      return this.getVarIndex(param, type);
    }
  }

  getVarIndex(str, type='u8') {
    let found = this.registries.indexOf(str);
    if(found != -1) {
      return found;
    } else {
      if(!['u8','u16'].includes(type)) throw new Error(`Unknown variable type "${type}"`);
      for(let i = 0; i<256; i++) {
        if(type == 'u8') {
          if(typeof this.registries[i] === 'undefined' && this.beenTemp[i] != true) {
            this.registries[i] = str;
            this.varTypes[str] = type;
            return i;
          }
        } else if(type == 'u16') {
          if(typeof this.registries[i] === 'undefined' && typeof this.registries[i+1] === 'undefined' && this.beenTemp[i] != true && this.beenTemp[i+1] != true) {
            this.registries[i] = str+" ";
            this.registries[i+1] = str;
            this.varTypes[str] = type;
            return i+1;
          }
        }
      }
      throw new Error(`No registries remaining`);
    }
  }

  getNumIndex(num, type='u8') {
    if(typeof this.constants[num+type] !== 'undefined' && this.varTypes[num+type] == type) {
      return this.constants[num+type];
    } else {
      if(!['u8','u16'].includes(type)) throw new Error(`Unknown variable type "${type}"`);
      for(let i = 0; i<256; i++) {
        if(type == 'u8') {
          if(typeof this.registries[i] === 'undefined' && this.beenTemp[i] != true) {
            if(num != 0) this.constSets += `SET ${i} ${num}\n`;
            else this.constSets += `;SET ${i} ${num}\n`;
            this.registries[i] = num;
            this.varTypes[num+type] = type;
            this.constants[num+type] = i;
            return i;
          }
        } else if(type == 'u16') {
          if(typeof this.registries[i] === 'undefined' && typeof this.registries[i+1] === 'undefined' && this.beenTemp[i] != true && this.beenTemp[i+1] != true) {
            if(num != 0) this.constSets += `SET16 ${i+1} ${num}u16\n`;
            else this.constSets += `;SET16 ${i+1} ${num}u16\n`;
            this.registries[i] = num+" ";
            this.registries[i+1] = num;
            this.varTypes[num+type] = type;
            this.constants[num+type] = i+1;
            return i+1;
          }
        }
      }
      throw new Error(`No registries remaining`);
    }
  }

  getTemp() {
    for(let i = 0; i<256; i++) {
      if(typeof this.registries[i] === 'undefined') {
        this.registries[i] = 'temp';
        this.beenTemp[i] = true;
        return i;
      }
    }
    throw new Error(`No registries remaining`);
  }

  useTemp(i) {
    if(this.beenTemp[i]) this.registries[i] = undefined;
    return i;
    /*for(let i = 0; i<256; i++) {
      if(this.registries[i] == 'temp') {
        this.registries[i] = undefined;
        return i;
      }
    }
    throw new Error(`No temp registries remaining`);*/
  }

  getPointer(node) {
    if(node.type == 'NumericLiteral') return ["", this.generate(node)];
    else if(node.type == 'Identifier') return ["", this.generate(node)];
    else {
      const gen = this.generate(node)
      // console.log(node, gen);
      return gen;
    }
  }

  getBits(varType) {
    if(!varType) return '';
    if(varType != 'u8') return +varType.slice(1);
    else return '';
  }

  checkType(node, type) {
    if(!type) return;
    if(node.type === 'numericLiteral') {
      if(node.value > 255 && type == 'u8') throw new Error('Number too big for 8 bits at line '+node.line);
      if(node.value > 65535 && type == 'u16') throw new Error('Number too big for 16 bits at line '+node.line);
    } else if(node.type === 'Identifier') {
      const otherType = this.varTypes[node.value];
      if(otherType[0] == type[0] && +this.getBits(otherType) <= +this.getBits(type)) return;
      if(otherType != type) throw new Error(`Type mismatch at line ${node.line}`);
    } else {
      //TODO: check type of other nodes
    }
  }
}