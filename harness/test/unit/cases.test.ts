import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkCases } from '../../cases/check.ts';
import { generate, parsePath, type Binding, type Form } from '../../cases/generate.ts';
import { casesDigest, splitCases, writeCases, type CaseEntry } from '../../cases/index.ts';
import { ServiceModel, type Operation, type Shape } from '../../cases/model.ts';
import { mismatch, type Outcome } from '../../cases/probe.ts';
import { Builder, Unions, type Tree } from '../../cases/values.ts';
import { success } from '../../cases/wire.ts';
import { buildLedger, writeLedger } from '../../ledger/ledger.ts';
import type { Argument, Command } from '../../ledger/types.ts';
import { SCHEMA_DIR } from '../../paths.ts';

const SHAPES: Record<string, Shape> = {
  Text: { type: 'string' },
  Number: { type: 'integer' },
  Time: { type: 'timestamp' },
  Names: { type: 'list', member: { shape: 'Text' } },
  Choice: { type: 'structure', union: true, members: { a: { shape: 'Text' }, b: { shape: 'Number' }, c: { shape: 'Text' } } },
  Tree: { type: 'structure', members: { name: { shape: 'Text' }, child: { shape: 'Tree' } } },
  Item: { type: 'structure', members: { id: { shape: 'Text' }, at: { shape: 'Time' } } },
  Items: { type: 'list', member: { shape: 'Item' } },
  ListInput: { type: 'structure', required: ['name'], members: { name: { shape: 'Text' }, count: { shape: 'Number' }, token: { shape: 'Text' }, limit: { shape: 'Number' } } },
  ListOutput: { type: 'structure', members: { items: { shape: 'Items' }, choice: { shape: 'Choice' }, token: { shape: 'Text' } } },
  Denied: { type: 'structure', members: { message: { shape: 'Text' } }, error: { code: 'Denied', httpStatusCode: 403 }, exception: true },
} as Record<string, Shape>;
const list: Operation = { name: 'List', input: { shape: 'ListInput' }, output: { shape: 'ListOutput' }, errors: [{ shape: 'Denied' }] };
const model = new ServiceModel('demo', { List: list }, SHAPES,
  { List: { input_token: 'token', output_token: 'token', result_key: 'items', limit_key: 'limit' } },
  { Ready: { acceptors: [
    { matcher: 'pathAll', argument: 'items[].id', expected: 'READY', state: 'success' },
    { matcher: 'path', argument: 'choice.a', expected: 'BROKEN', state: 'failure' },
  ] } });

const argument = (name: string, required = false): Argument => ({ name, type: 'string', required, positional: false });
const binding = (name: string, more: Partial<Binding> = {}): Binding => ({ name, flag: false, positional: false, many: false, ...more });
const command = (more: Partial<Command> = {}): Command => ({
  id: 'demo/list', kind: 'model', operation: 'List', protocol: 'json', readonly: true, paginated: true,
  fingerprints: { interface: '', model: '', code: '', docs: '', own: '' }, sources: [], firstSeen: '', lastChanged: '',
  arguments: [argument('name', true), argument('count'), argument('starting-token'), argument('page-size'), argument('max-items')], ...more,
});
const form: Form = { service: 'demo', waiter: null, bindings: [
  binding('name', { member: 'name' }), binding('count', { member: 'count' }),
  binding('starting-token'), binding('page-size'), binding('max-items'), binding('cli-input-json'), binding('cli-input-yaml'),
] };

describe('値', () => {
  test('再帰する型は 2 段で止める', () => {
    expect(new Builder(model, new Unions()).build({ shape: 'Tree' })).toEqual({ name: 'name', child: { name: 'name' } });
  });

  test('再帰を止めて最小の件数に届かないリストは、空にせず省く', () => {
    const shapes = { ...SHAPES, Filter: { type: 'structure', members: { name: { shape: 'Text' }, or: { shape: 'Filters' } } },
      Filters: { type: 'list', member: { shape: 'Filter' }, min: 1 } } as Record<string, Shape>;
    expect(new Builder(new ServiceModel('demo', {}, shapes), new Unions()).build({ shape: 'Filter' }))
      .toEqual({ name: 'name', or: [{ name: 'name' }] });
  });

  test('共用体は 1 つずつ、全ての選択肢を使い切る', () => {
    const unions = new Unions();
    const build = () => new Builder(model, unions).build({ shape: 'Choice' }) as Tree;
    expect([build(), build()]).toEqual([{ a: 'a' }, { b: 7 }]);
    expect(unions.remaining).toBe(1);
    expect(build()).toEqual({ c: 'c' });
    expect(unions.remaining).toBe(0);
  });
});

