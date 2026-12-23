/**
 * M1 の完了条件。本物の上流の 2 つの版を取り込むため、初回はネットワークと 1 分ほどの時間が要る。
 * 正解は、上流の `.changes/*.json` (変更履歴) と `service-2.json` の差分から人の目で確かめたもの。
 */
import { beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { diffLedgers, type Change } from '../../harness/ledger/diff.ts';
import { snapshot, type Snapshot } from '../../harness/ledger/sync.ts';

setDefaultTimeout(600_000);
let before: Snapshot;
let after: Snapshot;
let changes: Map<string, Change>;

beforeAll(async () => {
  // snapshot は、公式の索引と ID や引数が食い違うと失敗する
  before = await snapshot('2.43.7');
  after = await snapshot('2.44.7', before.ledger);
  changes = new Map(diffLedgers(before.ledger, after.ledger).map((c) => [c.id, c]));
});

const KNOWN: [id: string, type: string, causes: string[], why: string][] = [
  ['account/get-mpa-configuration', 'added', [], '2.44.7 新しい API'],
  ['connect/create-analytics-dashboard', 'added', [], '2.44.7 ダッシュボードの API'],
  ['iam-toolbox/test-request-authorization-policies', 'added', [], '2.44.3 新しい API'],
  ['lambda/stop-durable-executions-by-function', 'added', [], '2.44.2 新しい API'],
  ['marketplace-discovery/get-principal-offer', 'added', [], '2.44.1 新しい API'],
  ['securityhub/update-security-hub-v2', 'added', [], '2.44.1 新しい API'],
  ['sesv2/create-dns-setup-url', 'added', [], '2.44.2 新しい API'],
  ['deploy/create-deployment', 'behaviour', ['interface', 'model'], '2.44.3 priority の追加 (改名されたサービス)'],
  ['inspector-scan/scan-sbom', 'behaviour', ['interface', 'model'], '2.44.0 引数の追加'],
  ['rds/restore-db-instance-from-db-snapshot', 'behaviour', ['interface', 'model'], '2.44.1 KmsKeyId の追加'],
  ['route53/list-hosted-zones-by-vpc', 'behaviour', ['interface', 'model'], '2.44.0 ページング対応'],
  ['cloudformation/list-stacks', 'behaviour', ['model'], '2.44.4 出力に AliasName'],
  ['cloudfront/get-distribution-tenant', 'behaviour', ['model'], '2.44.3 出力に StatusReason'],
  ['omics/get-run', 'behaviour', ['model'], '2.44.6 出力に resourceDigestsUri'],
  ['sso-admin/describe-instance', 'behaviour', ['model'], '2.44.3 出力に DelegatedAdministrator'],
  ['s3/cp', 'behaviour', ['code'], '2.44.5 失敗時に 0 で終わるバグの修正'],
  ['lambda-web/deploy', 'behaviour', ['code'], '2.44.0 実行ロールの権限を限定'],
  ['iam/acquire-role', 'docs', [], '2.44.3 説明文だけの更新'],
  ['ivschat/create-room', 'docs', [], '2.44.0 説明文だけの更新'],
  ['kinesisanalyticsv2/create-application', 'docs', [], '2.44.0 説明文だけの更新'],
];

test('既知の変更は 20 件ある', () => expect(new Set(KNOWN.map(([id]) => id)).size).toBe(20));
test.each(KNOWN)('%s: %s', (id, type, causes) => {
  const c = changes.get(id);
  expect({ type: c?.type, causes: c?.causes }).toEqual({ type: type as Change['type'], causes: causes as Change['causes'] });
});
test.each(['sts/get-caller-identity', 'sqs/send-message'])('変わっていない: %s', (id) => {
  expect(after.ledger.commands.has(id)).toBe(true);
  expect(changes.has(id)).toBe(false);
});

test('種類と、効くコードの帰属', () => {
  const get = (id: string) => after.ledger.commands.get(id)!;
  expect(get('dynamodb/list-tables')).toMatchObject({ kind: 'model', operation: 'ListTables', paginated: true });
  expect(get('ec2/run-instances').kind).toBe('model-modified');
  expect(get('ec2/run-instances').sources).toContain('awscli/customizations/ec2/runinstances.py');
  expect(get('ec2/wait/instance-running')).toMatchObject({ kind: 'waiter', operation: 'DescribeInstances' });
  expect(get('s3/sync').sources).toContain('awscli/customizations/s3/subcommands.py');
  expect(get('configure').kind).toBe('custom');
  expect(after.ledger.commands.has('s3')).toBe(false);
});
