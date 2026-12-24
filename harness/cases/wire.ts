import { crc32 } from 'node:zlib';
import type { Operation, Ref, Resolved, ServiceModel } from './model.ts';
import { TIME_ISO, type Tree, type Value } from './values.ts';

/** スタブがそのまま返す応答。JSON は構造、XML は文字列、CBOR などは base64 で持つ。 */
export interface Response {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
  bodyBase64?: string;
}

const REQUEST_ID = '00000000-0000-4000-8000-000000000000';
const HTTP_DATE = 'Fri, 02 Jan 2026 03:04:05 GMT';
const base64 = (data: string | Uint8Array): string => Buffer.from(data as string).toString('base64');
const isTree = (v: unknown): v is Tree => typeof v === 'object' && v !== null && !Array.isArray(v);

// ---- JSON ----

function json(model: ServiceModel, ref: Ref, value: Value): unknown {
  const s = model.resolve(ref);
  if (s.document || value === null) return value;
  if (s.type === 'structure') {
    return Object.fromEntries(Object.entries(value as Tree).map(([k, v]) => {
      const member = model.resolve(s.members![k]!);
      return [member.locationName ?? k, json(model, s.members![k]!, v)];
    }));
  }
  if (s.type === 'list') return (value as Value[]).map((v) => json(model, s.member!, v));
  if (s.type === 'map') return Object.fromEntries(Object.entries(value as Tree).map(([k, v]) => [k, json(model, s.value!, v)]));
  if (s.type === 'timestamp') return timestamp(s, value, 'unixTimestamp');
  return value;
}

function timestamp(s: Resolved, value: Value, fallback: string): Value {
  const format = s.timestampFormat ?? fallback;
  return format === 'iso8601' ? TIME_ISO : format === 'rfc822' ? HTTP_DATE : value;
}

// ---- XML ----

const escape = (s: string): string =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const element = (tag: string, inner: string, attributes = ''): string => `<${tag}${attributes}>${inner}</${tag}>`;

/** 1 つのメンバーを要素にする。flattened のリストと map は、包む要素が無く、項目が並ぶ。 */
function xmlMember(model: ServiceModel, ref: Ref, name: string, value: Value): string {
  const s = model.resolve(ref);
  const tag = s.locationName ?? name;
  if (s.type === 'list') {
    const item = model.resolve(s.member!);
    if (s.flattened)
      return (value as Value[]).map((v) => xmlNode(model, s.member!, item.locationName ?? tag, v)).join('');
    return element(tag, (value as Value[]).map((v) => xmlNode(model, s.member!, item.locationName ?? 'member', v)).join(''));
  }
  if (s.type === 'map') {
    const entry = (k: string, v: Value) =>
      xmlNode(model, s.key!, model.resolve(s.key!).locationName ?? 'key', k)
      + xmlNode(model, s.value!, model.resolve(s.value!).locationName ?? 'value', v);
    const entries = Object.entries(value as Tree).map(([k, v]) => entry(k, v));
    return s.flattened ? entries.map((e) => element(tag, e)).join('') : element(tag, entries.map((e) => element('entry', e)).join(''));
  }
  return xmlNode(model, ref, tag, value);
}

function xmlNode(model: ServiceModel, ref: Ref, tag: string, value: Value): string {
  const s = model.resolve(ref);
  if (s.type === 'structure') {
    const [attributes, inner] = xmlMembers(model, s, value as Tree);
    return element(tag, inner, attributes);
  }
  if (s.type === 'list' || s.type === 'map') return xmlMember(model, { ...ref, locationName: tag }, tag, value);
  if (s.type === 'timestamp') return element(tag, String(timestamp(s, value, 'iso8601')));
  return element(tag, escape(String(value)));
}

