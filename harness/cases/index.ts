import { canonical, sha256 } from '../hash.ts';
import { render, serviceOf, writeServices } from '../ledger/ledger.ts';
import type { Command, Extracted, Ledger, Upstream } from '../ledger/types.ts';
import { generate, type Case, type Gap, type Generated } from './generate.ts';
import { loadService, type ServiceModel } from './model.ts';
import { mismatch, probe } from './probe.ts';

/** 1 コマンド分の生成ケースの目録。中身は全体で約 100MB になるので保存せず、必要なときに作り直す。 */
export interface CaseEntry {
  id: string;
  cases: string[];
  /** 全ケースの中身のハッシュ */
  digest: string;
  /** 生成したケースでは満たせない網羅。`cases/manual/` に同じ ID のケースを置いて補う */
  gaps: Gap[];
}
export interface ServiceCases {
  schemaVersion: 1;
  service: string;
  upstream: Upstream;
  commands: CaseEntry[];
}

/** 上流のソースから、コマンドごとにケースを作る。独自コマンドのケースは手で書くので、対象にしない。 */
export async function* generateAll(raw: Extracted, source: string, commands: Iterable<Command>): AsyncGenerator<{ command: Command; model: ServiceModel } & Generated> {
  const models = new Map<string, ServiceModel>();
  for (const command of commands) {
    if (command.kind === 'custom') continue;
    const form = raw.forms[command.id];
    if (!form) throw new Error(`引数の情報がありません: ${command.id}`);
    let model = models.get(form.service);
    if (!model) models.set(form.service, model = await loadService(source, form.service));
    yield { command, model, ...generate(command, form, model) };
  }
}

/** 全件を試して見つかった、API 定義からは読めない癖を持つコマンド。 */
const ODD = new Set([
  'budgets/describe-budget-performance-history', // 件数を絞ると aws が落ちる
  'cloudsearchdomain/upload-documents', // --endpoint-url が要る
  'machinelearning/predict', // --predict-endpoint に URL が要る
  // 値を取るはずの --version が、共通の --version として働く
  'sagemaker/wait/image-version-created',
  'sagemaker/wait/image-version-deleted',
]);

/**
 * 個別のカスタマイズや、トークンでの認証の影響は、API 定義から読めない。
 * 実際に動かして、狙いどおりに働かないケースを見つける。
 */
export const needsTrial = (command: Command, model: ServiceModel): boolean =>
  command.kind === 'model-modified' || model.bearer || ODD.has(command.id);

export async function buildCases(raw: Extracted, source: string, ledger: Ledger): Promise<CaseEntry[]> {
  const entries = new Map<string, CaseEntry>();
  const trial: Case[] = [];
  for await (const { command, model, cases, gaps } of generateAll(raw, source, ledger.commands.values())) {
    entries.set(command.id, { id: command.id, cases: cases.map((c) => c.id), digest: sha256(cases), gaps });
    if (needsTrial(command, model)) trial.push(...cases);
  }
  const silent = new Set(trial.filter((c) => !c.responses.length).map((c) => `${c.command}#${c.id}`));
  for (const outcome of await probe(source, ledger.upstream.commit, trial)) {
    const { gaps } = entries.get(outcome.command)!;
    const reason = mismatch(outcome, ledger.commands.get(outcome.command)!.kind === 'waiter',
      silent.has(`${outcome.command}#${outcome.id}`));
    if (reason && !gaps.some((g) => g.id === outcome.id)) gaps.push({ id: outcome.id, reason });
  }
  for (const e of entries.values()) e.gaps.sort((a, b) => (a.id < b.id ? -1 : 1));
  return [...entries.values()];
}

export function splitCases(entries: CaseEntry[], upstream: Upstream): ServiceCases[] {
  return [...Map.groupBy(entries, (e) => serviceOf(e.id))]
    .map(([service, commands]) => ({ schemaVersion: 1, service, upstream, commands }));
}

export const casesDigest = (services: ServiceCases[]): string =>
  sha256(services.toSorted((a, b) => (a.service < b.service ? -1 : 1)).map(canonical));

export const writeCases = (dir: string, services: ServiceCases[]) => writeServices(dir, services, render);
