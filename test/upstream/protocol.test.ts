/** 上流のプロトコルテスト (tests/unit/botocore/test_protocols.py) を、同じデータで動かす */
import { describe, expect, test } from 'bun:test';
import { OperationModel, ServiceModel, type Shape, type OperationData, type ServiceData } from '../../src/model.ts';
import type { ParseOptions } from '../../src/protocols/protocol.ts';
import { jsonProtocol } from '../../src/protocols/json.ts';
import { isDict, loads, type Dict, type Value } from '../../src/python.ts';
import { Instant, parseTimestamp } from '../../src/time.ts';
import { joinUrl } from '../../src/client.ts';
import { readText } from './source.ts';

const DIRECTORY = 'unit/botocore/protocols';
const SUITES = {
  input: ['json', 'json_1_0'],
  output: ['json', 'json_1_0', 'json_1_0-query-compatible'],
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

const SPECIAL: Record<string, number> = { Infinity, '-Infinity': -Infinity, NaN };

for (const name of SUITES.input) {
  describe(`入力 ${name}`, async () => {
    for await (const { suite, item, raw } of load('input', name)) {
      test(item.id, () => {
        const params = new Map(raw.get('params') as Dict);
        for (const [key, value] of params)
          if (typeof value === 'string' && value in SPECIAL) params.set(key, SPECIAL[value]!);
        const request = jsonProtocol.serialize(params, operationOf(suite, item));
        const wanted = item.serialized!;
        if (wanted.body !== undefined) {
          const body = new TextDecoder().decode(request.body);
          if (wanted.body === '') expect(body).toBe('');
          else expect(loads(body)).toEqual(loads(wanted.body));
        }
        const headers = new Map([...request.headers].map(([key, value]) => [key.toLowerCase(), value]));
        for (const [key, value] of Object.entries(wanted.headers ?? {}))
          expect(headers.get(key.toLowerCase())).toBe(value);
        for (const key of wanted.forbidHeaders ?? []) expect(headers.has(key.toLowerCase())).toBe(false);
        if (wanted.uri !== undefined) expect(request.path).toBe(wanted.uri);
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
        const headers = new Map(
          Object.entries(item.response!.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
        );
        const response = {
          status: item.response!.status_code,
          headers,
          body: new TextEncoder().encode(item.response!.body ?? ''),
        };
        const only = (dict: Dict) => new Map([...dict].filter(([key]) => key === 'Code' || key === 'Message'));
        if (raw.has('error')) {
          const parsed = jsonProtocol.parseError(response);
          const code = (parsed.get('Error') as Dict).get('Code') as string;
          const shape: Shape | null = operation.service.errorShape(code);
          if (shape)
            for (const [key, value] of jsonProtocol.parseModeledError(response, shape, options)) parsed.set(key, value);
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
          expect(comparable(jsonProtocol.parse(response, operation.output, options))).toEqual(
            comparable(raw.get('result') ?? new Map()),
          );
        }
      });
    }
  });
}
