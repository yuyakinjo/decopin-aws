/**
 * Python の値と標準ライブラリのうち、出力に表れる部分だけの写し。
 *
 * 値の対応: int → bigint、float → number、dict → Map、bytes → Uint8Array。
 * int と float を分けるのは、`1` と `1.0` で出力が変わるため。
 * dict に Map を使うのは、数字だけのキーでも挿入順を保つため。
 */
import { Instant } from './time.ts';

export type Dict = Map<string, Value>;
export type Value = null | boolean | bigint | number | string | Uint8Array | Instant | Value[] | Dict;

export function isDict(value: unknown): value is Dict {
  return value instanceof Map;
}

/** 例外の種類を区別しないと文面が決まらない場所で使う */
export class ValueError extends Error {}

export class JSONDecodeError extends ValueError {
  constructor(reason: string, document: string, position: number) {
    const before = document.slice(0, position);
    const line = before.split('\n').length;
    const column = position - before.lastIndexOf('\n');
    super(`${reason}: line ${line} column ${column} (char ${position})`);
  }
}

const NUMBER = /(-?(?:0|[1-9][0-9]*))(\.[0-9]+)?([eE][-+]?[0-9]+)?/y;
const ESCAPES: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

/** json.loads */
export function loads(text: string): Value {
  if (text.startsWith('\ufeff')) throw new JSONDecodeError('Unexpected UTF-8 BOM (decode using utf-8-sig)', text, 0);
  let at = 0;
  const fail = (reason: string, position: number): never => {
    throw new JSONDecodeError(reason, text, position);
  };
  const space = () => {
    while (at < text.length && ' \t\n\r'.includes(text[at]!)) at++;
  };
  const string = (): string => {
    // at は開始の引用符の次
    const begin = at - 1;
    let out = '';
    for (;;) {
      let next = at;
      while (next < text.length) {
        const code = text.charCodeAt(next);
        if (code === 34 || code === 92) break;
        if (code <= 0x1f) fail('Invalid control character at', next);
        next++;
      }
      if (next >= text.length) fail('Unterminated string starting at', begin);
      out += text.slice(at, next);
      at = next + 1;
      if (text[next] === '"') return out;
      if (at >= text.length) fail('Unterminated string starting at', begin);
      const escaped = text[at]!;
      if (escaped !== 'u') {
        const plain = ESCAPES[escaped];
        if (plain === undefined) fail('Invalid \\escape', at - 1);
        out += plain;
        at++;
        continue;
      }
      const digits = text.slice(at + 1, at + 5);
      if (at + 5 >= text.length || !/^[0-9a-fA-F]{4}$/.test(digits)) fail('Invalid \\uXXXX escape', at);
      out += String.fromCharCode(Number.parseInt(digits, 16));
      at += 5;
    }
  };
  const value = (): Value => {
    const start = at;
    const head = text[at];
    if (head === '"') {
      at++;
      return string();
    }
    if (head === '{') {
      at++;
      const out: Dict = new Map();
      space();
      if (text[at] === '}') {
        at++;
        return out;
      }
      for (;;) {
        if (text[at] !== '"') fail('Expecting property name enclosed in double quotes', at);
        at++;
        const key = string();
        space();
        if (text[at] !== ':') fail("Expecting ':' delimiter", at);
        at++;
        space();
        out.set(key, value());
        space();
        if (text[at] === '}') {
          at++;
          return out;
        }
        if (text[at] !== ',') fail("Expecting ',' delimiter", at);
        const comma = at++;
        space();
        if (text[at] === '}') fail('Illegal trailing comma before end of object', comma);
      }
    }
    if (head === '[') {
      at++;
      const out: Value[] = [];
      space();
      if (text[at] === ']') {
        at++;
        return out;
      }
      for (;;) {
        out.push(value());
        space();
        if (text[at] === ']') {
          at++;
          return out;
        }
        if (text[at] !== ',') fail("Expecting ',' delimiter", at);
        const comma = at++;
        space();
        if (text[at] === ']') fail('Illegal trailing comma before end of array', comma);
      }
    }
    for (const [word, constant] of CONSTANTS) {
      if (text.startsWith(word, at)) {
        at += word.length;
        return constant;
      }
    }
    NUMBER.lastIndex = at;
    const found = NUMBER.exec(text);
    if (!found) return fail('Expecting value', start);
    at = NUMBER.lastIndex;
    return found[2] === undefined && found[3] === undefined ? BigInt(found[1]!) : Number(found[0]);
  };
  space();
  const result = value();
  space();
  if (at !== text.length) fail('Extra data', at);
  return result;
}

