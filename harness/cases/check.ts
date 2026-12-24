import Ajv2020 from 'ajv/dist/2020.js';
import { join } from 'node:path';
import { readJsonDir, readLedger, serviceOf } from '../ledger/ledger.ts';
import type { UpstreamLock } from '../ledger/types.ts';
import { casesDigest, type ServiceCases } from './index.ts';

/** 生成ケースの目録の形式と、台帳との対応を調べる。違反を文章で返す。 */
export async function checkCases(paths: { cases: string; ledger: string; lock: string; schemas: string }): Promise<string[]> {
  const lock = (await Bun.file(paths.lock).json()) as UpstreamLock;
  const services = await readJsonDir<ServiceCases>(paths.cases);
  if (!services.length) return ['生成ケースの目録がありません。flow sync を実行してください'];
  const problems: string[] = [];
  const ajv = new Ajv2020({ strict: true, strictTypes: false, strictRequired: false });
  const validate = ajv.compile(await Bun.file(join(paths.schemas, 'generated-cases.schema.json')).json());
  const missing = new Set([...(await readLedger(paths.ledger))!.commands.values()].filter((c) => c.kind !== 'custom').map((c) => c.id));
  for (const { file, data } of services) {
    const at = `cases/generated/${file}`;
    if (!validate(data)) {
      const e = validate.errors![0]!;
      problems.push(`${at}: 形式が違います (${e.instancePath || '/'} ${e.message})`);
      continue;
    }
    if (`${data.service}.json` !== file) problems.push(`${at}: service が ${data.service} になっています`);
    if (data.upstream.tag !== lock.tag || data.upstream.commit !== lock.commit)
      problems.push(`${at}: 上流の版が upstream.lock.json と違います`);
    for (const c of data.commands) {
      if (serviceOf(c.id) !== data.service) problems.push(`${at}: 別のサービスのコマンドです: ${c.id}`);
      else if (!missing.delete(c.id)) problems.push(`${at}: 台帳に無いか、重複しています: ${c.id}`);
    }
  }
  for (const id of missing) problems.push(`生成ケースがありません: ${id}`);
  if (!problems.length && casesDigest(services.map((s) => s.data)) !== lock.cases)
    problems.push('生成ケースの目録のハッシュが upstream.lock.json と違います。手で編集された可能性があります');
  return problems;
}
