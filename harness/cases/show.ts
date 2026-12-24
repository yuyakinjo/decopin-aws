import { readLedger } from '../ledger/ledger.ts';
import type { UpstreamLock } from '../ledger/types.ts';
import { extract, fetchSource } from '../ledger/upstream.ts';
import { LEDGER_DIR, LOCK_FILE } from '../paths.ts';
import type { Case } from './generate.ts';
import { generateAll } from './index.ts';

/** 記録した版の上流から、1 コマンド分のケースを作り直す。 */
export async function showCases(id: string, only?: string): Promise<Case[]> {
  const command = (await readLedger(LEDGER_DIR))?.commands.get(id);
  if (!command) throw new Error(`台帳に無いコマンドです: ${id}`);
  if (command.kind === 'custom') throw new Error(`${id} は独自コマンドです。ケースは cases/manual/ に書きます`);
  const lock = (await Bun.file(LOCK_FILE).json()) as UpstreamLock;
  const { dir, upstream } = await fetchSource(lock.tag);
  if (upstream.commit !== lock.commit) throw new Error(`${lock.tag} のコミットが、記録したときと違います`);
  for await (const { cases } of generateAll(await extract(dir, upstream), dir, [command])) {
    const found = only ? cases.filter((c) => c.id === only) : cases;
    if (!found.length) throw new Error(`${only} はありません。あるのは ${cases.map((c) => c.id).join(', ')}`);
    return found;
  }
  return [];
}
