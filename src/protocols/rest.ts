/** `rest-json` と `rest-xml` の共通部分。URL、ヘッダー、本文への振り分けと、応答からの読み取り */
import { CliError, Unsupported } from '../errors.ts';
import type { OperationModel, Shape } from '../model.ts';
import {
  base64Decode,
  dumps,
  isDict,
  loads,
  percentEncode,
  str,
  stringRepr,
  type Dict,
  type Value,
} from '../python.ts';
import { Instant, toUtc } from '../time.ts';
import {
  base64,
  decodeUtf8,
  expandHostPrefix,
  formatTimestamp,
  wireFloat,
  type ParseOptions,
  type TimestampFormat,
  type WireRequest,
  type WireResponse,
} from './protocol.ts';

/** 本文の書き方と読み方 */
export interface RestBody {
  serialize(params: Dict, shape: Shape): Uint8Array;
  /** 本文に入るメンバーに値が無いときの本文。null は本文を送らない */
  empty(shape: Shape): Uint8Array | null;
  contentType: string | null;
  parse(bytes: Uint8Array): Value;
  parseShape(shape: Shape, value: Value, options: ParseOptions): Value;
}

const NOTHING = new Uint8Array();
const isRaw = (shape: Shape) => shape.type === 'blob' || shape.type === 'string';
const isFloat = (shape: Shape) => shape.type === 'float' || shape.type === 'double';
const encode = (value: Value) => (value instanceof Uint8Array ? value : new TextEncoder().encode(str(value)));

const timestampFormat = (shape: Shape, fallback: TimestampFormat) =>
  (shape.model.timestampFormat?.toLowerCase() ?? fallback) as TimestampFormat;

export function serializeRest(params: Dict, operation: OperationModel, body: RestBody): WireRequest {
  const { http } = operation.data;
  const { input } = operation;
  const template = http?.requestUri ?? '/';
  const request: WireRequest = {
    method: http?.method ?? 'POST',
    path: template,
    query: null,
    headers: new Map(),
    body: NOTHING,
    hostPrefix: expandHostPrefix(params, operation),
  };
  if (!input) return request;

  const labels = new Map<string, Value>();
  const query: Dict = new Map();
  const rest: Dict = new Map();
  const { headers } = request;
  for (const [name, value] of params) {
    if (value === null) continue;
    const member = input.members.get(name)!;
    const key = member.serializedName(name);
    switch (member.model.location) {
      case 'uri':
        labels.set(key, urlValue(value, member));
        break;
      case 'querystring':
        if (isDict(value)) for (const [entry, item] of value) query.set(entry, item);
        else if (member.type === 'list') {
          query.set(
            key,
            (value as Value[]).map((item) => urlValue(item, member.member)),
          );
        } else query.set(key, urlValue(value, member));
        break;
      case 'header':
        if (member.type !== 'list' || (value as Value[]).length > 0) headers.set(key, headerValue(value, member));
        break;
      case 'headers':
        for (const [entry, item] of value as Dict) headers.set(key + entry, str(item));
        break;
      default:
        rest.set(name, value);
    }
  }
  request.path = expandUri(template, labels);
  if (query.size > 0)
    request.query = [...query].flatMap(([key, value]) =>
      (Array.isArray(value) ? value : [value]).map((item): [string, string | Uint8Array] => [
        key,
        item instanceof Uint8Array ? item : str(item),
      ]),
    );

  const { payload } = input.model;
  const target = payload === undefined ? null : input.members.get(payload)!;
  if (target && isRaw(target)) {
    request.body = encode(params.get(payload!) ?? '');
    return request;
  }
  const content = target ? (params.get(payload!) as Dict | null | undefined) : rest.size > 0 ? rest : null;
  request.body = (content != null ? body.serialize(content, target ?? input) : body.empty(input)) ?? NOTHING;
  const typed = [...headers.keys()].some((name) => name.toLowerCase() === 'content-type');
  if (body.contentType !== null && request.body.length > 0 && !typed) headers.set('Content-Type', body.contentType);
  return request;
}