describe('応答の書き方', () => {
  const value: Tree = { items: [{ id: 'x', at: 1767323045 }] };

  test('プロトコルごとに、同じ値を違う形にする', () => {
    expect(success(model, 'json', list, value).body).toEqual(value);
    expect(success(model, 'query', list, value).body)
      .toContain('<ListResponse><items><member><id>x</id><at>2026-01-02T03:04:05Z</at></member></items>');
    expect(success(model, 'smithy-rpc-v2-cbor', list, { token: 'x' }).bodyBase64)
      .toBe(Buffer.from([0xa1, 0x65, ...Buffer.from('token'), 0x61, 0x78]).toString('base64'));
  });

  test('知らないプロトコルは失敗にする', () => {
    expect(() => success(model, 'new-protocol', list, value)).toThrow('知らないプロトコル');
  });
});

describe('ケースの生成', () => {
  const { cases, gaps } = generate(command(), form, model);
  const get = (id: string) => cases.find((c) => c.id === id)!;

  test('仕様の網羅を満たす', () => {
    expect(gaps).toEqual([]);
    expect(cases.map((c) => c.id)).toEqual(
      ['required', 'full', 'pages', 'no-paginate', 'page-options', 'input-json', 'error', 'missing', 'type']);
    expect(get('required').argv).toEqual(['demo', 'list', '--name', 'name']);
    expect(get('full').argv).toEqual(['demo', 'list', '--name', 'name', '--count', '7', '--no-paginate']);
    expect(get('missing')).toMatchObject({ argv: ['demo', 'list'], responses: [] });
    expect(get('type').argv).toEqual(['demo', 'list', '--name', 'name', '--count', 'abc']);
    expect(get('error').responses[0]).toMatchObject({ status: 403, body: { __type: 'Denied' } });
  });

  test('2 ページ目の応答には続きが無い', () => {
    const tokens = get('pages').responses.map((r) => (r.body as Tree).token);
    expect(tokens).toEqual(['token-1', undefined]);
  });

  test('1 ページの件数が必須の API では、自動のページングが止まる前提で作る', () => {
    const required = new ServiceModel('demo', model.operations,
      { ...SHAPES, ListInput: { ...SHAPES.ListInput!, required: ['name', 'limit'] } }, model.pagination);
    const own = { ...form, bindings: [...form.bindings, binding('limit', { member: 'limit' })] };
    const made = generate(command({ arguments: [...command().arguments, argument('limit', true)] }), own, required).cases;
    const responses = (id: string) => made.find((c) => c.id === id)!.responses.length;
    expect([responses('full'), responses('pages'), responses('page-options')]).toEqual([1, 1, 0]);
  });

  test('同じ入力からは同じケースができる', () => {
    expect(generate(command(), form, model).cases).toEqual(cases);
  });

  test('どのケースにも現れない引数は、足りない網羅として出す', () => {
    const noLimit = new ServiceModel('demo', model.operations, SHAPES, { List: { ...model.pagination.List!, limit_key: undefined } });
    expect(generate(command(), form, noLimit).gaps).toEqual([{ id: 'arguments', reason: 'どのケースにも現れない引数: --page-size' }]);
  });

  test('waiter は、条件を読んで成功と失敗の応答を作る', () => {
    const waiter = generate(command({ kind: 'waiter', id: 'demo/wait/ready' }), { ...form, waiter: 'Ready' }, model);
    const body = (id: string) => waiter.cases.find((c) => c.id === id)!.responses[0]!.body;
    expect(body('required')).toEqual({ items: [{ id: 'READY' }] });
    expect(body('failure')).toEqual({ choice: { a: 'BROKEN' } });
  });

  test('waiter のエラーの応答には、待ち続ける条件になるものを選ばない', () => {
    const waiting = new ServiceModel('demo', model.operations, SHAPES, {}, { Ready: { acceptors: [
      ...model.waiters.Ready!.acceptors, { matcher: 'error', expected: 'Denied', state: 'retry' }] } });
    const { cases: made } = generate(command({ kind: 'waiter', id: 'demo/wait/ready' }), { ...form, waiter: 'Ready' }, waiting);
    expect(made.find((c) => c.id === 'error')!.responses[0]!.body).toMatchObject({ __type: 'AccessDeniedException' });
  });

  test('条件の式を段に分ける', () => {
    expect(parsePath('A.B[].C')).toEqual(['A', 'B', '[]', 'C']);
    expect(parsePath('A[-1].B')).toEqual(['A', '[]', 'B']);
  });
});

