/** JMESPath (jmespath.py 1.0.1 と同じ文法・評価・エラー文) */
import {
  compareStrings,
  dumps,
  equals,
  isDict,
  length,
  loads,
  parseFloatStrict,
  parseInteger,
  repr,
  str,
  stringRepr,
  typeName,
  type Dict,
  type Value,
} from './python.ts';

export class JMESPathError extends Error {}

interface Token {
  type: string;
  value: string | bigint;
  literal?: Value;
  start: number;
}

type Node =
  | { type: 'literal'; value: Value }
  | { type: 'field'; value: string }
  | { type: 'index'; value: bigint }
  | { type: 'slice'; parts: (bigint | null)[] }
  | { type: 'function'; value: string; children: Node[] }
  | { type: 'comparator'; value: string; children: Node[] }
  | { type: 'hash'; pairs: [string, Node][] }
  | { type: 'identity' | 'current'; children?: undefined }
  | {
      type:
        | 'subexpression'
        | 'index_expression'
        | 'pipe'
        | 'or'
        | 'and'
        | 'not'
        | 'expref'
        | 'flatten'
        | 'projection'
        | 'value_projection'
        | 'filter_projection'
        | 'list';
      children: Node[];
    };

/** `&expr` */
class Expression {
  constructor(readonly node: Node) {}
}
type Result = Value | Expression;

const POWER: Record<string, number> = {
  eof: 0,
  unquoted_identifier: 0,
  quoted_identifier: 0,
  literal: 0,
  rbracket: 0,
  rparen: 0,
  comma: 0,
  rbrace: 0,
  number: 0,
  current: 0,
  expref: 0,
  colon: 0,
  pipe: 1,
  or: 2,
  and: 3,
  eq: 5,
  gt: 5,
  lt: 5,
  gte: 5,
  lte: 5,
  ne: 5,
  flatten: 9,
  star: 20,
  filter: 21,
  dot: 40,
  not: 45,
  lbrace: 50,
  lbracket: 55,
  lparen: 60,
};
const PROJECTION_STOP = 10;
const SIMPLE: Record<string, string> = {
  '.': 'dot',
  '*': 'star',
  ']': 'rbracket',
  ',': 'comma',
  ':': 'colon',
  '@': 'current',
  '(': 'lparen',
  ')': 'rparen',
  '{': 'lbrace',
  '}': 'rbrace',
};
const IDENTITY: Node = { type: 'identity' };

