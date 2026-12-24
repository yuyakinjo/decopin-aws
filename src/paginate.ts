/** 複数のページにわたる呼び出し (botocore/paginate.py) */
import type { PaginatorConfig } from './data.ts';
import { CliError } from './errors.ts';
import { compile, isSettable, type Query } from './jmespath.ts';
import {
  base64Decode,
  dumps,
  equals,
  isDict,
  length,
  loads,
  str,
  truthy,
  typeName,
  ValueError,
  type Dict,
  type Value,
} from './python.ts';

export interface PageOptions {
  startingToken: string | null;
  pageSize: Value;
  maxItems: number | null;
}

const list = (value: string | string[] | undefined): string[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

/** `a.b` の形の式で値を書き込む */
export function setPath(target: Dict, expression: string, value: Value): void {
  if (!isSettable(expression))
    throw new CliError(`Invalid expression ${expression}: Only dotted lookups are supported.`);
  const parts = expression.split('.');
  let current = target;
  for (const part of parts.slice(0, -1)) {
    if (!current.has(part)) current.set(part, new Map());
    current = current.get(part) as Dict;
  }
  current.set(parts.at(-1)!, value);
}

function merge(target: Dict, source: Dict): void {
  for (const [key, value] of source) {
    const existing = target.get(key);
    if (isDict(value) && isDict(existing)) merge(existing, value);
    else target.set(key, value);
  }
}

const badToken = (value: Value) => new CliError(`Bad starting token: ${str(value)}`);

export class Pages implements AsyncIterable<Dict> {
  readonly resultKeys: Query[];
  /** 最初のページから取る、ページごとに足し合わせない値 */
  fixedPart: Dict = new Map();
  resumeToken: string | null = null;
  private readonly inputTokens: string[];
  private readonly outputTokens: Query[];
  private readonly moreResults: Query | null;
  private readonly fixedKeys: Query[];

  constructor(
    private readonly fetch: (params: Dict) => Promise<Dict>,
    private readonly config: PaginatorConfig,
    private readonly params: Dict,
    private readonly options: PageOptions,
  ) {
    this.inputTokens = list(config.input_token);
    this.outputTokens = list(config.output_token).map(compile);
    this.moreResults = config.more_results === undefined ? null : compile(config.more_results);
    this.resultKeys = list(config.result_key).map(compile);
    this.fixedKeys = (config.non_aggregate_keys ?? []).map(compile);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<Dict> {
    const { maxItems, pageSize, startingToken } = this.options;
    const params: Dict = new Map(this.params);
    const start = startingToken === null ? null : this.parseStartingToken(startingToken);
    let nextToken: Dict = start?.token ?? new Map(this.inputTokens.map((key) => [key, null]));
    if (start) inject(params, start.token);
    if (pageSize !== null) params.set(this.config.limit_key!, pageSize);
    const primary = this.resultKeys[0]!;
    let previous: Dict | null = null;
    let total = 0;
    let skipped = 0;
    for (let first = true; ; first = false) {
      const page = await this.fetch(params);
      if (first) {
        if (start) {
          skipped = start.index;
          this.skipAlreadySeen(page, primary, start.index);
        }
        this.fixedPart = new Map();
        for (const key of this.fixedKeys) setPath(this.fixedPart, key.text, key.search(page));
      } else skipped = 0;

      const count = size(primary.search(page));
      const excess = maxItems === null ? 0 : total + count - maxItems;
      if (excess > 0) {
        const items = primary.search(page) ?? [];
        const keep = size(items) - excess;
        setPath(page, primary.text, slice(items, 0, keep));
        nextToken.set('boto_truncate_amount', BigInt(keep + skipped));
        this.saveToken(nextToken);
        yield page;
        return;
      }
      yield page;
      total += count;
      nextToken = this.nextToken(page);
      if ([...nextToken.values()].every((value) => value === null)) return;
      if (maxItems !== null && total === maxItems) {
        this.saveToken(nextToken);
        return;
      }
      if (previous && equals(previous, nextToken)) {
        throw new CliError(`Error during pagination: The same next token was received twice: ${str(nextToken)}`);
      }
      inject(params, nextToken);
      previous = nextToken;
    }
  }

  /** 全ページを 1 つの応答にまとめる */
  async full(): Promise<Dict> {
    const complete: Dict = new Map();
    for await (const page of this) {
      for (const key of this.resultKeys) {
        const value = key.search(page);
        if (value === null) continue;
        const existing = key.search(complete);
        if (existing === null) setPath(complete, key.text, Array.isArray(value) ? [...value] : value);
        else if (Array.isArray(value)) for (const item of value) (existing as Value[]).push(item);
        else if (['bigint', 'number', 'string'].includes(typeof value))
          setPath(complete, key.text, add(existing, value));
      }
    }
    merge(complete, this.fixedPart);
    if (this.resumeToken !== null) complete.set('NextToken', this.resumeToken);
    return complete;
  }

  private nextToken(page: Dict): Dict {
    if (this.moreResults && !truthy(this.moreResults.search(page))) return new Map();
    return new Map(
      this.inputTokens.slice(0, this.outputTokens.length).map((key, at) => {
        const value = this.outputTokens[at]!.search(page);
        return [key, truthy(value) ? value : null];
      }),
    );
  }

  private saveToken(token: Dict): void {
    const expected = [
      ...this.inputTokens,
      ...(token.has('boto_truncate_amount') ? ['boto_truncate_amount'] : []),
    ].sort();
    if (!Bun.deepEquals([...token.keys()].sort(), expected)) throw badToken(token);
    this.resumeToken = Buffer.from(dumps(encodeToken(token))).toString('base64');
  }

  private skipAlreadySeen(page: Dict, primary: Query, index: number): void {
    const items = primary.search(page);
    setPath(page, primary.text, Array.isArray(items) || typeof items === 'string' ? slice(items, index) : null);
    for (const key of this.resultKeys.slice(1)) {
      const sample = key.search(page);
      const empty = Array.isArray(sample)
        ? []
        : typeof sample === 'string'
          ? ''
          : ['bigint', 'number', 'boolean'].includes(typeof sample)
            ? sample
            : null;
      setPath(page, key.text, empty);
    }
  }

  private parseStartingToken(text: string): { token: Dict; index: number } {
    let decoded: Value;
    try {
      decoded = loads(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(base64Decode(text)));
    } catch (error) {
      if (error instanceof ValueError || error instanceof TypeError) return this.parseOldToken(text);
      throw error;
    }
    if (Array.isArray(decoded)) return this.parseOldToken(text);
    if (!isDict(decoded)) throw new CliError(`'${typeName(decoded)}' object has no attribute 'pop'`);
    const index = decoded.get('boto_truncate_amount') ?? 0n;
    decoded.delete('boto_truncate_amount');
    const paths = decoded.get('boto_encoded_keys');
    decoded.delete('boto_encoded_keys');
    for (const path of (paths ?? []) as Value[][]) decodeAt(decoded, path);
    return { token: decoded, index: Number(index) };
  }

  /** `トークン___位置` という古い書き方 */
  private parseOldToken(text: string): { token: Dict; index: number } {
    let parts = text.split('___');
    let index = 0;
    if (parts.length === this.inputTokens.length + 1) {
      const last = parts.pop()!;
      if (/^\s*[+-]?\d+\s*$/.test(last)) index = Number(last);
      else parts = [text];
    }
    if (parts.length > this.inputTokens.length) throw badToken(text);
    return {
      token: new Map(
        this.inputTokens.map((key, at) => [key, parts[at] === undefined || parts[at] === 'None' ? null : parts[at]!]),
      ),
      index,
    };
  }
}

/** bytes は base64 にして、その場所を書き残す */
function encodeToken(token: Dict): Dict {
  const paths: Value[] = [];
  const encode = (value: Value, path: Value[]): Value => {
    if (value instanceof Uint8Array) {
      paths.push(path);
      return Buffer.from(value).toString('base64');
    }
    if (Array.isArray(value)) return value.map((item, at) => encode(item, [...path, BigInt(at)]));
    return isDict(value) ? new Map([...value].map(([key, item]) => [key, encode(item, [...path, key])])) : value;
  };
  const encoded = encode(token, []) as Dict;
  return paths.length > 0 ? encoded.set('boto_encoded_keys', paths) : encoded;
}

function decodeAt(token: Dict, path: Value[]): void {
  let container: Value = token;
  const child = (from: Value, step: Value): Value =>
    isDict(from) ? from.get(step as string)! : (from as Value[])[Number(step)]!;
  for (const step of path.slice(0, -1)) container = child(container, step);
  const last = path.at(-1)!;
  const bytes = base64Decode(child(container, last) as string);
  if (isDict(container)) container.set(last as string, bytes);
  else (container as Value[])[Number(last)] = bytes;
}

function inject(params: Dict, token: Dict): void {
  for (const [name, value] of token) {
    if (value !== null && value !== 'None') params.set(name, value);
    else params.delete(name);
  }
}

function size(value: Value): number {
  if (value === null) return 0;
  if (Array.isArray(value)) return value.length;
  if (isDict(value)) return value.size;
  if (typeof value === 'string') return length(value);
  throw new CliError(`object of type '${typeName(value)}' has no len()`);
}

function slice(value: Value, from: number, to?: number): Value {
  return typeof value === 'string' ? [...value].slice(from, to).join('') : (value as Value[]).slice(from, to);
}

function add(a: Value, b: Value): Value {
  if (typeof a === 'bigint' && typeof b === 'bigint') return a + b;
  if (typeof a === 'string' && typeof b === 'string') return a + b;
  return Number(a) + Number(b);
}