function expandUri(template: string, labels: Map<string, Value>): string {
  return template.replace(/\{(.*?)\}/g, (_, label: string) => {
    const greedy = label.endsWith('+');
    const name = greedy ? label.slice(0, -1) : label;
    const value = labels.get(name);
    if (value === undefined) throw new CliError(stringRepr(name));
    return percentEncode(value instanceof Uint8Array ? value : str(value), greedy ? '/~' : undefined);
  });
}

function urlValue(value: Value, shape: Shape): Value {
  if (shape.type === 'boolean') return str(value).toLowerCase();
  if (shape.type === 'timestamp') return formatTimestamp(value, timestampFormat(shape, 'iso8601'));
  return isFloat(shape) ? str(wireFloat(value)) : value;
}

function headerValue(value: Value, shape: Shape): string {
  if (shape.type === 'timestamp') {
    // 秒より細かい部分は切り捨てる
    const { micros } = toUtc(value as string | bigint | number | Instant);
    const fraction = ((micros % 1_000_000n) + 1_000_000n) % 1_000_000n;
    return str(formatTimestamp(new Instant(micros - fraction, 0), timestampFormat(shape, 'rfc822')));
  }
  if (shape.type === 'list') {
    const { member } = shape;
    return (value as Value[])
      .filter((item) => item !== null)
      .map((item) => (member.type === 'string' ? escapeListItem(item as string) : headerValue(item, member)))
      .join(',');
  }
  if (shape.isJsonHeader) return base64(dumps(value, { separators: [',', ':'] }));
  if (shape.type === 'boolean') return str(value).toLowerCase();
  return str(isFloat(shape) ? wireFloat(value) : value);
}

const escapeListItem = (item: string) => (/[",]/.test(item) ? `"${item.replaceAll('"', '\\"')}"` : item);

/** 成功の応答と、宣言済みのエラーの応答を読む */
export function parseRest(response: WireResponse, shape: Shape | null, options: ParseOptions, body: RestBody): Dict {
  const out: Dict = new Map();
  if (!shape) return out;
  for (const [name, member] of shape.members) {
    const key = member.serializedName(name);
    if (member.model.location === 'statusCode') {
      out.set(name, body.parseShape(member, BigInt(response.status), options));
    } else if (member.model.location === 'headers') {
      out.set(name, headerMap(member.serializedName(''), response));
    } else if (member.model.location === 'header') {
      const value = response.headers.get(key.toLowerCase());
      if (value !== undefined) out.set(name, parseHeader(member, value, options, body));
    }
  }

  const { payload } = shape.model;
  if (payload === undefined) {
    const parsed = body.parseShape(shape, body.parse(response.body), options);
    if (!isDict(parsed)) throw new CliError("'NoneType' object is not iterable");
    for (const [key, value] of parsed) out.set(key, value);
    return out;
  }
  const member = shape.members.get(payload)!;
  if (member.model.eventstream) throw new Unsupported('イベントストリームの応答');
  if (!isRaw(member)) out.set(payload, body.parseShape(member, body.parse(response.body), options));
  // 流れてくる本文は、呼び出し側がファイルへ書く。応答の辞書には入れない
  else if (!response.stream) out.set(payload, decodeUtf8(response.body));
  return out;
}

function headerMap(prefix: string, response: WireResponse): Dict {
  const wanted = prefix.toLowerCase();
  return new Map(
    [...response.headers]
      .filter(([name]) => name.startsWith(wanted))
      .map(([name, value]) => [(response.headerNames.get(name) ?? name).slice(wanted.length), value]),
  );
}

function parseHeader(shape: Shape, value: string, options: ParseOptions, body: RestBody): Value {
  if (shape.isJsonHeader) return loads(decodeUtf8(base64Decode(value)));
  return body.parseShape(shape, shape.type === 'list' ? value.split(',').map((item) => item.trim()) : value, options);
}
