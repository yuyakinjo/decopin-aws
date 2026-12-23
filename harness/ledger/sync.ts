import { LEDGER_DIR, LOCK_FILE } from '../paths.ts';
import { diffLedgers } from './diff.ts';
import { compareWithIndex } from './index-check.ts';
import { buildLedger, digestOf, readLedger, writeLedger } from './ledger.ts';
import { renderReport, summarize } from './report.ts';
import type { Extracted, Ledger, UpstreamLock } from './types.ts';
import { compareTags, extract, fetchDistributions, fetchSource, latestTag } from './upstream.ts';

export interface Snapshot {
  ledger: Ledger;
  raw: Extracted;
  source: string;
  distributions: UpstreamLock['distributions'];
}

/** 上流の 1 つの版から台帳を作る。公式の索引と一致しなければ失敗する。 */
export async function snapshot(tag: string, previous?: Ledger, jobs?: number): Promise<Snapshot> {
  const [{ dir, upstream }, dist] = await Promise.all([fetchSource(tag), fetchDistributions(tag)]);
  const raw = await extract(dir, upstream, jobs);
  const problems = compareWithIndex(raw, dist.index);
  if (problems.length)
    throw new Error(`公式の索引と ${problems.length} 件食い違うため、台帳を更新しません\n${problems.slice(0, 20).join('\n')}`);
  return { ledger: buildLedger(raw, upstream, previous), raw, source: dir, distributions: dist.distributions };
}

export async function sync(options: { tag?: string; report?: string }): Promise<string> {
  const tag = options.tag ?? (await latestTag());
  const previous = await readLedger(LEDGER_DIR);
  if (previous && compareTags(tag, previous.upstream.tag) < 0)
    throw new Error(`台帳は ${previous.upstream.tag} です。古い ${tag} へは戻せません`);
  if (options.report && !previous) throw new Error('比べる台帳が無いため、報告書は作れません');

  const next = await snapshot(tag, previous);
  const { upstream } = next.ledger;
  if (previous?.upstream.tag === tag) {
    const lock = (await Bun.file(LOCK_FILE).json()) as UpstreamLock;
    const moved = lock.commit !== upstream.commit
      || JSON.stringify(lock.distributions) !== JSON.stringify(next.distributions);
    if (moved) throw new Error(`${tag} のコミットか配布物が、記録したときと違います。上流を確認してください`);
  }

  let message = `${tag}: ${next.ledger.commands.size} コマンドの台帳を作りました`;
  if (previous) {
    const changes = diffLedgers(previous, next.ledger);
    message += `\n${summarize(previous, next.ledger, changes)}`;
    if (options.report) {
      const { dir, upstream: old } = await fetchSource(previous.upstream.tag);
      const beforeRaw = await extract(dir, old);
      await Bun.write(options.report, await renderReport({
        before: previous, after: next.ledger, changes, beforeRaw, afterRaw: next.raw,
        beforeSource: dir, afterSource: next.source,
      }));
      message += `\n報告書: ${options.report}`;
    }
  }
  await writeLedger(LEDGER_DIR, next.ledger);
  const lock: UpstreamLock = {
    schemaVersion: 1, ...upstream, distributions: next.distributions, ledger: digestOf(next.ledger),
  };
  await Bun.write(LOCK_FILE, `${JSON.stringify(lock, null, 2)}\n`);
  return message;
}