function tokenize(text: string): Token[] {
  if (text === '') throw new JMESPathError('Invalid JMESPath expression: cannot be empty.');
  const chars = [...text];
  const tokens: Token[] = [];
  const fail = (position: number, message: string): never => {
    throw new JMESPathError(`Bad jmespath expression: ${message}:\n${text}\n${' '.repeat(position)}^`);
  };
  let at = 0;
  const until = (delimiter: string): string => {
    const start = at;
    let out = '';
    at++;
    while (chars[at] !== delimiter) {
      if (chars[at] === '\\') {
        out += '\\';
        at++;
      }
      if (at >= chars.length) fail(start, `Unclosed ${delimiter} delimiter`);
      out += chars[at++];
    }
    at++;
    return out;
  };
  const either = (expected: string, matched: string, otherwise: string) => {
    const start = at;
    const first = chars[at++]!;
    if (chars[at] === expected) {
      at++;
      tokens.push({ type: matched, value: first + expected, start });
    } else tokens.push({ type: otherwise, value: first, start });
  };
  while (at < chars.length) {
    const c = chars[at]!;
    const start = at;
    if (SIMPLE[c]) {
      tokens.push({ type: SIMPLE[c], value: c, start });
      at++;
    } else if (/[A-Za-z_]/.test(c)) {
      while (at < chars.length && /[A-Za-z0-9_]/.test(chars[at]!)) at++;
      tokens.push({ type: 'unquoted_identifier', value: chars.slice(start, at).join(''), start });
    } else if (' \t\n\r'.includes(c)) at++;
    else if (c === '[') {
      at++;
      if (chars[at] === ']') {
        at++;
        tokens.push({ type: 'flatten', value: '[]', start });
      } else if (chars[at] === '?') {
        at++;
        tokens.push({ type: 'filter', value: '[?', start });
      } else tokens.push({ type: 'lbracket', value: '[', start });
    } else if (c === "'") {
      const literal = until("'").replaceAll("\\'", "'");
      tokens.push({ type: 'literal', value: literal, literal, start });
    } else if (c === '|') either('|', 'or', 'pipe');
    else if (c === '&') either('&', 'and', 'expref');
    else if (c === '`') {
      const lexeme = until('`').replaceAll('\\`', '`');
      let literal: Value = null;
      try {
        literal = loads(lexeme);
      } catch {
        try {
          literal = loads(`"${lexeme.trimStart()}"`);
        } catch {
          fail(start, `Bad token ${lexeme}`);
        }
      }
      tokens.push({ type: 'literal', value: str(literal), literal, start });
    } else if (/[0-9]/.test(c) || c === '-') {
      at++;
      while (at < chars.length && /[0-9]/.test(chars[at]!)) at++;
      const digits = chars.slice(start, at).join('');
      if (digits === '-') fail(start, "Unknown token '-'");
      tokens.push({ type: 'number', value: BigInt(digits), start });
    } else if (c === '"') {
      const lexeme = `"${until('"')}"`;
      try {
        tokens.push({ type: 'quoted_identifier', value: loads(lexeme) as string, start });
      } catch (error) {
        fail(start, (error as Error).message.split(':')[0]!);
      }
    } else if (c === '<') either('=', 'lte', 'lt');
    else if (c === '>') either('=', 'gte', 'gt');
    else if (c === '!') either('=', 'ne', 'not');
    else if (c === '=') {
      if (chars[at + 1] !== '=') fail(start, "Unknown token '='");
      tokens.push({ type: 'eq', value: '==', start });
      at += 2;
    } else fail(start, `Unknown token ${c}`);
  }
  tokens.push({ type: 'eof', value: '', start: chars.length });
  return tokens;
}

class Parser {
  private at = 0;
  private readonly tokens: Token[];
  constructor(private readonly text: string) {
    this.tokens = tokenize(text);
  }

  parse(): Node {
    const node = this.expression(0);
    const rest = this.token();
    if (rest.type !== 'eof') this.fail(rest, `Unexpected token: ${rest.value}`);
    return node;
  }

  private token(ahead = 0): Token {
    return this.tokens[this.at + ahead]!;
  }
  private get type(): string {
    return this.token().type;
  }
  private fail(token: Token, reason: string): never {
    throw new JMESPathError(
      `${reason}: Parse error at column ${token.start}, token "${token.value}" (${token.type.toUpperCase()}), ` +
        `for expression:\n"${this.text}"\n${' '.repeat(token.start + 1)}^`,
    );
  }
  private incomplete(): never {
    throw new JMESPathError(
      `Invalid jmespath expression: Incomplete expression:\n"${this.text}"\n${' '.repeat(length(this.text) + 1)}^`,
    );
  }
  private match(...types: string[]): Token {
    const token = this.token();
    if (!types.includes(token.type)) {
      if (token.type === 'eof') this.incomplete();
      const expected = types.length === 1 ? types[0]! : repr(types);
      this.fail(token, `Expecting: ${expected}, got: ${token.type}`);
    }
    this.at++;
    return token;
  }

  private expression(power: number): Node {
    const token = this.token();
    this.at++;
    let left = this.prefix(token);
    while (power < POWER[this.type]!) left = this.infix(left);
    return left;
  }

