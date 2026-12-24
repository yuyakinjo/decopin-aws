/**
 * 生成したケースが狙いどおりに働くことを、上流の Python で確かめる。
 * 全件では 20 分以上かかるので、全プロトコルを含むように一定の間隔で抜き取る。
 * 生成器を大きく直したら `CASES_EVERY=1` で全件を試す。
 */
import { beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import type { Case } from '../../cases/generate.ts';
import { generateAll, needsTrial } from '../../cases/index.ts';
import { mismatch, probe, type Outcome } from '../../cases/probe.ts';
import { TIME_ISO } from '../../cases/values.ts';
import type { Command } from '../../ledger/types.ts';
import { snapshot } from '../../ledger/sync.ts';
import { SCHEMA_DIR } from '../../paths.ts';

setDefaultTimeout(600_000);
const EVERY = Number(process.env.CASES_EVERY ?? 150);
const silent = new Set<string>();
const commands = new Map<string, Command>();
const intended = new Map<string, unknown>();
const invalid: string[] = [];
let outcomes: Outcome[] = [];

beforeAll(async () => {
  const { ledger, raw, source } = await snapshot('2.44.7');
  const sample = [...ledger.commands.values()].filter((c) => c.kind === 'model' || c.kind === 'waiter')
    .filter((_, i) => i % EVERY === 0);
  // ページング、共用体、イベントストリーム、特別な応答を持つもの
  for (const id of ['dynamodb/query', 'ec2/describe-instances', 's3api/get-bucket-location', 's3api/get-object',
    's3api/list-objects-v2', 'kinesis/describe-stream', 'mailmanager/list-address-lists', 'timestream-write/list-databases',
    'cloudwatch/describe-alarms', 'ec2/wait/instance-running', 'context/search-agent-context',
    // 再帰、必須の件数、API 自身のページングの引数、冪等性トークン
    'acm/search-certificates', 'cognito-idp/list-user-pools', 'omics/list-batch', 'omics/list-runs', 'rolesanywhere/list-crls', 'efs/create-file-system'])
    sample.push(ledger.commands.get(id)!);
  const validate = new Ajv2020({ strict: true, strictTypes: false, strictRequired: false })
    .compile(await Bun.file(join(SCHEMA_DIR, 'case.schema.json')).json());
  const cases: Case[] = [];
  for await (const g of generateAll(raw, source, new Set(sample))) {
    // 個別の癖があるコマンドは flow sync が試し、目録の gaps に出す
    if (needsTrial(g.command, g.model)) continue;
    commands.set(g.command.id, g.command);
    for (const [id, value] of g.intended) intended.set(`${g.command.id}#${id}`, value);
    invalid.push(...g.cases.flatMap((c) => (validate(c as unknown) ? [] : [`${c.command}#${c.id}`])));
    for (const c of g.cases) if (!c.responses.length) silent.add(`${c.command}#${c.id}`);
    cases.push(...g.cases);
  }
  outcomes = await probe(source, ledger.upstream.commit, cases);
});

describe('抜き取ったケース', () => {
  test('全てのプロトコルを含む', () => {
    expect(new Set([...commands.values()].map((c) => c.protocol)))
      .toEqual(new Set(['json', 'rest-json', 'query', 'ec2', 'rest-xml', 'smithy-rpc-v2-cbor']));
  });
  test('ケースの形式に合う', () => expect(invalid).toEqual([]));
  test('意図した終了コードで終わり、応答を使い切る', () => {
    expect(outcomes.length).toBeGreaterThan(900);
    const wrong = outcomes.map((o) => [o, mismatch(o, commands.get(o.command)!.kind === 'waiter', silent.has(`${o.command}#${o.id}`))] as const).filter(([, why]) => why);
    expect(wrong.map(([o, why]) => `${o.command}#${o.id}: ${why} ${o.stderr.trim().slice(0, 200)}`)).toEqual([]);
  });
  test('応答に入れた値が、全て出力に現れる', () => {
    let count = 0;
    for (const o of outcomes) {
      const want = intended.get(`${o.command}#${o.id}`);
      if (want === undefined) continue;
      const got = o.stdout.trim() ? JSON.parse(o.stdout.replaceAll('2026-01-02T03:04:05+00:00', TIME_ISO)) : {};
      // aws が独自に足す項目 (s3 の ExpiresString など) は許す
      expect({ at: `${o.command}#${o.id}`, got }).toMatchObject({ at: `${o.command}#${o.id}`, got: want });
      count++;
    }
    expect(count).toBeGreaterThan(200);
  });
});
