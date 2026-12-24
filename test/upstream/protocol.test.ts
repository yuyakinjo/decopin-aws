/** 上流のプロトコルテスト (tests/unit/botocore/test_protocols.py) を、同じデータで動かす */
import { describe, expect, test } from 'bun:test';
import { OperationModel, ServiceModel, type Shape, type OperationData, type ServiceData } from '../../src/model.ts';
import type { ParseOptions } from '../../src/protocols/protocol.ts';
import { isDict, JSONDecodeError, loads, type Dict, type Value } from '../../src/python.ts';
import { Instant, parseTimestamp } from '../../src/time.ts';
import { joinUrl, selectProtocol } from '../../src/client.ts';
import { readText } from './source.ts';

const DIRECTORY = 'unit/botocore/protocols';
const SUITES = {
  input: ['json', 'json_1_0', 'rest-json'],
  output: ['json', 'json_1_0', 'json_1_0-query-compatible', 'rest-json'],
};

interface Case {
  id: string;
  given: OperationData & { name?: string };
  description?: string;
  clientEndpoint?: string;
  serialized?: {
    body?: string;
    headers?: Record<string, string>;
    forbidHeaders?: string[];
    requireHeaders?: string[];
    uri?: string;
    method?: string;
    host?: string;
  };
  response?: { status_code: number; headers?: Record<string, string>; body?: string };
  errorCode?: string;
  errorMessage?: string;
}
interface Suite {
  metadata: ServiceData['metadata'];
  shapes: ServiceData['shapes'];
  clientEndpoint?: string;
  description?: string;
  cases: Case[];
}

type Ignored = Partial<Record<'input' | 'output', { suites?: string[]; cases?: string[] }>>;
const ignored = JSON.parse(await readText(`${DIRECTORY}/protocol-tests-ignore-list.json`)) as {
  general: Ignored;
  protocols: Record<string, Ignored>;
};

async function* load(kind: 'input' | 'output', name: string): AsyncGenerator<{ suite: Suite; item: Case; raw: Dict }> {
  const text = await readText(`${DIRECTORY}/${kind}/${name}.json`);
  const suites = JSON.parse(text) as Suite[];
  const raws = loads(text) as Dict[];
  const skip = [ignored.general[kind], ignored.protocols[name]?.[kind]];
  for (const [at, suite] of suites.entries()) {
    if (skip.some((s) => s?.suites?.includes(suite.description ?? ''))) continue;
    for (const [index, item] of suite.cases.entries()) {
      if (skip.some((s) => s?.cases?.includes(item.id))) continue;
      yield { suite, item, raw: (raws[at]!.get('cases') as Dict[])[index]! };
    }
  }
}

function operationOf(suite: Suite, item: Case): OperationModel {
  const operation = { ...item.given, name: item.given.name ?? 'OperationName' };
  const data = { ...suite, version: '2.0', operations: { [operation.name]: operation } } as unknown as ServiceData;
  return new OperationModel(operation.name, operation, new ServiceModel(data, 'test'));
}

/** 本文が JSON でなければ、文字列のまま比べる */
function jsonOrText(text: string): Value {
  try {
    return loads(text);
  } catch (error) {
    if (error instanceof JSONDecodeError) return text;
    throw error;
  }
}

/** ヘッダーを、上流の _assert_expected_headers_in_request と同じだけそろえる */
function normalizeHeaders(
  entries: Iterable<[string, string]>,
  { service, input }: OperationModel,
  tidies: (list: Shape) => boolean,
): Map<string, string> {
  const headers = new Map([...entries].map(([name, value]) => [name.toLowerCase(), value]));
  for (const [name, member] of input?.members ?? []) {
    const key = member.serializedName(name).toLowerCase();
    const value = headers.get(key);
    if (value !== undefined && member.model.location === 'header' && member.type === 'list' && tidies(member))
      headers.set(key, value.replaceAll(', ', ','));
  }
  // 上流は、本文が JSON 以外のときの Content-Type を付けない
  if (service.metadata.protocol === 'rest-json' && headers.get('content-type') !== 'application/json')
    headers.delete('content-type');
  return headers;
}

const SPECIAL: Record<string, number> = { Infinity, '-Infinity': -Infinity, NaN };