function xmlMembers(model: ServiceModel, s: Resolved, value: Tree): [attributes: string, inner: string] {
  let attributes = '';
  let inner = '';
  const names = Object.keys(value).map((k) => [k, model.resolve(s.members![k]!)] as const);
  for (const [k, v] of Object.entries(value)) {
    const member = model.resolve(s.members![k]!);
    // 廃止された単数形のメンバーが、リストと同じ要素名を使うことがある。要素が 2 つ以上あると aws は読めない
    if (member.type === 'list' && names.some(([n, m]) => n !== k && m.type !== 'list' && (m.locationName ?? n) === (member.locationName ?? k))) continue;
    if (member.xmlAttribute) {
      const name = member.locationName ?? k;
      const prefix = name.includes(':') ? name.split(':')[0] : undefined;
      if (prefix) attributes += ` xmlns:${prefix}="http://www.w3.org/2001/XMLSchema-instance"`;
      attributes += ` ${name}="${escape(String(v))}"`;
    } else inner += xmlMember(model, s.members![k]!, k, v);
  }
  return [attributes, inner];
}

// ---- CBOR ----

function head(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 0x100) return Buffer.from([(major << 5) | 24, n]);
  const b = Buffer.alloc(n < 0x10000 ? 3 : 5);
  b[0] = (major << 5) | (n < 0x10000 ? 25 : 26);
  if (n < 0x10000) b.writeUInt16BE(n, 1);
  else b.writeUInt32BE(n, 1);
  return b;
}
const cborText = (s: string): Buffer => Buffer.concat([head(3, Buffer.byteLength(s)), Buffer.from(s)]);
const cborMap = (entries: [string, Buffer][]): Buffer =>
  Buffer.concat([head(5, entries.length), ...entries.flatMap(([k, v]) => [cborText(k), v])]);
function cborDouble(n: number): Buffer {
  const b = Buffer.alloc(9);
  b[0] = 0xfb;
  b.writeDoubleBE(n, 1);
  return b;
}

function cbor(model: ServiceModel, ref: Ref, value: Value): Buffer {
  const s = model.resolve(ref);
  switch (s.type) {
    case 'structure': return cborMap(Object.entries(value as Tree).map(([k, v]) => [k, cbor(model, s.members![k]!, v)]));
    case 'map': return cborMap(Object.entries(value as Tree).map(([k, v]) => [k, cbor(model, s.value!, v)]));
    case 'list': return Buffer.concat([head(4, (value as Value[]).length), ...(value as Value[]).map((v) => cbor(model, s.member!, v))]);
    case 'timestamp': return Buffer.concat([head(6, 1), cborDouble(value as number)]);
    case 'integer':
    case 'long': return (value as number) < 0 ? head(1, -1 - (value as number)) : head(0, value as number);
    case 'float':
    case 'double': return cborDouble(value as number);
    case 'boolean': return Buffer.from([value ? 0xf5 : 0xf4]);
    case 'blob': {
      const data = Buffer.from(value as string, 'base64');
      return Buffer.concat([head(2, data.length), data]);
    }
    default: return cborText(String(value));
  }
}

// ---- イベントストリーム ----

function frame(headers: Record<string, string>, payload: Buffer): Buffer {
  const head = Buffer.concat(Object.entries(headers).map(([k, v]) => {
    const size = Buffer.alloc(2);
    size.writeUInt16BE(Buffer.byteLength(v));
    return Buffer.concat([Buffer.from([Buffer.byteLength(k)]), Buffer.from(k), Buffer.from([7]), size, Buffer.from(v)]);
  }));
  const prelude = Buffer.alloc(12);
  prelude.writeUInt32BE(16 + head.length + payload.length, 0);
  prelude.writeUInt32BE(head.length, 4);
  prelude.writeUInt32BE(crc32(prelude.subarray(0, 8)), 8);
  const body = Buffer.concat([prelude, head, payload]);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc32(body));
  return Buffer.concat([body, sum]);
}

