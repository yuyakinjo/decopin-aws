/** `json` 方式 (AWS JSON 1.0 / 1.1) */
import { CliError, Unsupported } from '../errors.ts';
import type { OperationModel, Shape } from '../model.ts';
import { isDict, loads, typeName, ValueError, type Dict, type Value } from '../python.ts';
import {
  base64,
  decodeUtf8,
  encodeJson,
  expandHostPrefix,
  formatTimestamp,
  wireFloat,
  type ParseOptions,
  type Protocol,
  type TimestampFormat,
  type WireRequest,
  type WireResponse,
} from './protocol.ts';

export const jsonProtocol: Protocol = {
  serialize(params: Dict, operation: OperationModel): WireRequest {
    const { metadata } = operation.service;
    const headers = new Map([
      ['X-Amz-Target', `${metadata.targetPrefix}.${operation.name}`],
      ['Content-Type', `application/x-amz-json-${metadata.jsonVersion}`],
    ]);
    if (metadata.awsQueryCompatible !== undefined) headers.set('x-amzn-query-mode', 'true');
    const body = operation.input ? serializeMembers(params, operation.input) : new Map();
    return {
      method: operation.data.http?.method ?? 'POST',
      path: '/',
      query: null,
      headers,
      body: encodeJson(body),
      hostPrefix: expandHostPrefix(params, operation),
    };
  },

  parse(response, shape, options) {
    if (!shape) return new Map();
    if (shape.eventStreamMember) throw new Unsupported('イベントストリームの応答');
    return (parseShape(shape, parseBody(response.body), options) ?? new Map()) as Dict;
  },

  parseError: parseJsonError,

  parseModeledError(response, shape, options) {
    return (parseShape(shape, parseBody(response.body), options) ?? new Map()) as Dict;
  },
};

/** `Code` と `Message` を読む。rest-json 方式も、ここから始める */
export function parseJsonError(response: WireResponse): Dict {
  const body = loadBody(response.body);
  if (!isDict(body)) throw new CliError(`'${typeName(body)}' object has no attribute 'get'`);
  const error: Dict = new Map([['Message', field(body, 'message') ?? field(body, 'Message') ?? '']] as [
    string,
    Value,
  ][]);
  if (body.has('message')) error.set('Message', body.get('message')!);
  let code: Value;
  const [queryCode, queryType, ...rest] = (response.headers.get('x-amzn-query-error') ?? '').split(';');
  if (queryCode && queryType !== undefined && rest.length === 0) {
    code = queryCode;
    error.set('Type', queryType);
  } else code = body.has('__type') ? body.get('__type')! : String(response.status);
  let text = code === null ? '' : String(code);
  if (text.includes(':')) text = text.slice(0, text.indexOf(':'));
  if (text.includes('#')) text = text.slice(text.lastIndexOf('#') + 1);
  error.set('Code', text);
  return new Map([['Error', error]]);
}

function field(body: Dict, key: string): Value | undefined {
  return body.get(key);
}

/** 本文が JSON でなければ、本文そのものを message とみなす */
export function loadBody(bytes: Uint8Array): Value {
  if (bytes.length === 0) return new Map();
  const text = decodeUtf8(bytes);
  try {
    return loads(text);
  } catch (error) {
    if (error instanceof ValueError) return new Map([['message', text]]);
    throw error;
  }
}

function parseBody(bytes: Uint8Array): Dict {
  const parsed = loadBody(bytes);
  if (parsed !== null && !isDict(parsed)) throw new CliError(`'${typeName(parsed)}' object has no attribute 'get'`);
  return parsed ?? new Map();
}

export function serializeShape(value: Value, shape: Shape): Value {
  if (shape.isDocument) return value;
  switch (shape.type) {
    case 'structure':
      return serializeMembers(value as Dict, shape);
    case 'map':
      return new Map(
        [...(value as Dict)].map(([key, item]) => [key, item === null ? null : serializeShape(item, shape.value)]),
      );
    case 'list':
      return (value as Value[]).map((item) => (item === null ? null : serializeShape(item, shape.member)));
    case 'timestamp':
      return formatTimestamp(value, (shape.model.timestampFormat?.toLowerCase() ?? 'unixtimestamp') as TimestampFormat);
    case 'blob':
      return base64(value);
    case 'float':
    case 'double':
      return wireFloat(value);
    default:
      return value;
  }
}

function serializeMembers(value: Dict, shape: Shape): Dict {
  const out: Dict = new Map();
  for (const [name, item] of value) {
    const member = shape.members.get(name)!;
    out.set(member.serializedName(name), serializeShape(item, member));
  }
  return out;
}

/** scalar は、文字列や数などの値の変換。既定では、届いたままにする */
export function parseShape(
  shape: Shape,
  value: Value,
  options: ParseOptions,
  scalar: (shape: Shape, value: Value) => Value = (_, item) => item,
): Value {
  const parse = (child: Shape, item: Value) => parseShape(child, item, options, scalar);
  switch (shape.type) {
    case 'structure': {
      if (shape.isDocument || value === null) return value;
      const source = dict(value);
      if (shape.isUnion) {
        const set = [...source].filter(([key, item]) => key !== '__type' && item !== null).map(([key]) => key);
        if (set.length !== 1) {
          throw new CliError(`Invalid service response: ${shape.name} must have one and only one member set.`);
        }
        if (![...shape.members].some(([name, member]) => member.serializedName(name) === set[0])) {
          // 上流は、除く前の辞書の先頭のキーを名前に使う
          const name = source.keys().next().value!;
          return new Map([['SDK_UNKNOWN_MEMBER', new Map([['name', name]])]]);
        }
      }
      const out: Dict = new Map();
      for (const [name, member] of shape.members) {
        const raw = source.get(member.serializedName(name));
        if (raw !== undefined && raw !== null) out.set(name, parse(member, raw));
      }
      return out;
    }
    case 'map':
      return new Map(
        [...dict(value)].map(([key, item]) => [
          parse(shape.key, key) as string,
          item === null ? null : parse(shape.value, item),
        ]),
      );
    case 'list':
      if (!Array.isArray(value)) throw new CliError(`'${typeName(value)}' object is not iterable`);
      return value.map((item) => (item === null ? null : parse(shape.member, item)));
    case 'timestamp':
      return options.timestamp(value as string | bigint | number);
    case 'blob':
      return options.blob(value as string);
    default:
      return scalar(shape, value);
  }
}

function dict(value: Value): Dict {
  if (!isDict(value)) throw new CliError(`'${typeName(value)}' object has no attribute 'items'`);
  return value;
}
