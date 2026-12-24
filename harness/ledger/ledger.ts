import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { canonical, sha256 } from '../hash.ts';
import type { Argument, Command, Extracted, Fingerprints, Ledger, ServiceLedger, Upstream } from './types.ts';

export const interfaceOf = (args: Argument[]): string => sha256(args);
export const ownOf = (f: Pick<Fingerprints, 'interface' | 'model' | 'code'>): string =>
  sha256([f.interface, f.model, f.code]);
export const serviceOf = (id: string): string => id.split('/')[0]!;
const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** 抽出結果から台帳を作る。`previous` があれば、初出と最終変更のタグを引き継ぐ。 */
export function buildLedger(raw: Extracted, upstream: Upstream, previous?: Ledger): Ledger {
  const commands = new Map<string, Command>();
  for (const { model, code, docs, sources, arguments: args, ...rest } of raw.commands.toSorted(byId)) {
    if (commands.has(rest.id)) throw new Error(`コマンド ID が重複しています: ${rest.id}`);
    const prints = { interface: interfaceOf(args), model: `sha256:${model}`, code: `sha256:${code}` };
    const own = ownOf(prints);
    const before = previous?.commands.get(rest.id);
    commands.set(rest.id, {
      ...rest,
      fingerprints: { ...prints, docs: `sha256:${docs}`, own },
      sources,
      arguments: args,
      firstSeen: before?.firstSeen ?? upstream.tag,
      lastChanged: before?.fingerprints.own === own ? before.lastChanged : upstream.tag,
    });
  }
  return { upstream, shared: `sha256:${raw.shared}`, commands };
}

export function splitByService(ledger: Ledger): ServiceLedger[] {
  const groups = Map.groupBy(ledger.commands.values(), (c) => serviceOf(c.id));
  return [...groups].map(([service, commands]) => ({
    schemaVersion: 1,
    service,
    upstream: ledger.upstream,
    shared: ledger.shared,
    commands,
  }));
}

/** 1 コマンド 1 行にする。git の差分が、そのままコマンド単位の差分になる。 */
export function render({ commands, ...head }: { commands: object[] }): string {
  const fields = Object.entries(head).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},\n`).join('');
  return `{\n${fields}  "commands": [\n${commands.map((c) => `    ${JSON.stringify(c)}`).join(',\n')}\n  ]\n}\n`;
}

export const digestOf = (ledger: Ledger): string =>
  sha256(splitByService(ledger).toSorted((a, b) => (a.service < b.service ? -1 : 1)).map(canonical));

export async function readJsonDir<T>(dir: string): Promise<{ file: string; data: T }[]> {
  const names = await readdir(dir).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return [];
    throw e;
  });
  return Promise.all(
    names.filter((n) => n.endsWith('.json')).sort()
      .map(async (file) => ({ file, data: (await Bun.file(join(dir, file)).json()) as T })),
  );
}

export const readServices = (dir: string) => readJsonDir<ServiceLedger>(dir);

export async function readLedger(dir: string): Promise<Ledger | undefined> {
  const services = await readServices(dir);
  const first = services[0]?.data;
  if (!first) return undefined;
  const commands = new Map(services.flatMap((s) => s.data.commands).toSorted(byId).map((c) => [c.id, c]));
  return { upstream: first.upstream, shared: first.shared, commands };
}

/** 1 サービス 1 ファイルで書き出し、廃止されたサービスのファイルを消す。 */
export async function writeServices<T extends { service: string }>(dir: string, services: T[], render: (s: T) => string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const keep = new Set(services.map((s) => `${s.service}.json`));
  await Promise.all(services.map((s) => Bun.write(join(dir, `${s.service}.json`), render(s))));
  for (const f of await readdir(dir)) if (f.endsWith('.json') && !keep.has(f)) await rm(join(dir, f));
}

export const writeLedger = (dir: string, ledger: Ledger) => writeServices(dir, splitByService(ledger), render);