const CONSTANTS: [string, Value][] = [
  ['null', null],
  ['true', true],
  ['false', false],
  ['NaN', Number.NaN],
  ['Infinity', Number.POSITIVE_INFINITY],
  ['-Infinity', Number.NEGATIVE_INFINITY],
];

export interface DumpOptions {
  indent?: number;
  /** 既定は [", ", ": "]。indent があるときは [",", ": "] */
  separators?: [string, string];
  /** 既定は true (Python と同じ) */
  ascii?: boolean;
  /** JSON にできない値の変換。無ければ TypeError */
  fallback?: (value: Uint8Array | Instant) => Value;
}

/** json.dumps */
export function dumps(value: Value, options: DumpOptions = {}): string {
  const { indent } = options;
  const [comma, colon] = options.separators ?? [indent === undefined ? ', ' : ',', ': '];
  const write = (item: Value, depth: number): string => {
    if (item === null) return 'null';
    if (typeof item === 'boolean' || typeof item === 'bigint') return String(item);
    if (typeof item === 'number') {
      if (Number.isNaN(item)) return 'NaN';
      if (!Number.isFinite(item)) return item > 0 ? 'Infinity' : '-Infinity';
      return floatRepr(item);
    }
    if (typeof item === 'string') return quote(item, options.ascii ?? true);
    if (item instanceof Uint8Array || item instanceof Instant) {
      if (options.fallback) return write(options.fallback(item), depth);
      throw new TypeError(`Object of type ${item instanceof Instant ? 'datetime' : 'bytes'} is not JSON serializable`);
    }
    const [open, close] = isDict(item) ? '{}' : '[]';
    const parts = isDict(item)
      ? [...item].map(([key, child]) => quote(key, options.ascii ?? true) + colon + write(child, depth + 1))
      : item.map((child) => write(child, depth + 1));
    if (parts.length === 0) return `${open}${close}`;
    if (indent === undefined) return open + parts.join(comma) + close;
    const pad = `\n${' '.repeat(indent * (depth + 1))}`;
    return `${open}${pad}${parts.join(comma + pad)}\n${' '.repeat(indent * depth)}${close}`;
  };
  return write(value, 0);
}

const SHORT: Record<string, string> = {
  '"': '\\"',
  '\\': '\\\\',
  '\n': '\\n',
  '\r': '\\r',
  '\t': '\\t',
  '\f': '\\f',
  '\b': '\\b',
};

export function quote(text: string, ascii: boolean): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を逃がすのが目的
  const pattern = ascii ? /["\\]|[^ -~]/g : /["\\\u0000-\u001f]/g;
  return `"${text.replace(pattern, (c) => SHORT[c] ?? `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}"`;
}

/** repr(float) */
export function floatRepr(value: number): string {
  if (Number.isNaN(value)) return 'nan';
  if (!Number.isFinite(value)) return value > 0 ? 'inf' : '-inf';
  if (Object.is(value, -0)) return '-0.0';
  if (value === 0) return '0.0';
  const [mantissa, power] = value.toExponential().split('e') as [string, string];
  const exponent = Number(power);
  if (exponent < -4 || exponent >= 16) {
    return `${mantissa}e${exponent < 0 ? '-' : '+'}${String(Math.abs(exponent)).padStart(2, '0')}`;
  }
  const digits = mantissa.replace('-', '').replace('.', '');
  const sign = value < 0 ? '-' : '';
  if (exponent < 0) return `${sign}0.${'0'.repeat(-exponent - 1)}${digits}`;
  const whole = digits.slice(0, exponent + 1).padEnd(exponent + 1, '0');
  return `${sign}${whole}.${digits.slice(exponent + 1) || '0'}`;
}

/** repr(str) */
export function stringRepr(text: string): string {
  const mark = text.includes("'") && !text.includes('"') ? '"' : "'";
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (char === mark || char === '\\') out += `\\${char}`;
    else if (char === '\n') out += '\\n';
    else if (char === '\r') out += '\\r';
    else if (char === '\t') out += '\\t';
    else if (char !== ' ' && /[\p{C}\p{Z}]/u.test(char)) {
      if (code <= 0xff) out += `\\x${code.toString(16).padStart(2, '0')}`;
      else if (code <= 0xffff) out += `\\u${code.toString(16).padStart(4, '0')}`;
      else out += `\\U${code.toString(16).padStart(8, '0')}`;
    } else out += char;
  }
  return mark + out + mark;
}