  private prefix(token: Token): Node {
    switch (token.type) {
      case 'literal':
        return { type: 'literal', value: token.literal! };
      case 'unquoted_identifier':
        return { type: 'field', value: token.value as string };
      case 'quoted_identifier':
        if (this.type === 'lparen') {
          const next = this.token();
          this.fail({ ...next, start: 0 }, 'Quoted identifier not allowed for function names.');
        }
        return { type: 'field', value: token.value as string };
      case 'star':
        return {
          type: 'value_projection',
          children: [IDENTITY, this.type === 'rbracket' ? IDENTITY : this.projection(POWER.star!)],
        };
      case 'filter':
        return this.filter(IDENTITY);
      case 'lbrace':
        return this.hash();
      case 'lparen': {
        const inner = this.expression(0);
        this.match('rparen');
        return inner;
      }
      case 'flatten':
        return this.flatten(IDENTITY);
      case 'not':
        return { type: 'not', children: [this.expression(POWER.not!)] };
      case 'lbracket':
        if (this.type === 'number' || this.type === 'colon') return this.sliced(IDENTITY, this.index());
        if (this.type === 'star' && this.token(1).type === 'rbracket') {
          this.at += 2;
          return { type: 'projection', children: [IDENTITY, this.projection(POWER.star!)] };
        }
        return this.list();
      case 'current':
        return { type: 'current' };
      case 'expref':
        return { type: 'expref', children: [this.expression(POWER.expref!)] };
      case 'eof':
        return this.incomplete();
      default:
        return this.fail(token, 'invalid token');
    }
  }

  private infix(left: Node): Node {
    const token = this.token();
    this.at++;
    switch (token.type) {
      case 'dot': {
        if (this.type === 'star') {
          this.at++;
          return { type: 'value_projection', children: [left, this.projection(POWER.dot!)] };
        }
        const right = this.afterDot(POWER.dot!);
        return {
          type: 'subexpression',
          children: left.type === 'subexpression' ? [...left.children, right] : [left, right],
        };
      }
      case 'pipe':
      case 'or':
      case 'and':
        return { type: token.type, children: [left, this.expression(POWER[token.type]!)] };
      case 'eq':
      case 'ne':
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte':
        return { type: 'comparator', value: token.type, children: [left, this.expression(POWER[token.type]!)] };
      case 'lparen': {
        if (left.type !== 'field') {
          const name = this.token(-2);
          this.fail(name, `Invalid function name '${name.value}'`);
        }
        const children: Node[] = [];
        while (this.type !== 'rparen') {
          children.push(this.expression(0));
          if (this.type === 'comma') this.match('comma');
        }
        this.match('rparen');
        return { type: 'function', value: left.value, children };
      }
      case 'filter':
        return this.filter(left);
      case 'flatten':
        return this.flatten(left);
      case 'lbracket':
        if (this.type === 'number' || this.type === 'colon') {
          const right = this.index();
          if (left.type === 'index_expression') {
            return { type: 'index_expression', children: [...left.children, right] };
          }
          return this.sliced(left, right);
        }
        this.match('star');
        this.match('rbracket');
        return { type: 'projection', children: [left, this.projection(POWER.star!)] };
      default:
        return this.fail(token, 'invalid token');
    }
  }