for (const name of SUITES.input) {
  describe(`入力 ${name}`, async () => {
    for await (const { suite, item, raw } of load('input', name)) {
      test(item.id, () => {
        const params = new Map(raw.get('params') as Dict);
        for (const [key, value] of params)
          if (typeof value === 'string' && value in SPECIAL) params.set(key, SPECIAL[value]!);
        const operation = operationOf(suite, item);
        const request = selectProtocol(operation.service)!.serialize(params, operation);
        const wanted = item.serialized!;
        if (wanted.body !== undefined) {
          const body = new TextDecoder().decode(request.body);
          if (wanted.body === '') expect(body).toBe('');
          else expect(jsonOrText(body)).toEqual(jsonOrText(wanted.body));
        }
        const headers = normalizeHeaders(request.headers, operation, (list) => list.member.type === 'timestamp');
        for (const [key, value] of normalizeHeaders(Object.entries(wanted.headers ?? {}), operation, () => true))
          expect(headers.get(key)).toBe(value);
        const sent = Object.keys(Object.fromEntries(request.headers)).map((name) => name.toLowerCase());
        for (const key of wanted.forbidHeaders ?? []) expect(sent).not.toContain(key.toLowerCase());
        if (wanted.uri !== undefined) {
          // 空のリストだけのとき、実際の送信は `?` を残すが、上流のテストは独自に組み立てて付けない
          const query = request.query?.length ? request.query : null;
          expect(joinUrl('https://host', { ...request, query, hostPrefix: null })).toBe(`https://host${wanted.uri}`);
        }
        if (wanted.method !== undefined) expect(request.method).toBe(wanted.method);
        if (wanted.host !== undefined) {
          const endpoint = item.clientEndpoint ?? suite.clientEndpoint ?? `https://${wanted.host}`;
          const base = /^https?:/.test(endpoint) ? endpoint : `https://${endpoint}`;
          expect(new URL(joinUrl(base, request)).host).toBe(wanted.host);
        }
      });
    }
  });
}

const options: ParseOptions = {
  timestamp: (value) => parseTimestamp(value),
  blob: (value) => new Uint8Array(Buffer.from(value, 'base64')),
};

/** 上流の _fixup_parsed_result */
function comparable(value: Value, top = true): unknown {
  if (value instanceof Instant) return Number(value.epoch());
  if (value instanceof Uint8Array) return new TextDecoder().decode(value);
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'number' && !Number.isFinite(value))
    return top ? (Number.isNaN(value) ? 'NaN' : String(value)) : value;
  if (Array.isArray(value)) return value.map((child) => comparable(child, false));
  if (isDict(value)) {
    return Object.fromEntries(
      [...value]
        .filter(([key]) => key !== 'ResponseMetadata')
        .map(([key, child]) => [key, comparable(child, top && !isDict(child))]),
    );
  }
  return value;
}

for (const name of SUITES.output) {
  describe(`出力 ${name}`, async () => {
    for await (const { suite, item, raw } of load('output', name)) {
      test(item.id, () => {
        const operation = operationOf(suite, item);
        const protocol = selectProtocol(operation.service)!;
        const received = Object.entries(item.response!.headers ?? {});
        const headers = new Map(received.map(([key, value]) => [key.toLowerCase(), value]));
        const response = {
          status: item.response!.status_code,
          headers,
          headerNames: new Map(received.map(([key]) => [key.toLowerCase(), key])),
          body: new TextEncoder().encode(item.response!.body ?? ''),
        };
        const only = (dict: Dict) => new Map([...dict].filter(([key]) => key === 'Code' || key === 'Message'));
        if (raw.has('error')) {
          const parsed = protocol.parseError(response);
          const code = (parsed.get('Error') as Dict).get('Code') as string;
          const shape: Shape | null = operation.service.errorShape(code);
          if (shape)
            for (const [key, value] of protocol.parseModeledError(response, shape, options)) parsed.set(key, value);
          parsed.set('Error', only(parsed.get('Error') as Dict));
          const wanted: Dict = new Map([
            [
              'Error',
              new Map<string, Value>([
                ['Code', item.errorCode ?? ''],
                ['Message', item.errorMessage ?? ''],
              ]),
            ],
            ...(raw.get('error') as Dict),
          ]);
          expect(comparable(parsed)).toEqual(comparable(wanted));
        } else {
          expect(comparable(protocol.parse(response, operation.output, options))).toEqual(
            comparable(raw.get('result') ?? new Map()),
          );
        }
      });
    }
  });
}
