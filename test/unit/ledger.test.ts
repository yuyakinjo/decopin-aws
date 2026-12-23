import { Database } from 'bun:sqlite';
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkLedger } from '../../harness/ledger/check.ts';
import { countChanges, diffLedgers } from '../../harness/ledger/diff.ts';
import { compareWithIndex } from '../../harness/ledger/index-check.ts';
import { buildLedger, digestOf, readLedger, writeLedger } from '../../harness/ledger/ledger.ts';
import { argumentChanges, shapeChanges } from '../../harness/ledger/report.ts';
import type { Argument, Extracted } from '../../harness/ledger/types.ts';
import { compareTags } from '../../harness/ledger/upstream.ts';
import { SCHEMA_DIR } from '../../harness/paths.ts';

const temp = await mkdtemp(join(tmpdir(), 'ledger-test-'));
afterAll(() => rm(temp, { recursive: true, force: true }));

const h = (c: string) => c.repeat(64);
const arg = (name: string, more: Partial<Argument> = {}): Argument =>
  ({ name, type: 'string', required: false, positional: false, ...more });
const command = (id: string, more: Partial<Extracted['commands'][number]> = {}): Extracted['commands'][number] =>
  ({ id, kind: 'model', readonly: false, paginated: false, sources: [], arguments: [arg('name')],
    model: h('1'), code: h('2'), docs: h('3'), ...more });
const raw = (...commands: Extracted['commands']): Extracted =>
  ({ shared: h('9'), sharedFiles: [], commands, nodes: [], files: {} });
const up = (tag: string) => ({ tag, commit: 'a'.repeat(40) });

describe('台帳の差分', () => {
  const v1 = buildLedger(raw(command('a/same'), command('a/docs'), command('a/args'), command('a/gone')), up('2.0.0'));
  const v2 = buildLedger(raw(
    command('a/same'), command('a/docs', { docs: h('4') }),
    command('a/args', { arguments: [arg('name', { required: true })] }), command('a/new'),
  ), up('2.0.1'), v1);

  test('追加、廃止、挙動、説明文だけに分ける', () => {
    const changes = diffLedgers(v1, v2);
    expect(changes.map((c) => [c.id, c.type, c.causes])).toEqual([
      ['a/args', 'behaviour', ['interface']], ['a/docs', 'docs', []], ['a/gone', 'removed', []], ['a/new', 'added', []],
    ]);
    expect(countChanges(changes)).toEqual({ added: 1, removed: 1, behaviour: 1, docs: 1 });
  });

  test('初出と最終変更のタグを引き継ぐ。説明文だけの変化では動かさない', () => {
    const tags = (id: string) => [v2.commands.get(id)!.firstSeen, v2.commands.get(id)!.lastChanged];
    expect(tags('a/same')).toEqual(['2.0.0', '2.0.0']);
    expect(tags('a/docs')).toEqual(['2.0.0', '2.0.0']);
    expect(tags('a/args')).toEqual(['2.0.0', '2.0.1']);
    expect(tags('a/new')).toEqual(['2.0.1', '2.0.1']);
  });

  test('引数の順序の変化も挙動の変化とみなす', () => {
    const order = (names: string[]) => buildLedger(raw(command('a/x', { arguments: names.map((n) => arg(n)) })), up('2.0.0'));
    expect(diffLedgers(order(['p', 'q']), order(['q', 'p']))[0]?.causes).toEqual(['interface']);
  });

  test('ID の重複は失敗にする', () => {
    expect(() => buildLedger(raw(command('a/x'), command('a/x')), up('2.0.0'))).toThrow('重複');
  });
});