/** 全ての種類のイベントを 1 つずつ流す。 */
export function eventStream(model: ServiceModel, protocol: string, ref: Ref, events: Tree, initial?: Buffer): Buffer {
  const s = model.resolve(ref);
  const frames = Object.entries(events).map(([name, value]) => {
    const event = model.resolve(s.members![name]!);
    const payload = Object.entries(event.members ?? {}).find(([, m]) => m.eventpayload);
    const body = payload ? { ref: payload[1], value: (value as Tree)[payload[0]]! } : { ref: s.members![name]!, value };
    const target = model.resolve(body.ref);
    const data = body.value === undefined ? Buffer.alloc(0)
      : target.type === 'blob' ? Buffer.from(body.value as string, 'base64')
      : target.type === 'string' ? Buffer.from(body.value as string)
      : protocol === 'rest-xml' ? Buffer.from(xmlNode(model, body.ref, target.locationName ?? target.name ?? name, body.value))
      : protocol === 'smithy-rpc-v2-cbor' ? cbor(model, body.ref, body.value)
      : Buffer.from(JSON.stringify(json(model, body.ref, body.value)));
    return frame({ ':message-type': 'event', ':event-type': name }, data);
  });
  if (initial) frames.unshift(frame({ ':message-type': 'event', ':event-type': 'initial-response' }, initial));
  return Buffer.concat(frames);
}

// ---- 応答全体 ----

const CONTENT_TYPE: Record<string, string> = {
  'json': 'application/x-amz-json-1.1',
  'rest-json': 'application/json',
  'query': 'text/xml',
  'ec2': 'text/xml;charset=UTF-8',
  'rest-xml': 'application/xml',
  'smithy-rpc-v2-cbor': 'application/cbor',
};
const requestIdHeader = (protocol: string) => (protocol === 'rest-xml' ? 'x-amz-request-id' : 'x-amzn-requestid');

function headersOf(model: ServiceModel, s: Resolved, value: Tree): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    const m = model.resolve(s.members![k]!);
    if (m.location === 'headers')
      for (const [name, text] of Object.entries(v as Tree)) out[`${m.locationName ?? ''}${name}`.toLowerCase()] = String(text);
    if (m.location !== 'header') continue;
    const text = (item: Value, type: Resolved): string =>
      type.type === 'timestamp' ? String(timestamp(type, item, 'rfc822')) : String(item);
    out[(m.locationName ?? k).toLowerCase()] = m.jsonvalue ? base64(JSON.stringify(v))
      : m.type === 'list' ? (v as Value[]).map((i) => text(i, model.resolve(m.member!))).join(',')
      : text(v, m);
  }
  return out;
}

