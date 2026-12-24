/** 上流のエンドポイント規則のテスト (tests/functional/botocore/test_endpoint_rulesets.py) を、同じデータで動かす */
import { expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadPartitions, loadRuleset, loadService } from '../../src/data.ts';
import { evaluateRules, ruleParameters, type Endpoint } from '../../src/endpoints.ts';
import { loads, type Dict } from '../../src/python.ts';
import { UPSTREAM_TESTS, readText } from './source.ts';

const DIRECTORY = 'functional/botocore/endpoint-rules';
/** 上流の test_endpoint_rulesets.py が、規則の評価の前に落ちるとして外しているもの */
const INVALID_BUCKETS = ['bucket name', 'example.com#'];

interface Expected {
  error?: string;
  endpoint?: { url: string; properties?: { authSchemes?: unknown }; headers?: Record<string, string[]> };
}
interface TestCase {
  params?: Record<string, unknown>;
  expect: Expected;
  operationInputs?: { operationName: string; operationParams?: unknown; builtInParams?: Record<string, unknown> }[];
}

const partitions = loadPartitions();

function check(run: () => Endpoint, wanted: Expected): string | null {
  let actual: unknown;
  try {
    const { url, headers, authSchemes } = run();
    actual = { url, headers, authSchemes };
  } catch (error) {
    actual = { error: (error as Error).message };
  }
  const expected = wanted.endpoint
    ? {
        url: wanted.endpoint.url,
        headers: Object.fromEntries(
          Object.entries(wanted.endpoint.headers ?? {}).map(([key, values]) => [key, values[0]]),
        ),
        authSchemes: wanted.endpoint.properties?.authSchemes ?? null,
      }
    : { error: wanted.error };
  return Bun.deepEquals(actual, expected) ? null : `${JSON.stringify(actual)} != ${JSON.stringify(expected)}`;
}

test('全サービスの規則が、上流の期待どおりの接続先になる', async () => {
  const failures: string[] = [];
  let direct = 0;
  let endToEnd = 0;
  for (const service of readdirSync(join(UPSTREAM_TESTS, DIRECTORY)).sort()) {
    const file = `${DIRECTORY}/${service}/endpoint-tests-1.json`;
    if (!(await Bun.file(join(UPSTREAM_TESTS, file)).exists())) continue;
    const ruleset = loadRuleset(service);
    if (!ruleset) {
      // 期待値だけがあり、規則もサービス定義も無い
      if (service !== 'sms-voice') failures.push(`${service}: 規則が無い`);
      continue;
    }
    const text = await readText(file);
    const raw = (loads(text) as Dict).get('testCases') as Dict[];
    for (const [at, item] of (JSON.parse(text) as { testCases: TestCase[] }).testCases.entries()) {
      direct++;
      const problem = check(() => evaluateRules(ruleset, partitions, item.params ?? {}), item.expect);
      if (problem) failures.push(`${service}[${at}]: ${problem}`);
      for (const [index, input] of (item.operationInputs ?? []).entries()) {
        const params = (((raw[at]!.get('operationInputs') as Dict[])[index]!.get('operationParams') as
          Dict | undefined) ?? new Map()) as Dict;
        if (INVALID_BUCKETS.includes(params.get('Bucket') as string)) continue;
        endToEnd++;
        const values = input.builtInParams ?? {};
        // このテストは、組み込みの値をデータの値で丸ごと置き換える
        const operation = loadService(service)!.model.operation(input.operationName);
        const found = check(() => {
          const names = Object.entries(ruleset.parameters).filter(([, spec]) => spec.builtIn);
          const without = {
            ...ruleset,
            parameters: Object.fromEntries(
              Object.entries(ruleset.parameters).map(([name, { builtIn: _, ...spec }]) => [name, spec]),
            ),
          };
          const resolved = ruleParameters(without, operation, params, {
            region: null,
            fips: false,
            dualstack: false,
            endpoint: null,
            accountId: () => null,
            accountIdMode: 'preferred',
          });
          for (const [name, spec] of names) resolved[name] ??= values[spec.builtIn!] ?? undefined;
          return evaluateRules(ruleset, partitions, resolved);
        }, item.expect);
        if (found) failures.push(`${service}[${at}].${input.operationName}: ${found}`);
      }
    }
  }
  expect({ count: failures.length, first: failures.slice(0, 12) }).toEqual({ count: 0, first: [] });
  expect(direct).toBeGreaterThan(5000);
  expect(endToEnd).toBeGreaterThan(100);
});
