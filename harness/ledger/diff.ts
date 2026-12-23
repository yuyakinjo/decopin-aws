import type { Command, Ledger } from './types.ts';

export type ChangeType = 'added' | 'removed' | 'behaviour' | 'docs';
export type Cause = 'interface' | 'model' | 'code';

export interface Change {
  id: string;
  type: ChangeType;
  /** 挙動の変更の内訳。 */
  causes: Cause[];
  before?: Command;
  after?: Command;
}

const CAUSES: Cause[] = ['interface', 'model', 'code'];

/** 2 つの台帳をコマンド単位で比べる。変わっていないコマンドは返さない。 */
export function diffLedgers(before: Ledger, after: Ledger): Change[] {
  const changes: Change[] = [];
  for (const id of [...new Set([...before.commands.keys(), ...after.commands.keys()])].sort()) {
    const a = before.commands.get(id);
    const b = after.commands.get(id);
    if (!a || !b) {
      changes.push({ id, type: a ? 'removed' : 'added', causes: [], before: a, after: b });
      continue;
    }
    const causes = CAUSES.filter((k) => a.fingerprints[k] !== b.fingerprints[k]);
    if (causes.length) changes.push({ id, type: 'behaviour', causes, before: a, after: b });
    else if (a.fingerprints.docs !== b.fingerprints.docs)
      changes.push({ id, type: 'docs', causes, before: a, after: b });
  }
  return changes;
}

export function countChanges(changes: Change[]): Record<ChangeType, number> {
  const n = { added: 0, removed: 0, behaviour: 0, docs: 0 };
  for (const c of changes) n[c.type]++;
  return n;
}