export function success(model: ServiceModel, protocol: string, op: Operation, value: Tree): Response {
  const type = CONTENT_TYPE[protocol];
  if (!type) throw new Error(`知らないプロトコルです: ${protocol}`);
  const out: Response = {
    status: op.http?.responseCode ?? 200,
    headers: { 'content-type': type, [requestIdHeader(protocol)]: REQUEST_ID },
  };
  const s = op.output && model.resolve(op.output);
  const stream = s && Object.entries(s.members ?? {}).find(([, m]) => model.resolve(m).eventstream);

  if (protocol === 'query' || protocol === 'ec2') {
    const inner = s ? xmlMembers(model, s, value)[1] : '';
    out.body = protocol === 'ec2'
      ? element(`${op.name}Response`, `${element('requestId', REQUEST_ID)}${inner}`)
      : element(`${op.name}Response`, `${s?.resultWrapper ? element(s.resultWrapper, inner) : inner}${
        element('ResponseMetadata', element('RequestId', REQUEST_ID))}`);
    return out;
  }
  if (protocol === 'json' || protocol === 'smithy-rpc-v2-cbor') {
    if (protocol === 'smithy-rpc-v2-cbor') out.headers!['smithy-protocol'] = 'rpc-v2-cbor';
    const rest = stream ? Object.fromEntries(Object.entries(value).filter(([k]) => k !== stream[0])) : value;
    const encode = () => (!op.output ? {} : json(model, op.output, rest));
    const binary = () => (!op.output ? cborMap([]) : cbor(model, op.output, rest));
    if (stream) {
      out.headers!['content-type'] = 'application/vnd.amazon.eventstream';
      const initial = protocol === 'json' ? Buffer.from(JSON.stringify(encode())) : binary();
      out.bodyBase64 = base64(eventStream(model, protocol, stream[1], (value[stream[0]] ?? {}) as Tree, initial));
    } else if (protocol === 'json') out.body = encode();
    else out.bodyBase64 = base64(binary());
    return out;
  }

  // REST: ヘッダーと状態コードに出るもの以外が本文になる
  if (!s) return out;
  Object.assign(out.headers!, headersOf(model, s, value));
  if (s.payload) {
    const ref = s.members![s.payload]!;
    const target = model.resolve(ref);
    const content = value[s.payload];
    if (target.eventstream) {
      out.headers!['content-type'] = 'application/vnd.amazon.eventstream';
      out.bodyBase64 = base64(eventStream(model, protocol, ref, (content ?? {}) as Tree));
    } else if (target.type === 'blob' || target.type === 'string') {
      out.headers!['content-type'] ??= 'application/octet-stream';
      if (content === undefined) out.bodyBase64 = '';
      else if (target.type === 'blob') out.bodyBase64 = String(content);
      else out.bodyBase64 = base64(String(content));
    } else if (protocol === 'rest-xml') {
      if (isTree(content)) out.body = xmlNode(model, ref, target.locationName ?? target.name ?? s.payload, content);
    } else out.body = content === undefined ? {} : json(model, ref, content);
    return out;
  }
  const body = Object.fromEntries(Object.entries(value).filter(([k]) => !model.resolve(s.members![k]!).location));
  if (model.name === 's3' && op.name === 'GetBucketLocation') {
    // API 定義と違い、本物の応答は根の要素に値が直接入る
    out.body = element('LocationConstraint', String(value.LocationConstraint ?? ''));
  } else if (protocol === 'rest-xml') {
    if (Object.keys(body).length)
      out.body = element(s.locationName ?? s.name ?? `${op.name}Result`, xmlMembers(model, s, body)[1]);
  } else out.body = json(model, op.output!, body);
  return out;
}

export function failure(model: ServiceModel, protocol: string, ref: Ref | undefined, code: string, value: Tree): Response {
  const s = ref && model.resolve(ref);
  const status = s?.error?.httpStatusCode ?? 400;
  const headers: Record<string, string> = { 'content-type': CONTENT_TYPE[protocol]!, [requestIdHeader(protocol)]: REQUEST_ID };
  const message = 'request failed';
  const fields = Object.fromEntries(Object.entries(value).filter(([k]) => !/^(message|code|type)$/i.test(k)));
  if (protocol === 'ec2')
    return { status, headers, body: element('Response', element('Errors', element('Error',
      element('Code', code) + element('Message', message))) + element('RequestID', REQUEST_ID)) };
  if (protocol === 'query' || protocol === 'rest-xml') {
    const inner = element('Type', 'Sender') + element('Code', code) + element('Message', message)
      + (s ? xmlMembers(model, s, fields)[1] : '');
    // s3 だけは Error を包まずに返す
    return { status, headers, body: model.name === 's3' ? element('Error', inner)
      : element('ErrorResponse', element('Error', inner) + element('RequestId', REQUEST_ID)) };
  }
  const key = Object.keys(s?.members ?? {}).find((k) => /^message$/i.test(k)) ?? 'message';
  if (protocol === 'smithy-rpc-v2-cbor') {
    headers['smithy-protocol'] = 'rpc-v2-cbor';
    const known: [string, Buffer][] = Object.entries(fields).map(([k, v]) => [k, cbor(model, s!.members![k]!, v)]);
    return { status, headers, bodyBase64: base64(cborMap([['__type', cborText(code)], [key, cborText(message)], ...known])) };
  }
  const body = Object.fromEntries(Object.entries(fields).filter(([k]) => !model.resolve(s!.members![k]!).location));
  if (s) Object.assign(headers, headersOf(model, s, Object.fromEntries(Object.entries(fields).filter(([k]) => !(k in body)))));
  if (protocol === 'rest-json') headers['x-amzn-errortype'] = code;
  return { status, headers, body: { __type: code, [key]: message, ...(ref ? json(model, ref, body) as object : {}) } };
}
