/**
 * PR が変えた場所を調べ、必要な検査を決める (docs/spec.md の 10 章)。
 * CI では main 側のこのファイルを使う。PR の中身は git のデータとして読むだけで、実行しない。
 */
import { appendFile } from 'node:fs/promises';

export type Area = 'implementation' | 'ledger' | 'unverifiable' | 'neutral' | 'criteria';

const AREAS: [Exclude<Area, 'criteria'>, RegExp][] = [
  ['implementation', /^(src|test|cases\/manual)\//],
  ['ledger', /^(ledger\/|upstream\.lock\.json$)/],
  // M2 で再計算できるようになるまで、正しさを確かめる手段が無い
  ['unverifiable', /^(evidence|cases\/generated)\//],
  ['neutral', /^(README\.md|LICENSE|NOTICE|\.gitignore|docs\/decisions\.md|examples\/.*)$/],
];

/** 知らない場所は合格基準とみなす。新しい設定ファイルなどを見落とすより、余分に承認を求める。 */
export function areaOf(path: string): Area {
  if (/(^|\/)(AGENTS|CLAUDE)\.md$/i.test(path)) return 'criteria';
  return AREAS.find(([, pattern]) => pattern.test(path))?.[0] ?? 'criteria';
}

export interface Plan {
  /** 人の承認が要る */
  approval: boolean;
  /** main の検証器で台帳を作り直して照合する */
  ledger: boolean;
  criteria: string[];
  problems: string[];
}

export function planFor(paths: string[]): Plan {
  const by = (area: Area) => paths.filter((p) => areaOf(p) === area);
  const criteria = by('criteria');
  const problems: string[] = [];
  if (criteria.length && by('implementation').length)
    problems.push('合格基準と実装を同じ PR で変えています。PR を分けてください');
  if (by('unverifiable').length)
    problems.push('evidence/ と cases/generated/ は、検証する仕組みができる M2 まで変えられません');
  return {
    approval: criteria.length > 0,
    // 台帳を作る仕組みごと変える PR は main の検証器と結果が違って当然なので、人の承認に任せる
    ledger: by('ledger').length > 0 && !criteria.length,
    criteria,
    problems,
  };
}

export async function changedPaths(base: string, head: string, cwd = '.'): Promise<string[]> {
  // 名前の変更は、元の場所の削除と新しい場所の追加として扱う
  const p = Bun.spawn(['git', 'diff', '--name-only', '--no-renames', '-z', base, head, '--'],
    { cwd, stdout: 'pipe', stderr: 'inherit' });
  const out = await p.stdout.text();
  if ((await p.exited) !== 0) throw new Error('git diff に失敗しました');
  return out.split('\0').filter(Boolean);
}

if (import.meta.main) {
  const [base, head] = process.argv.slice(2);
  if (!base || !head) throw new Error('使い方: bun harness/ci/guard.ts <base> <head>');
  const paths = await changedPaths(base, head);
  const plan = planFor(paths);
  console.log(`変更 ${paths.length} ファイル、人の承認: ${plan.approval ? '要る' : '要らない'}、台帳の照合: ${plan.ledger ? 'する' : 'しない'}`);
  for (const p of plan.criteria) console.log(`  合格基準: ${JSON.stringify(p)}`);
  for (const p of plan.problems) console.error(`違反: ${p}`);
  if (process.env.GITHUB_OUTPUT)
    await appendFile(process.env.GITHUB_OUTPUT, `approval=${plan.approval}\nledger=${plan.ledger}\n`);
  process.exitCode = plan.problems.length ? 1 : 0;
}
