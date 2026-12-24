/** 通信方式ごとの直列化と解釈の共通部分 */
import { CliError, EXIT, paramValidation } from '../errors.ts';
import type { OperationModel, Shape } from '../model.ts';
import { dumps, type Dict, type Value } from '../python.ts';
import { toUtc, type Instant } from '../time.ts';

export interface WireRequest {
  method: string;
  /** エンドポイントの後ろに付ける部分 */
  path: string;
  /** null はクエリが無い。空の配列は、上流と同じく `?` だけを付ける */
  query: [string, string | Uint8Array][] | null;
  headers: Map<string, string>;
  body: Uint8Array;
  hostPrefix: string | null;
}

export interface WireResponse {
  status: number;
  /** 名前は小文字 */
  headers: Map<string, string>;
  /** 小文字の名前から、届いたままの名前を引く */
  headerNames: Map<string, string>;
  body: Uint8Array;
  /** ファイルへ書く本文。これがあるとき body は空 */
  stream?: AsyncIterable<Uint8Array>;
}

export interface ParseOptions {
  timestamp: (value: string | bigint | number) => Value;
  blob: (value: string) => Value;
}

export interface Protocol {
  serialize(params: Dict, operation: OperationModel): WireRequest;
  /** 成功の応答を出力の型として読む */
  parse(response: WireResponse, shape: Shape | null, options: ParseOptions): Dict;
  /** `Error` を持つ辞書にする */
  parseError(response: WireResponse): Dict;
  /** 宣言済みのエラーの、固有のフィールドを読む */
  parseModeledError(response: WireResponse, shape: Shape, options: ParseOptions): Dict;
}

export function expandHostPrefix(params: Dict, operation: OperationModel): string | null {
  const template = operation.data.endpoint?.hostPrefix;
  if (template === undefined) return null;
  if (!operation.input) return template;
  const labels = [...operation.input.members].filter(([, member]) => member.model.hostLabel).map(([name]) => name);
  const bad = labels.filter((name) => {
    const value = params.get(name);
    return typeof value !== 'string' || !/^[A-Za-z0-9.-]+$/.test(value);
  });
  if (bad.length > 0) {
    throw paramValidation(
      `Parameter validation failed:\nInvalid value for parameter(s): ${bad.join(', ')}. Must contain only alphanumeric characters, hyphen, or period.`,
    );
  }
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params.get(name)));
}

export type TimestampFormat = 'iso8601' | 'unixtimestamp' | 'rfc822';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatTimestamp(value: Value, format: TimestampFormat): string | bigint | number {
  const instant = toUtc(value as string | bigint | number | Instant);
  if (format === 'iso8601') return instant.utcIso();
  if (format === 'unixtimestamp') return instant.epoch();
  const micros = instant.micros;
  const date = new Date(Number((micros - (((micros % 1_000_000n) + 1_000_000n) % 1_000_000n)) / 1000n));
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${DAYS[date.getUTCDay()]}, ${pad(date.getUTCDate())} ${MONTHS[date.getUTCMonth()]} ${String(date.getUTCFullYear()).padStart(4, '0')} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} GMT`
  );
}

/** 数で表せない float は文字列で送る */
export function wireFloat(value: Value): Value {
  if (typeof value !== 'number' || Number.isFinite(value)) return value;
  return Number.isNaN(value) ? 'NaN' : value > 0 ? 'Infinity' : '-Infinity';
}

export function base64(value: Value): string {
  return Buffer.from(value as string | Uint8Array).toString('base64');
}

export function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new CliError("'utf-8' codec can't decode the response body", EXIT.general);
  }
}

export const encodeJson = (value: Value): Uint8Array => new TextEncoder().encode(dumps(value));