function bytesRepr(bytes: Uint8Array): string {
  let out = '';
  const mark = bytes.includes(39) && !bytes.includes(34) ? '"' : "'";
  for (const byte of bytes) {
    const char = String.fromCharCode(byte);
    if (char === mark || char === '\\') out += `\\${char}`;
    else if (char === '\n') out += '\\n';
    else if (char === '\r') out += '\\r';
    else if (char === '\t') out += '\\t';
    else if (byte < 32 || byte > 126) out += `\\x${byte.toString(16).padStart(2, '0')}`;
    else out += char;
  }
  return `b${mark}${out}${mark}`;
}

/** repr() */
export function repr(value: Value): string {
  if (value === null) return 'None';
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'number') return floatRepr(value);
  if (typeof value === 'string') return stringRepr(value);
  if (value instanceof Uint8Array) return bytesRepr(value);
  if (value instanceof Instant) return `datetime.datetime(${value.isoformat()})`;
  if (isDict(value)) return `{${[...value].map(([k, v]) => `${stringRepr(k)}: ${repr(v)}`).join(', ')}}`;
  return `[${value.map(repr).join(', ')}]`;
}

/** str() */
export function str(value: Value): string {
  if (typeof value === 'string') return value;
  if (value instanceof Instant) return value.isoformat(' ');
  return repr(value);
}

/** type(value).__name__ */
export function typeName(value: Value): string {
  if (value === null) return 'NoneType';
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'bigint') return 'int';
  if (typeof value === 'number') return 'float';
  if (typeof value === 'string') return 'str';
  if (value instanceof Uint8Array) return 'bytes';
  if (value instanceof Instant) return 'datetime';
  return isDict(value) ? 'dict' : 'list';
}

/** str(type(value)) */
export function typeRepr(value: Value): string {
  const name = typeName(value);
  return `<class '${name === 'datetime' ? 'datetime.datetime' : name}'>`;
}

/** `==`。int と float と bool は値で比べる */
export function equals(a: Value, b: Value): boolean {
  const numeric = (v: Value) => typeof v === 'bigint' || typeof v === 'number' || typeof v === 'boolean';
  // biome-ignore lint/suspicious/noDoubleEquals: bigint と number を値で比べる
  if (numeric(a) && numeric(b))
    return (typeof a === 'boolean' ? BigInt(a) : a)! == (typeof b === 'boolean' ? BigInt(b) : b)!;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => equals(v, b[i]!));
  if (isDict(a) && isDict(b)) {
    return a.size === b.size && [...a].every(([k, v]) => b.has(k) && equals(v, b.get(k)!));
  }
  if (a instanceof Uint8Array && b instanceof Uint8Array) return Buffer.compare(a, b) === 0;
  if (a instanceof Instant && b instanceof Instant) return a.micros === b.micros;
  return a === b;
}

/** 文字列の大小。Python はコードポイント、JS は UTF-16 の単位で比べる */
export function compareStrings(a: string, b: string): number {
  if (a === b) return 0;
  const left = [...a];
  const right = [...b];
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const difference = left[i]!.codePointAt(0)! - right[i]!.codePointAt(0)!;
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
}

