import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { sha256 } from '../hash.ts';
import { CACHE } from '../paths.ts';
import type { Extracted, Upstream, UpstreamLock } from './types.ts';

const REPOSITORY = 'https://github.com/aws/aws-cli.git';
const PYTHON = '3.14';
const PLATFORMS = ['linux-x86_64', 'linux-aarch64'] as const;
const TAG = /^2\.\d+\.\d+$/;

async function run(cmd: string[], env?: Record<string, string>): Promise<string> {
  const p = Bun.spawn(cmd, { stdout: 'pipe', stderr: 'pipe', ...(env && { env }) });
  const [out, err, code] = await Promise.all([p.stdout.text(), p.stderr.text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd[0]} が終了コード ${code} で失敗しました\n${err.slice(-2000)}`);
  return out;
}

/** 途中で止まっても壊れた結果が残らないよう、一時的な場所に作ってから移す。 */
export async function cached(target: string, make: (temp: string) => Promise<void>): Promise<string> {
  if (existsSync(target)) return target;
  await mkdir(CACHE, { recursive: true });
  const temp = await mkdtemp(join(CACHE, 'tmp-'));
  try {
    await make(join(temp, 'out'));
    await mkdir(join(target, '..'), { recursive: true });
    await rename(join(temp, 'out'), target);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  return target;
}

export const compareTags = (a: string, b: string): number => {
  const [x, y] = [a, b].map((t) => t.split('.').map(Number)) as [number[], number[]];
  return x[0]! - y[0]! || x[1]! - y[1]! || x[2]! - y[2]!;
};

export async function latestTag(): Promise<string> {
  const out = await run(['git', 'ls-remote', '--tags', '--refs', REPOSITORY]);
  const tags = out.split('\n').map((l) => l.split('refs/tags/')[1] ?? '').filter((t) => TAG.test(t));
  const last = tags.sort(compareTags).at(-1);
  if (!last) throw new Error('上流のリリースタグが見つかりません');
  return last;
}

export async function fetchSource(tag: string): Promise<{ dir: string; upstream: Upstream }> {
  if (!TAG.test(tag)) throw new Error(`aws-cli v2 のタグではありません: ${tag}`);
  const dir = await cached(join(CACHE, 'upstream', tag), async (out) => {
    await run(['git', 'clone', '--quiet', '--depth', '1', '--branch', tag, REPOSITORY, out]);
  });
  if ((await run(['git', '-C', dir, 'status', '--porcelain'])).trim())
    throw new Error(`キャッシュした上流のソースが書き換わっています。消してからやり直してください: ${dir}`);
  const commit = (await run(['git', '-C', dir, 'rev-parse', 'HEAD'])).trim();
  return { dir, upstream: { tag, commit } };
}

/** 公式配布物。`ac.index` の取り出しと、oracle を固定する SHA-256 の記録に使う。 */
export async function fetchDistributions(tag: string): Promise<{
  distributions: UpstreamLock['distributions'];
  index: string;
}> {
  const files = await Promise.all(PLATFORMS.map(async (platform) => {
    const name = `awscli-exe-${platform}-${tag}.zip`;
    const url = `https://awscli.amazonaws.com/${name}`;
    const file = await cached(join(CACHE, 'dist', name), async (out) => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`${url} を取得できません (HTTP ${res.status})`);
      await Bun.write(out, res);
    });
    const hasher = new Bun.CryptoHasher('sha256');
    for await (const chunk of Bun.file(file).stream()) hasher.update(chunk);
    return { file, entry: { platform, url, sha256: `sha256:${hasher.digest('hex')}` } };
  }));
  const index = await cached(join(CACHE, 'dist', `ac-${tag}.index`), async (out) => {
    const p = Bun.spawn(['unzip', '-p', files[0]!.file, 'aws/dist/awscli/data/ac.index'], { stdout: Bun.file(out) });
    if ((await p.exited) !== 0) throw new Error('公式配布物から ac.index を取り出せません');
  });
  return { distributions: files.map((f) => f.entry), index };
}

export async function python(source: string): Promise<string> {
  const project = Bun.TOML.parse(await Bun.file(join(source, 'pyproject.toml')).text()) as
    { project: { dependencies: string[] } };
  const deps = project.project.dependencies;
  const dir = join(CACHE, `venv-${sha256([PYTHON, deps]).slice(7, 19)}`);
  // venv は作った場所の絶対パスを持つので、移動せず目印のファイルで完成を示す
  if (!existsSync(join(dir, '.ready'))) {
    await rm(dir, { recursive: true, force: true });
    await run(['uv', 'venv', '--quiet', '--python', PYTHON, dir]);
    await run(['uv', 'pip', 'install', '--quiet', '--python', join(dir, 'bin/python'), ...deps]);
    await Bun.write(join(dir, '.ready'), '');
  }
  return join(dir, 'bin/python');
}

/** 手元の設定、認証情報、別名が結果に混ざらないよう、環境を空から作る。 */
export const isolatedEnv = (home: string): Record<string, string> =>
  ({ PATH: '/usr/bin:/bin', HOME: home, LANG: 'C.UTF-8', AWS_EC2_METADATA_DISABLED: 'true' });

/** 上流の Python を動かしてコマンド表を取り出す。同じソースと抽出器なら前の結果を使う。 */
export async function extract(source: string, upstream: Upstream, jobs?: number): Promise<Extracted> {
  const script = join(import.meta.dir, 'extract.py');
  const key = sha256([PYTHON, upstream.commit, await Bun.file(script).text()]).slice(7, 23);
  const file = await cached(join(CACHE, 'extract', `${upstream.tag}-${key}.json`), async (out) => {
    const py = await python(source);
    const home = await mkdtemp(join(CACHE, 'home-'));
    try {
      await run(
        [py, '-I', '-B', script, source, out, String(jobs ?? Math.max(2, availableParallelism() - 2))],
        isolatedEnv(home),
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
  return (await Bun.file(file).json()) as Extracted;
}
