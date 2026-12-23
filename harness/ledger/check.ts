import Ajv2020 from 'ajv/dist/2020.js';
import { join } from 'node:path';
import { digestOf, interfaceOf, ownOf, readServices, serviceOf } from './ledger.ts';
import type { UpstreamLock } from './types.ts';

/** 台帳の形式と、内部の整合を調べる。違反を文章で返す。 */
export async function checkLedger(paths: { ledger: string; lock: string; schemas: string }): Promise<string[]> {
  const problems: string[] = [];
  const lockFile = Bun.file(paths.lock);
  if (!(await lockFile.exists())) return ['upstream.lock.json がありません。flow sync を実行してください'];
  const lock = (await lockFile.json()) as UpstreamLock;
  const services = await readServices(paths.ledger);
  if (!services.length) return ['台帳がありません。flow sync を実行してください'];

  const ajv = new Ajv2020({ strict: true, strictTypes: false, strictRequired: false });
  const validate = ajv.compile(await Bun.file(join(paths.schemas, 'ledger.schema.json')).json());
  for (const { file, data } of services) {
    if (!validate(data)) {
      const e = validate.errors![0]!;
      problems.push(`${file}: 形式が違います (${e.instancePath || '/'} ${e.message})`);
      continue;
    }
    if (`${data.service}.json` !== file) problems.push(`${file}: service が ${data.service} になっています`);
    if (data.upstream.tag !== lock.tag || data.upstream.commit !== lock.commit)
      problems.push(`${file}: 上流の版が upstream.lock.json と違います`);
    if (data.shared !== services[0]!.data.shared) problems.push(`${file}: shared が他のファイルと違います`);
    let last = '';
    for (const c of data.commands) {
      if (serviceOf(c.id) !== data.service) problems.push(`${file}: 別のサービスのコマンドです: ${c.id}`);
      if (c.id <= last) problems.push(`${file}: 並び順の誤りか重複です: ${c.id}`);
      last = c.id;
      if (interfaceOf(c.arguments) !== c.fingerprints.interface || ownOf(c.fingerprints) !== c.fingerprints.own)
        problems.push(`${file}: 指紋が中身と合いません: ${c.id}`);
    }
  }
  if (problems.length) return problems;
  const commands = new Map(services.flatMap((s) => s.data.commands).map((c) => [c.id, c]));
  const digest = digestOf({ upstream: { tag: lock.tag, commit: lock.commit }, shared: services[0]!.data.shared, commands });
  if (digest !== lock.ledger) problems.push('台帳のハッシュが upstream.lock.json と違います。手で編集された可能性があります');
  return problems;
}
