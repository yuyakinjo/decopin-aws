/** コマンドの一覧。台帳 (`ledger/`) をそのまま使う */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const DIRECTORY = resolve(import.meta.dir, '../ledger');

export interface Command {
  id: string;
  kind: 'model' | 'model-modified' | 'waiter' | 'custom';
  operation?: string;
  protocol?: string;
}

export const commandNames = (): string[] =>
  readdirSync(DIRECTORY)
    .filter((file) => file.endsWith('.json'))
    .map((file) => file.slice(0, -'.json'.length))
    .sort();

/** そのコマンドの下にある、全てのコマンド */
export function commandsOf(name: string): Command[] {
  const file = join(DIRECTORY, `${name}.json`);
  if (!existsSync(file)) return [];
  return (JSON.parse(readFileSync(file, 'utf8')) as { commands: Command[] }).commands;
}
