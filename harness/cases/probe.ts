import { mkdtemp, rm } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { sha256 } from '../hash.ts';
import { cached, isolatedEnv, python } from '../ledger/upstream.ts';
import { CACHE } from '../paths.ts';
import type { Case } from './generate.ts';

/** replay.py が返す、1 件の結果。 */
export interface Outcome {
  command: string;
  id: string;
  rc: number | string;
  requests: number;
  unused: number;
  /** 用意した応答より多く通信しようとした */
  starved: boolean;
  stdout: string;
  stderr: string;
}

/** ケースを上流の Python の中で動かす。公式配布物の実行ではないので、検証の証拠にはならない。 */
export async function probe(source: string, commit: string, cases: Case[], jobs = Math.max(2, availableParallelism() - 2)): Promise<Outcome[]> {
  const script = join(import.meta.dir, 'replay.py');
  const key = sha256([commit, await Bun.file(script).text(), cases]).slice(7, 23);
  const file = await cached(join(CACHE, 'probe', `${key}.json`), async (out) => {
    const py = await python(source);
    // 同じコマンドのケースは同じプロセスで動かし、API 定義の読み込みを 1 回で済ませる
    const buckets: Case[][] = Array.from({ length: jobs }, () => []);
    [...Map.groupBy(cases, (c) => c.command).values()].forEach((group, i) => buckets[i % jobs]!.push(...group));
    const home = await mkdtemp(join(CACHE, 'home-'));
    try {
      const parts = await Promise.all(buckets.filter((b) => b.length).map(async (bucket) => {
        const p = Bun.spawn([py, '-I', '-B', script, source], {
          stdin: new Blob([bucket.map((c) => `${JSON.stringify(c)}\n`).join('')]),
          stdout: 'pipe', stderr: 'pipe', env: isolatedEnv(home),
        });
        const [text, err, code] = await Promise.all([p.stdout.text(), p.stderr.text(), p.exited]);
        if (code !== 0) throw new Error(`ケースの試し実行が終了コード ${code} で失敗しました\n${err.slice(-2000)}`);
        const rows = text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Outcome);
        if (rows.length !== bucket.length) throw new Error(`ケース ${bucket.length} 件のうち ${rows.length} 件しか結果がありません`);
        return rows;
      }));
      await Bun.write(out, JSON.stringify(parts.flat()));
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
  return (await Bun.file(file).json()) as Outcome[];
}

/** ケースが狙いどおりに働いたか。違えば理由を返す。`silent` は、通信せずに失敗するはずのケース。 */
export function mismatch(o: Outcome, waiter: boolean, silent = false): string | undefined {
  // 応答が足りないときも終了コードは 255 になり、意図した失敗と見分けが付かない
  if (o.starved) return '用意した応答が足りない';
  const expected = o.id === 'missing' ? [252]
    : o.id === 'type' ? [252, 255] // 整数などの型の誤りは、argparse より後で見つかり 255 になる
    : o.id === 'failure' ? [255]
    : o.id === 'error' ? (waiter ? [255, 0] : [254]) // エラーを成功とみなす waiter もある
    : o.id === 'page-options' && silent ? [252]
    : [0];
  if (!expected.includes(o.rc as number)) return `終了コード ${o.rc} で終わる`;
  if (o.unused) return `応答が ${o.unused} 件使われない`;
  return undefined;
}