describe('flow check', () => {
  const save = async (name: string) => {
    const dir = join(temp, name);
    const ledger = buildLedger(raw(command('a/one'), command('a/two'), command('b/one')), up('2.0.0'));
    await writeLedger(join(dir, 'ledger'), ledger);
    await Bun.write(join(dir, 'lock.json'), JSON.stringify(
      { schemaVersion: 1, ...ledger.upstream, distributions: [], ledger: digestOf(ledger) }));
    return { paths: { ledger: join(dir, 'ledger'), lock: join(dir, 'lock.json'), schemas: SCHEMA_DIR }, ledger };
  };
  const edit = async (dir: string, from: string, to: string) => {
    const f = join(dir, 'a.json');
    const text = await Bun.file(f).text();
    expect(text).toContain(from);
    await Bun.write(f, text.replace(from, to));
  };

  test('書き出した台帳は合格し、読み戻しても変わらない', async () => {
    const { paths, ledger } = await save('ok');
    expect(await checkLedger(paths)).toEqual([]);
    expect(await readLedger(paths.ledger)).toEqual(ledger);
  });

  test.each([
    ['引数', '"required":false', '"required":true', '指紋が中身と合いません'],
    ['種類', '"kind":"model"', '"kind":"custom"', 'ハッシュ'],
    ['知らない項目', '"kind":"model"', '"kind":"model","status":"replaced"', '形式が違います'],
    ['版', '"tag":"2.0.0"', '"tag":"2.0.9"', '上流の版'],
  ])('手での編集を見つける: %s', async (name, from, to, message) => {
    const { paths } = await save(`edit-${name}`);
    await edit(paths.ledger, from, to);
    expect((await checkLedger(paths)).join('\n')).toContain(message);
  });

  test('ファイルが消えたら見つける', async () => {
    const { paths } = await save('missing');
    await rm(join(paths.ledger, 'b.json'));
    expect((await checkLedger(paths)).join()).toContain('ハッシュ');
  });

  test('廃止されたサービスのファイルは、書き出すときに消す', async () => {
    const { paths } = await save('drop');
    await writeLedger(paths.ledger, buildLedger(raw(command('a/one')), up('2.0.1')));
    expect(await readdir(paths.ledger)).toEqual(['a.json']);
  });
});

describe('公式の索引との照合', () => {
  const none = { commands: [], arguments: {} };
  const file = join(temp, 'ac.index');
  const db = new Database(file, { create: true });
  db.run('create table command_table (command text, full_name text, parent text)');
  db.run('create table param_table (param_id integer primary key, argname text, type_name text, command text, parent text, nargs text, positional_arg text, required integer)');
  db.run("insert into command_table values ('aws', null, ''), ('a', null, 'aws'), ('x', null, 'aws.a')");
  db.run("insert into param_table values (1, 'p', 'string', 'x', 'aws.a', null, '0', 0), (2, 'q', 'list', 'x', 'aws.a', '+', '0', 1)");
  db.close();
  const good: Extracted['nodes'] = [['a', []], ['a/x', [arg('p'), arg('q', { type: 'list', nargs: '+', required: true })]]];
  const run = (nodes: Extracted['nodes'], known: Parameters<typeof compareWithIndex>[2] = none) =>
    compareWithIndex({ nodes }, file, known).join('\n');

  test('一致すれば空', () => expect(run(good)).toBe(''));
  test('不足', () => expect(run([good[0]!])).toContain('索引にだけある: a/x'));
  test('余分', () => expect(run([...good, ['a/y', []]])).toContain('台帳にだけある: a/y'));
  test('引数の違い', () => expect(run([good[0]!, ['a/x', [arg('p'), arg('q', { type: 'list', nargs: '+' })]]])).toContain('引数が違う'));
  test('引数の順序', () => expect(run([good[0]!, ['a/x', good[1]![1].toReversed()]])).toContain('順序が違う'));
  test('既知の誤りだけを許す', () => {
    const known = { commands: ['a/y'], arguments: { 'a/x': ['r'] } };
    expect(run([good[0]!, ['a/x', [...good[1]![1], arg('r')]], ['a/y', []]], known)).toBe('');
  });
  test('不要になった既知の誤りは失敗にする', () => {
    expect(run(good, { commands: ['a/x'], arguments: { 'a/x': ['p'] } })).toMatch(/解消.*a\/x\n.*解消.*a\/x \(p\)/);
  });
});

test('報告書の差分は説明文を除き、documentation という名前のメンバーは残す', () => {
  const shape = (members: object) => ({ S: { type: 'structure', members } });
  expect(shapeChanges(shape({ a: { shape: 'X', documentation: '旧' } }), shape({ a: { shape: 'X', documentation: '新' } }))).toEqual([]);
  expect(shapeChanges(shape({}), shape({ documentation: { shape: 'Doc' } }))).toEqual(['追加 `S.documentation` (Doc)']);
  expect(shapeChanges({ E: { type: 'string', enum: ['a'] } }, { E: { type: 'string', enum: ['a', 'b'] } })).toEqual(['変更 `E` の値: 追加 b']);
  expect(argumentChanges([arg('a')], [arg('a', { required: true }), arg('b')])).toEqual(
    ['変更 `a` (string) → (string, 必須)', '追加 `b` (string)']);
});

test('タグは数として比べる', () => {
  expect(['2.10.0', '2.9.10', '2.9.9'].sort(compareTags)).toEqual(['2.9.9', '2.9.10', '2.10.0']);
});