  private flatten(left: Node): Node {
    return {
      type: 'projection',
      children: [{ type: 'flatten', children: [left] }, this.projection(POWER.flatten!)],
    };
  }
  private filter(left: Node): Node {
    const condition = this.expression(0);
    this.match('rbracket');
    const right = this.type === 'flatten' ? IDENTITY : this.projection(POWER.filter!);
    return { type: 'filter_projection', children: [left, right, condition] };
  }
  private sliced(left: Node, right: Node): Node {
    const node: Node = { type: 'index_expression', children: [left, right] };
    return right.type === 'slice' ? { type: 'projection', children: [node, this.projection(POWER.star!)] } : node;
  }
  private index(): Node {
    if (this.type !== 'colon' && this.token(1).type !== 'colon') {
      const value = this.token().value as bigint;
      this.at++;
      this.match('rbracket');
      return { type: 'index', value };
    }
    const parts: (bigint | null)[] = [null, null, null];
    let part = 0;
    while (this.type !== 'rbracket' && part < 3) {
      const token = this.token();
      if (token.type === 'colon') {
        if (++part === 3) this.fail(token, 'syntax error');
      } else if (token.type === 'number') parts[part] = token.value as bigint;
      else this.fail(token, 'syntax error');
      this.at++;
    }
    this.match('rbracket');
    return { type: 'slice', parts };
  }
  private list(): Node {
    const children: Node[] = [];
    for (;;) {
      children.push(this.expression(0));
      if (this.type === 'rbracket') break;
      this.match('comma');
    }
    this.match('rbracket');
    return { type: 'list', children };
  }
  private hash(): Node {
    const pairs: [string, Node][] = [];
    for (;;) {
      const key = this.match('quoted_identifier', 'unquoted_identifier');
      this.match('colon');
      pairs.push([key.value as string, this.expression(0)]);
      if (this.type === 'comma') this.match('comma');
      else if (this.type === 'rbrace') {
        this.match('rbrace');
        break;
      }
    }
    return { type: 'hash', pairs };
  }
  private projection(power: number): Node {
    if (POWER[this.type]! < PROJECTION_STOP) return IDENTITY;
    if (this.type === 'lbracket' || this.type === 'filter') return this.expression(power);
    if (this.type === 'dot') {
      this.match('dot');
      return this.afterDot(power);
    }
    return this.fail(this.token(), 'syntax error');
  }
  private afterDot(power: number): Node {
    switch (this.type) {
      case 'quoted_identifier':
      case 'unquoted_identifier':
      case 'star':
        return this.expression(power);
      case 'lbracket':
        this.match('lbracket');
        return this.list();
      case 'lbrace':
        this.match('lbrace');
        return this.hash();
      default:
        return this.fail(
          this.token(),
          `Expecting: ['quoted_identifier', 'unquoted_identifier', 'lbracket', 'lbrace'], got: ${this.type}`,
        );
    }
  }
}

function isFalse(value: Result): boolean {
  return (
    value === '' ||
    value === null ||
    value === false ||
    (Array.isArray(value) && value.length === 0) ||
    (isDict(value) && value.size === 0)
  );
}

const isNumber = (value: Result): value is bigint | number => typeof value === 'bigint' || typeof value === 'number';

function sameValue(a: Value, b: Value): boolean {
  // 0 と 1 は、相手が真偽値のときだけ等しくないとみなす
  if (isNumber(a) && (Number(a) === 0 || Number(a) === 1)) {
    if (typeof b === 'boolean') return false;
  } else if (isNumber(b) && (Number(b) === 0 || Number(b) === 1) && typeof a === 'boolean') return false;
  return equals(a, b);
}

function visit(node: Node, value: Value): Value {
  return evaluate(node, value) as Value;
}