test.each<[Partial<Outcome>, boolean, string | undefined]>([
  [{ id: 'full', rc: 0 }, false, undefined],
  [{ id: 'full', rc: 252 }, false, '終了コード 252 で終わる'],
  [{ id: 'pages', rc: 0, unused: 1 }, false, '応答が 1 件使われない'],
  [{ id: 'error', rc: 0 }, false, '終了コード 0 で終わる'],
  [{ id: 'error', rc: 255 }, true, undefined],
  [{ id: 'type', rc: 255, starved: true }, false, '用意した応答が足りない'],
  [{ id: 'full', rc: 'KeyError: x' }, false, '終了コード KeyError: x で終わる'],
])('試し実行の判定: %p', (outcome, waiter, expected) => {
  expect(mismatch({ command: 'demo/list', id: '', rc: 0, requests: 1, unused: 0, starved: false, stdout: '', stderr: '', ...outcome }, waiter)).toBe(expected);
});

describe('目録の検査', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'cases-test-'));
  afterAll(() => rm(temp, { recursive: true, force: true }));
  const upstream = { tag: '2.0.0', commit: 'a'.repeat(40) };
  const row = (id: string, kind: Command['kind']) => ({ id, kind, readonly: false, paginated: false, sources: [], arguments: [],
    model: '1'.repeat(64), code: '2'.repeat(64), docs: '3'.repeat(64) });
  const ledger = buildLedger({ shared: '9'.repeat(64), sharedFiles: [], nodes: [], files: {}, forms: {},
    commands: [row('a/one', 'model'), row('a/two', 'model'), row('b/own', 'custom')] }, upstream);
  const entry = (id: string): CaseEntry => ({ id, cases: ['full'], digest: `sha256:${'4'.repeat(64)}`, gaps: [] });
  const paths = { cases: join(temp, 'cases'), ledger: join(temp, 'ledger'), lock: join(temp, 'lock.json'), schemas: SCHEMA_DIR };
  await writeLedger(paths.ledger, ledger);
  const check = async (entries: CaseEntry[], recorded = entries) => {
    await writeCases(paths.cases, splitCases(entries, upstream));
    await Bun.write(paths.lock, JSON.stringify({ ...upstream, cases: casesDigest(splitCases(recorded, upstream)) }));
    return checkCases(paths);
  };

  test('正しければ違反は無い。独自コマンドは目録に要らない', async () => {
    expect(await check([entry('a/one'), entry('a/two')])).toEqual([]);
  });
  test('足りないコマンドと、手での編集を見つける', async () => {
    expect(await check([entry('a/one')])).toEqual(['生成ケースがありません: a/two']);
    const edited = { ...entry('a/two'), cases: [] };
    expect(await check([entry('a/one'), edited], [entry('a/one'), entry('a/two')])).toEqual([expect.stringContaining('ハッシュが')]);
  });
  test('台帳に無いコマンドと、形式の誤りを見つける', async () => {
    expect(await check([entry('a/one'), entry('a/two'), entry('b/own')])).toEqual([expect.stringContaining('台帳に無いか')]);
    expect(await check([entry('a/one'), { ...entry('a/two'), digest: 'x' }])).toContainEqual(expect.stringContaining('形式が違います'));
  });
});
