/** `Key=value,Other=[a,b]` という短縮記法 (awscli/shorthand.py) */
import type { Environment } from './config.ts';
import type { Shape } from './model.ts';
import { loadParamfile } from './paramfile.ts';
import { isDict, length, parseFloatStrict, parseInteger, typeName, type Dict, type Value } from './python.ts';

export class ShorthandError extends Error {}

/** 期待した文字が無かった。区切りの候補を試すときに捕まえる */
class ShorthandSyntaxError extends ShorthandError {
  constructor(input: string, expected: string, actual: string, index: number) {
    super(`Expected: '${expected}', received: '${actual}' for input:\n ${location(input, index)}`);
  }
}

function location(input: string, index: number): string {
  const before = input.lastIndexOf('\n', index - 1);
  const spaces = length(input.slice(index > 0 && before >= 0 ? before + 1 : 0, index));
  const after = input.indexOf('\n', index);
  const consumed = after < 0 ? input : input.slice(0, after);
  return `${consumed}\n${' '.repeat(spaces)}^${after < 0 ? '' : input.slice(after)}`;
}

const START = '!#-&(-+\\--<>-Z\\\\-z|-\\uffff';
const SPACE = '\\s\\x1c-\\x1f';
const TRAILING_SPACE = new RegExp(`[${SPACE}]+$`);
const FIRST = new RegExp(`(?:\\\\,|[${START}])(?:\\\\,|[${SPACE}!#-&(-+\\--\\\\\\^-|~-\\uffff])*`, 'uy');
const SECOND = new RegExp(`(?:\\\\,|[${START}])(?:\\\\,|[${SPACE}!#-&(-+\\--<>-\\uffff])*`, 'uy');
const SINGLE_QUOTED = /'(?:\\'|[^'])*'/uy;
const DOUBLE_QUOTED = /"(?:\\"|[^"])*"/uy;

export class ShorthandParser {
  private input = '';
  private index = 0;
  private resolveFiles = false;

  constructor(private readonly env: Environment) {}

  parse(input: string): Dict {
    this.input = input;
    this.index = 0;
    this.resolveFiles = false;
    const params: Dict = new Map([this.pair()]);
    let last = this.index;
    while (!this.atEnd) {
      this.expect(',', true);
      const [key, value] = this.pair();
      if (params.has(key)) {
        throw new ShorthandError(
          `Second instance of key "${key}" encountered for input:\n${location(input, last + 1)}\nThis is often because there is a preceding "," instead of a space.`,
        );
      }
      params.set(key, value);
      last = this.index;
    }
    return params;
  }

  private get atEnd(): boolean {
    return this.index >= this.input.length;
  }
  private get current(): string | undefined {
    const code = this.input.codePointAt(this.index);
    return code === undefined ? undefined : String.fromCodePoint(code);
  }

  private pair(): [string, Value] {
    const key = this.key();
    return [key, this.values()];
  }

  /** `名前=` または `名前@=` */
  private key(): string {
    const start = this.index;
    while (/[A-Za-z0-9\-_.#/:]/.test(this.current ?? '')) this.index++;
    const key = this.input.slice(start, this.index);
    this.skipSpace();
    this.resolveFiles = this.current === '@';
    if (this.resolveFiles) this.expect('@', true);
    this.expect('=', true);
    return key;
  }

  private values(): Value {
    if (this.atEnd) return '';
    if (this.current === '[') return this.list();
    if (this.current === '{') return this.hash();
    return this.commaSeparated();
  }

  private commaSeparated(): Value {
    const first = this.firstValue();
    this.skipSpace();
    if (this.current !== ',') return first;
    this.expect(',', true);
    const values = [first];
    for (;;) {
      try {
        const value = this.secondValue();
        this.skipSpace();
        if (this.atEnd) {
          values.push(value);
          break;
        }
        this.expect(',', true);
        values.push(value);
      } catch (error) {
        if (!(error instanceof ShorthandSyntaxError) || this.atEnd) throw error;
        // 次の `名前=` に入り込んだので、直前の区切りまで戻る
        while (this.index >= 0 && this.input[this.index] !== ',') this.index--;
        break;
      }
    }
    return values.length === 1 ? first : values;
  }

  private list(): Value {
    this.expect('[', true);
    const values: Value[] = [];
    while (this.current !== ']') {
      values.push(this.nested());
      this.separator(']');
    }
    this.expect(']');
    return values;
  }

  private hash(): Value {
    this.expect('{', true);
    const values: Dict = new Map();
    while (this.current !== '}') {
      const key = this.key();
      const value = this.nested();
      this.separator('}');
      values.set(key, value);
    }
    this.expect('}');
    return values;
  }

  private separator(end: string): void {
    this.skipSpace();
    if (this.current === end) return;
    this.expect(',');
    this.skipSpace();
  }

  private nested(): Value {
    if (this.current === '[') return this.list();
    if (this.current === '{') return this.hash();
    return this.firstValue();
  }

  private firstValue(): Value {
    return this.quoted() ?? this.resolve(this.match(FIRST) ?? '');
  }

  private secondValue(): Value {
    const quoted = this.quoted();
    if (quoted !== null) return quoted;
    const text = this.match(SECOND);
    if (text === null) throw this.unmatched('second');
    return this.resolve(text);
  }

  private quoted(): Value | null {
    const quote = this.current;
    if (quote !== "'" && quote !== '"') return null;
    const text = this.match(quote === "'" ? SINGLE_QUOTED : DOUBLE_QUOTED);
    if (text === null) throw this.unmatched(quote === "'" ? 'singled quoted' : 'double quoted');
    return this.file(text.slice(1, -1).replaceAll(`\\${quote}`, quote).replaceAll('\\\\', '\\'));
  }

  private resolve(text: string): Value {
    return this.file(text.replaceAll('\\,', ',').replace(TRAILING_SPACE, ''));
  }

  private file(text: string): Value {
    return (this.resolveFiles ? loadParamfile(text, this.env) : null) ?? text;
  }

  private match(regex: RegExp): string | null {
    regex.lastIndex = this.index;
    const found = regex.exec(this.input);
    if (!found) return null;
    this.index += found[0].length;
    return found[0];
  }

  private unmatched(name: string): ShorthandSyntaxError {
    return new ShorthandSyntaxError(this.input, `<${name}>`, '<none>', this.index);
  }

  private expect(char: string, spaces = false): void {
    if (spaces) this.skipSpace();
    if (this.current !== char) throw new ShorthandSyntaxError(this.input, char, this.current ?? 'EOF', this.index);
    this.index++;
    if (spaces) this.skipSpace();
  }

  private skipSpace(): void {
    while (/^[ \t\n\r\v\f]$/.test(this.current ?? '')) this.index++;
  }
}

class DocumentFound extends Error {}

/** 短縮記法の値は全て文字列なので、モデルの型に合わせる。結果は書き込みで返す */
export function coerce(value: Value, shape: Shape): void {
  visit(value, shape, () => {});
}

function visit(value: Value, shape: Shape, replace: (value: Value) => void): void {
  switch (shape.type) {
    case 'structure':
      if (value !== null && shape.isDocument) throw new DocumentFound();
      if (!isDict(value)) return;
      for (const [name, member] of shape.members) {
        try {
          visit(value.get(name) ?? null, member, (next) => value.set(name, next));
        } catch (error) {
          if (!(error instanceof DocumentFound)) throw error;
          throw new ShorthandError(
            `Shorthand syntax does not support document types. Use JSON input for top-level argument to specify nested parameter: ${name}`,
          );
        }
      }
      return;
    case 'list':
      if (Array.isArray(value))
        for (const [at, item] of value.entries()) visit(item, shape.member, (next) => (value[at] = next));
      else if (value !== null) replace([value]);
      return;
    case 'map':
      if (isDict(value)) for (const [key, item] of value) visit(item, shape.value, (next) => value.set(key, next));
      return;
    case 'integer':
    case 'long':
      if (value !== null) replace(toInteger(value));
      return;
    case 'float':
    case 'double':
      if (value !== null) replace(toFloat(value));
      return;
    case 'boolean': {
      if (value === null) return;
      if (typeof value !== 'string') throw new Error(`'${typeName(value)}' object has no attribute 'lower'`);
      const lower = value.toLowerCase();
      if (lower === 'true' || lower === 'false') replace(lower === 'true');
    }
  }
}

/** Python の int() */
export function toInteger(value: Value): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'string') return parseInteger(value);
  if (typeof value === 'number') return BigInt(Math.trunc(value));
  if (typeof value === 'boolean') return value ? 1n : 0n;
  throw new TypeError(
    `int() argument must be a string, a bytes-like object or a real number, not '${typeName(value)}'`,
  );
}

/** Python の float() */
export function toFloat(value: Value): number {
  if (typeof value === 'string') return parseFloatStrict(value);
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return Number(value);
  throw new TypeError(`float() argument must be a string or a real number, not '${typeName(value)}'`);
}