function evaluate(node: Node, value: Value): Result {
  switch (node.type) {
    case 'identity':
    case 'current':
      return value;
    case 'literal':
      return node.value;
    case 'field':
      return isDict(value) ? (value.get(node.value) ?? null) : null;
    case 'subexpression':
    case 'index_expression':
    case 'pipe': {
      let current = value;
      for (const child of node.children) current = visit(child, current);
      return current;
    }
    case 'index': {
      if (!Array.isArray(value)) return null;
      return value.at(Number(node.value)) ?? null;
    }
    case 'slice':
      return Array.isArray(value) ? slice(value, node.parts) : null;
    case 'comparator': {
      const left = visit(node.children[0]!, value);
      const right = visit(node.children[1]!, value);
      if (node.value === 'eq') return sameValue(left, right);
      if (node.value === 'ne') return !sameValue(left, right);
      const comparable = (v: Value) => isNumber(v) || typeof v === 'string';
      if (!comparable(left) || !comparable(right)) return null;
      if (typeof left !== typeof right && (typeof left === 'string' || typeof right === 'string')) {
        const sign = { lt: '<', gt: '>', lte: '<=', gte: '>=' }[node.value];
        throw new JMESPathError(
          `'${sign}' not supported between instances of '${typeName(left)}' and '${typeName(right)}'`,
        );
      }
      const order = compare(left, right);
      if (Number.isNaN(order)) return false;
      if (node.value === 'lt') return order < 0;
      if (node.value === 'gt') return order > 0;
      return node.value === 'lte' ? order <= 0 : order >= 0;
    }
    case 'expref':
      return new Expression(node.children[0]!);
    case 'function':
      return call(
        node.value,
        node.children.map((child) => evaluate(child, value)),
      );
    case 'projection':
    case 'filter_projection': {
      const base = visit(node.children[0]!, value);
      if (!Array.isArray(base)) return null;
      const kept =
        node.type === 'projection' ? base : base.filter((item) => !isFalse(evaluate(node.children[2]!, item)));
      return kept.map((item) => visit(node.children[1]!, item)).filter((item) => item !== null);
    }
    case 'value_projection': {
      const base = visit(node.children[0]!, value);
      if (!isDict(base)) return null;
      return [...base.values()].map((item) => visit(node.children[1]!, item)).filter((item) => item !== null);
    }
    case 'flatten': {
      const base = visit(node.children[0]!, value);
      return Array.isArray(base) ? base.flatMap((item) => (Array.isArray(item) ? item : [item])) : null;
    }
    case 'hash':
      if (value === null) return null;
      return new Map(node.pairs.map(([key, child]) => [key, visit(child, value)]));
    case 'list':
      return value === null ? null : node.children.map((child) => visit(child, value));
    case 'or': {
      const left = evaluate(node.children[0]!, value);
      return isFalse(left) ? evaluate(node.children[1]!, value) : left;
    }
    case 'and': {
      const left = evaluate(node.children[0]!, value);
      return isFalse(left) ? left : evaluate(node.children[1]!, value);
    }
    case 'not': {
      const inner = evaluate(node.children[0]!, value);
      return isNumber(inner) ? false : isFalse(inner);
    }
  }
}

function slice(list: Value[], [start, stop, stride]: (bigint | null)[]): Value[] {
  const step = stride === null || stride === undefined ? 1 : Number(stride);
  if (step === 0) throw new JMESPathError('slice step cannot be zero');
  const clamp = (bound: bigint | null | undefined, fallback: number) => {
    if (bound === null || bound === undefined) return fallback;
    let at = Number(bound);
    if (at < 0) at += list.length;
    const [low, high] = step > 0 ? [0, list.length] : [-1, list.length - 1];
    return Math.min(Math.max(at, low), high);
  };
  const from = clamp(start, step > 0 ? 0 : list.length - 1);
  const to = clamp(stop, step > 0 ? list.length : -1);
  const out: Value[] = [];
  for (let i = from; step > 0 ? i < to : i > to; i += step) out.push(list[i]!);
  return out;
}

function compare(a: Value, b: Value): number {
  if (typeof a === 'string' && typeof b === 'string') return compareStrings(a, b);
  const [x, y] = [a as number, b as number];
  if (x < y) return -1;
  if (x > y) return 1;
  // biome-ignore lint/suspicious/noDoubleEquals: bigint と number を値で比べる
  return x == y ? 0 : Number.NaN;
}

const JMES_TYPES: Record<string, string> = {
  bool: 'boolean',
  list: 'array',
  dict: 'object',
  NoneType: 'null',
  str: 'string',
  float: 'number',
  int: 'number',
  _Expression: 'expref',
};
const className = (value: Result) => (value instanceof Expression ? '_Expression' : typeName(value));
const jmesType = (value: Result) => JMES_TYPES[className(value)] ?? 'unknown';
const shown = (value: Result) => (value instanceof Expression ? '<jmespath.visitor._Expression object>' : str(value));

function typeError(name: string, value: Result, actual: string, expected: string[]): never {
  throw new JMESPathError(
    `In function ${name}(), invalid type for value: ${shown(value)}, expected one of: ${repr(expected)}, received: "${actual}"`,
  );
}

