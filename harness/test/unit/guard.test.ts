import { afterAll, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { areaOf, changedPaths, planFor } from '../../ci/guard.ts';

const temp = await mkdtemp(join(tmpdir(), 'guard-test-'));
afterAll(() => rm(temp, { recursive: true, force: true }));

test.each([
  'policy/normalize.json', 'waivers/s3/cp.json', 'schemas/case.schema.json', 'harness/cli.ts',
  'harness/test/unit/guard.test.ts', '.github/workflows/guard.yml', 'docs/spec.md', 'AGENTS.md',
  'src/AGENTS.md', 'package.json', 'bun.lock', 'tsconfig.json', 'bunfig.toml', '.gitattributes',
  'srcs/a.ts', 'ledger', 'upstream.lock.json.bak', 'docs/new.md',
])('合格基準か、知らない場所: %s', (path) => {
  expect(areaOf(path)).toBe('criteria');
});

test('実装だけなら承認は要らない', () => {
  expect(planFor(['src/a.ts', 'test/a.test.ts', 'cases/manual/s3/cp.json', 'README.md']))
    .toEqual({ approval: false, ledger: false, criteria: [], problems: [] });
});

test('合格基準だけなら承認を求める', () => {
  expect(planFor(['harness/cli.ts', 'README.md'])).toMatchObject({ approval: true, problems: [] });
});

test.each(['src/a.ts', 'test/a.ts', 'cases/manual/a.json'])('合格基準と %s は混ぜられない', (path) => {
  expect(planFor(['harness/cli.ts', path]).problems).toHaveLength(1);
});

test('台帳は照合する。作る仕組みごと変えるなら承認に任せる', () => {
  expect(planFor(['ledger/s3.json', 'upstream.lock.json'])).toMatchObject({ approval: false, ledger: true });
  expect(planFor(['cases/generated/s3.json'])).toMatchObject({ approval: false, ledger: true, problems: [] });
  expect(planFor(['ledger/s3.json', 'harness/ledger/extract.py'])).toMatchObject({ approval: true, ledger: false });
  expect(planFor(['cases/generated/s3.json', 'harness/cases/generate.ts'])).toMatchObject({ approval: true, ledger: false, problems: [] });
});

test('まだ検証できない場所は変えられない', () => {
  expect(planFor(['evidence/s3/cp.json']).problems).toHaveLength(1);
});

test('合格基準を src/ へ移しても、元の場所の変更として見つける', async () => {
  const git = async (...args: string[]) => {
    const p = Bun.spawn(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args],
      { cwd: temp, stdout: 'ignore', stderr: 'pipe' });
    if ((await p.exited) !== 0) throw new Error(await p.stderr.text());
  };
  await git('init', '-q');
  await Bun.write(join(temp, 'harness/判定.ts'), 'export const strict = true;\n');
  await git('add', '-A');
  await git('commit', '-qm', 'a');
  await mkdir(join(temp, 'src'));
  await rename(join(temp, 'harness/判定.ts'), join(temp, 'src/判定.ts'));
  await git('add', '-A');
  await git('commit', '-qm', 'b');
  const paths = await changedPaths('HEAD~1', 'HEAD', temp);
  expect(paths.sort()).toEqual(['harness/判定.ts', 'src/判定.ts']);
  expect(planFor(paths).problems).toHaveLength(1);
});
