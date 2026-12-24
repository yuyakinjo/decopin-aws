/**
 * サービス定義の置き場所。
 *
 * いまは `bun flow sync` が取得した上流のソースをそのまま読む。
 * 配布用の小さな定義を作るのは後の段階 (docs/spec.md)。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CliError } from './errors.ts';
import { ServiceModel, type ServiceData } from './model.ts';

const ROOT = resolve(import.meta.dir, '..');

export const UPSTREAM_VERSION: string = (
  JSON.parse(readFileSync(join(ROOT, 'upstream.lock.json'), 'utf8')) as { tag: string }
).tag;

export function upstreamDirectory(): string {
  const directory = join(ROOT, '.cache/upstream', UPSTREAM_VERSION);
  if (!existsSync(directory)) {
    throw new CliError(
      `aws-cli ${UPSTREAM_VERSION} のサービス定義がありません。\`bun flow sync ${UPSTREAM_VERSION}\` で取得してください`,
    );
  }
  return directory;
}

const dataDirectory = () => join(upstreamDirectory(), 'awscli/botocore/data');

/** コマンドの名前と、データの置き場所の名前が違うもの (awscli の handlers_registry.py の RENAME) */
const DATA_NAMES: Record<string, string> = {
  'agent-toolkit': 'agenttoolkit',
  'amplifygen3-api': 'amplifygen3',
  configservice: 'config',
  deploy: 'codedeploy',
  eventsv2: 'eventbridgev2',
};

export const dataName = (command: string): string => DATA_NAMES[command] ?? command;

function parse<T>(text: string): T {
  // 最小値が `0.0` か `0` かは、エラー文にそのまま出る。JSON.parse は区別を捨てるので文字列にして残す
  return JSON.parse(text.replace(/("min":\s*)(-?\d+\.0+)(?=\s*[,}])/g, '$1"$2"')) as T;
}

function readShared<T>(name: string): T {
  return JSON.parse(readFileSync(join(dataDirectory(), `${name}.json`), 'utf8')) as T;
}

function readService<T>(service: string, file: string): T | null {
  const directory = join(dataDirectory(), service);
  if (!existsSync(directory)) return null;
  // 上流と同じく、名前順で最後の版を使う
  const version = readdirSync(directory, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
    .at(-1);
  if (!version) return null;
  const path = join(directory, version, `${file}.json`);
  if (!existsSync(path)) return null;
  return parse<T>(readFileSync(path, 'utf8'));
}

export interface PaginatorConfig {
  input_token: string | string[];
  output_token: string | string[];
  result_key?: string | string[];
  limit_key?: string;
  more_results?: string;
  non_aggregate_keys?: string[];
}

export interface Service {
  model: ServiceModel;
  paginators: Record<string, PaginatorConfig>;
}

const services = new Map<string, Service | null>();

/** name はデータの置き場所の名前 */
export function loadService(name: string): Service | null {
  if (!services.has(name)) {
    const data = readService<ServiceData>(name, 'service-2');
    services.set(
      name,
      data && {
        model: new ServiceModel(data, name),
        paginators:
          readService<{ pagination: Record<string, PaginatorConfig> }>(name, 'paginators-1')?.pagination ?? {},
      },
    );
  }
  return services.get(name)!;
}

export const loadRuleset = (name: string) => readService<import('./endpoints.ts').Ruleset>(name, 'endpoint-rule-set-1');
export const loadPartitions = () => readShared<import('./endpoints.ts').Partitions>('partitions');
export const loadLegacyEndpoints = () => readShared<import('./endpoints.ts').LegacyData>('endpoints');