function sum(values: Value[]): bigint | number {
  return (values as (bigint | number)[]).reduce(
    (total, item) =>
      typeof total === 'bigint' && typeof item === 'bigint' ? total + item : Number(total) + Number(item),
    0n,
  );
}

type Key = (item: Value) => Value;
const sorted = (list: Value[], key: Key = (v) => v) =>
  list
    .map((item) => ({ item, key: key(item) }))
    .sort((a, b) => compare(a.key, b.key))
    .map(({ item }) => item);
/** max と min は、同じ大きさなら先に出たものを返す */
const extreme = (list: Value[], sign: 1 | -1, key: Key = (v) => v): Value => {
  if (list.length === 0) return null;
  let best: Value = list[0]!;
  let bestKey = key(best);
  for (const item of list.slice(1)) {
    const itemKey = key(item);
    if (typeof itemKey !== typeof bestKey && (typeof itemKey === 'string' || typeof bestKey === 'string')) {
      throw new JMESPathError(
        `'${sign > 0 ? '>' : '<'}' not supported between instances of '${typeName(itemKey)}' and '${typeName(bestKey)}'`,
      );
    }
    if (compare(itemKey, bestKey) * sign > 0) [best, bestKey] = [item, itemKey];
  }
  return best;
};

function keyFunction(name: string, expression: Expression, allowed: string[]): Key {
  return (item) => {
    const result = evaluate(expression.node, item);
    if (!allowed.includes(jmesType(result))) typeError(name, result, jmesType(result), allowed);
    return result as Value;
  };
}

interface Definition {
  signature: string[][];
  variadic?: boolean;
  // biome-ignore lint/suspicious/noExplicitAny: 型は signature で検査済み
  run: (...args: any[]) => Result;
}

const FUNCTIONS: Record<string, Definition> = {
  abs: { signature: [['number']], run: (n: bigint | number) => (n < 0 ? -n : n) },
  avg: { signature: [['array-number']], run: (l: Value[]) => (l.length ? Number(sum(l)) / l.length : null) },
  ceil: { signature: [['number']], run: (n: bigint | number) => (typeof n === 'bigint' ? n : BigInt(Math.ceil(n))) },
  contains: {
    signature: [['array', 'string'], []],
    run: (subject: string | Value[], search: Value) => {
      if (Array.isArray(subject)) return subject.some((item) => equals(item, search));
      if (typeof search !== 'string') {
        throw new JMESPathError(`'in <string>' requires string as left operand, not ${typeName(search)}`);
      }
      return subject.includes(search);
    },
  },
  ends_with: { signature: [['string'], ['string']], run: (a: string, b: string) => a.endsWith(b) },
  floor: { signature: [['number']], run: (n: bigint | number) => (typeof n === 'bigint' ? n : BigInt(Math.floor(n))) },
  join: { signature: [['string'], ['array-string']], run: (by: string, l: string[]) => l.join(by) },
  keys: { signature: [['object']], run: (d: Dict) => [...d.keys()] },
  length: {
    signature: [['string', 'array', 'object']],
    run: (v: string | Value[] | Dict) =>
      BigInt(typeof v === 'string' ? length(v) : Array.isArray(v) ? v.length : v.size),
  },
  map: { signature: [['expref'], ['array']], run: (e: Expression, l: Value[]) => l.map((item) => visit(e.node, item)) },
  max: { signature: [['array-number', 'array-string']], run: (l: Value[]) => extreme(l, 1) },
  max_by: {
    signature: [['array'], ['expref']],
    run: (l: Value[], e: Expression) => extreme(l, 1, keyFunction('max_by', e, ['number', 'string'])),
  },
  merge: { signature: [['object']], variadic: true, run: (...all: Dict[]) => new Map(all.flatMap((d) => [...d])) },
  min: { signature: [['array-number', 'array-string']], run: (l: Value[]) => extreme(l, -1) },
  min_by: {
    signature: [['array'], ['expref']],
    run: (l: Value[], e: Expression) => extreme(l, -1, keyFunction('min_by', e, ['number', 'string'])),
  },
  not_null: { signature: [[]], variadic: true, run: (...all: Value[]) => all.find((v) => v !== null) ?? null },
  reverse: {
    signature: [['array', 'string']],
    run: (v: string | Value[]) => (typeof v === 'string' ? [...v].reverse().join('') : [...v].reverse()),
  },
  sort: { signature: [['array-string', 'array-number']], run: (l: Value[]) => sorted(l) },
  sort_by: {
    signature: [['array'], ['expref']],
    run: (l: Value[], e: Expression) => {
      if (l.length === 0) return l;
      const required = jmesType(evaluate(e.node, l[0]!));
      if (required !== 'number' && required !== 'string') typeError('sort_by', l[0]!, required, ['string', 'number']);
      return sorted(l, keyFunction('sort_by', e, [required]));
    },
  },
  starts_with: { signature: [['string'], ['string']], run: (a: string, b: string) => a.startsWith(b) },
  sum: { signature: [['array-number']], run: (l: Value[]) => sum(l) },
  to_array: { signature: [[]], run: (v: Value) => (Array.isArray(v) ? v : [v]) },
  to_number: {
    signature: [[]],
    run: (v: Value) => {
      if (isNumber(v)) return v;
      if (typeof v !== 'string') return null;
      try {
        return parseInteger(v);
      } catch {
        try {
          return parseFloatStrict(v);
        } catch {
          return null;
        }
      }
    },
  },
  to_string: {
    signature: [[]],
    run: (v: Value) => (typeof v === 'string' ? v : dumps(v, { separators: [',', ':'], fallback: str })),
  },
  type: { signature: [[]], run: (v: Value) => jmesType(v) },
  values: { signature: [['object']], run: (d: Dict) => [...d.values()] },
};