/** len(str) */
export function length(text: string): number {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

/** int(str)。前後の空白と `_` の区切りを許す */
export function parseInteger(text: string): bigint {
  const trimmed = text.trim();
  if (!/^[+-]?[0-9]+(_[0-9]+)*$/.test(trimmed)) {
    throw new ValueError(`invalid literal for int() with base 10: ${stringRepr(text)}`);
  }
  const digits = trimmed.replace(/_/g, '').replace(/^\+/, '');
  return digits.startsWith('-') ? -BigInt(digits.slice(1)) : BigInt(digits);
}

/** float(str) */
export function parseFloatStrict(text: string): number {
  const trimmed = text.trim();
  const special = /^([+-]?)(inf|infinity|nan)$/i.exec(trimmed);
  if (special) {
    if (special[2]!.toLowerCase() === 'nan') return Number.NaN;
    return special[1] === '-' ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  }
  if (!/^[+-]?([0-9]+(_[0-9]+)*\.?([0-9]+(_[0-9]+)*)?|\.[0-9]+(_[0-9]+)*)([eE][+-]?[0-9]+(_[0-9]+)*)?$/.test(trimmed)) {
    throw new ValueError(`could not convert string to float: ${stringRepr(text)}`);
  }
  return Number(trimmed.replace(/_/g, ''));
}

/** shlex.split (POSIX) */
export function shellSplit(text: string): string[] {
  const out: string[] = [];
  let token: string | null = null;
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (/[ \t\r\n]/.test(c)) {
      if (token !== null) out.push(token);
      token = null;
      i++;
    } else if (c === "'" || c === '"') {
      token ??= '';
      i++;
      for (;;) {
        if (i >= text.length) throw new ValueError('No closing quotation');
        const inner = text[i]!;
        if (inner === c) break;
        if (c === '"' && inner === '\\') {
          const next = text[i + 1];
          if (next === undefined) throw new ValueError('No escaped character');
          token += next === '"' || next === '\\' ? next : `\\${next}`;
          i += 2;
        } else {
          token += inner;
          i++;
        }
      }
      i++;
    } else if (c === '\\') {
      if (i + 1 >= text.length) throw new ValueError('No escaped character');
      token = (token ?? '') + text[i + 1]!;
      i += 2;
    } else {
      token = (token ?? '') + c;
      i++;
    }
  }
  if (token !== null) out.push(token);
  return out;
}

/** difflib.get_close_matches */
export function closeMatches(word: string, candidates: Iterable<string>, limit: number, cutoff: number): string[] {
  const scored: [number, string][] = [];
  for (const candidate of candidates) {
    // SequenceMatcher の seq2 が word、seq1 が候補
    const score = similarity([...candidate], [...word]);
    if (score >= cutoff) scored.push([score, candidate]);
  }
  scored.sort((a, b) => b[0] - a[0] || compareStrings(b[1], a[1]));
  return scored.slice(0, limit).map(([, candidate]) => candidate);
}

function similarity(a: string[], b: string[]): number {
  if (a.length + b.length === 0) return 1;
  const match = (alo: number, ahi: number, blo: number, bhi: number): number => {
    let best = 0;
    let bestA = alo;
    let bestB = blo;
    let previous = new Map<number, number>();
    for (let i = alo; i < ahi; i++) {
      const current = new Map<number, number>();
      for (let j = blo; j < bhi; j++) {
        if (a[i] !== b[j]) continue;
        const run = (previous.get(j - 1) ?? 0) + 1;
        current.set(j, run);
        if (run > best) {
          best = run;
          bestA = i - run + 1;
          bestB = j - run + 1;
        }
      }
      previous = current;
    }
    if (best === 0) return 0;
    return best + match(alo, bestA, blo, bestB) + match(bestA + best, ahi, bestB + best, bhi);
  };
  return (2 * match(0, a.length, 0, b.length)) / (a.length + b.length);
}

/** urllib.parse.quote */
export function percentEncode(text: string | Uint8Array, safe = '-._~'): string {
  const bytes = typeof text === 'string' ? new TextEncoder().encode(text) : text;
  let out = '';
  for (const byte of bytes) {
    const char = String.fromCharCode(byte);
    // quote() は safe に関係なく英数字と `_.-~` を残す
    out +=
      /[A-Za-z0-9_.\-~]/.test(char) || (byte < 128 && safe.includes(char))
        ? char
        : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

/** base64.b64decode の緩い読み方。余分な文字は飛ばし、詰め文字がそろった所で終わる */
export function base64Decode(text: string): Uint8Array {
  const kept: string[] = [];
  let pads = 0;
  for (const char of text) {
    const position = kept.length % 4;
    if (char === '=') {
      if (position >= 2 && position + ++pads >= 4) return new Uint8Array(Buffer.from(kept.join(''), 'base64'));
    } else if (/[A-Za-z0-9+/]/.test(char)) {
      kept.push(char);
      pads = 0;
    }
  }
  if (kept.length % 4 === 1) {
    throw new ValueError(
      `Invalid base64-encoded string: number of data characters (${kept.length}) cannot be 1 more than a multiple of 4`,
    );
  }
  if (kept.length % 4 !== 0) throw new ValueError('Incorrect padding');
  return new Uint8Array(Buffer.from(kept.join(''), 'base64'));
}

/** Python の真偽 */
export function truthy(value: Value | undefined): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'object') {
    if (value instanceof Map) return value.size > 0;
    return Array.isArray(value) || value instanceof Uint8Array ? value.length > 0 : true;
  }
  return Boolean(value);
}