function call(name: string, args: Result[]): Result {
  const definition = Object.hasOwn(FUNCTIONS, name) ? FUNCTIONS[name]! : null;
  if (!definition) throw new JMESPathError(`Unknown function: ${name}()`);
  const { signature, variadic } = definition;
  if (variadic ? args.length < signature.length : args.length !== signature.length) {
    throw new JMESPathError(
      `Expected ${variadic ? 'at least ' : ''}${signature.length} argument${signature.length === 1 ? '' : 's'} ` +
        `for function ${name}(), received ${args.length}`,
    );
  }
  signature.forEach((types, i) => {
    if (types.length > 0) check(name, args[i]!, types);
  });
  return definition.run(...args);
}

function check(name: string, value: Result, types: string[]): void {
  const actual = jmesType(value);
  if (!types.some((type) => type.split('-')[0] === actual)) typeError(name, value, actual, types);
  let subtypes = types.filter((type) => type.includes('-')).map((type) => type.split('-')[1]!);
  if (subtypes.length === 0 || !Array.isArray(value) || value.length === 0) return;
  if (subtypes.length > 1) {
    const first = jmesType(value[0]!);
    if (!subtypes.includes(first)) typeError(name, value[0]!, className(value[0]!), types);
    subtypes = [first];
  }
  for (const item of value) {
    if (jmesType(item) !== subtypes[0]) typeError(name, item, className(item), types);
  }
}

export interface Query {
  readonly text: string;
  search(value: Value): Value;
}

const cache = new Map<string, Query>();

export function compile(text: string): Query {
  let query = cache.get(text);
  if (!query) {
    const node = new Parser(text).parse();
    query = { text, search: (value) => visit(node, value) };
    cache.set(text, query);
  }
  return query;
}

export function search(text: string, value: Value): Value {
  return compile(text).search(value);
}

/** set_value_from_jmespath で使える式か。`a.b.c` の形だけを書き込みに使える */
export function isSettable(text: string): boolean {
  const node = new Parser(text).parse();
  return (
    node.type === 'field' || (node.type === 'subexpression' && node.children.every((child) => child.type === 'field'))
  );
}
