/** 接続先の決定。規則 (endpoint-rule-set) を評価し、署名の範囲は従来の endpoints.json で補う */
import { CliError, EXIT } from './errors.ts';
import { search } from './jmespath.ts';
import type { OperationModel } from './model.ts';
import { percentEncode, type Dict, type Value } from './python.ts';

type Scope = Record<string, unknown>;
interface Call {
  fn: string;
  argv: unknown[];
  assign?: string;
}
type Rule =
  | {
      type: 'endpoint';
      conditions: Call[];
      endpoint: { url: unknown; properties?: Scope; headers?: Record<string, unknown[]> };
    }
  | { type: 'error'; conditions: Call[]; error: unknown }
  | { type: 'tree'; conditions: Call[]; rules: Rule[] };

export interface Ruleset {
  parameters: Record<string, { type: string; builtIn?: string; default?: unknown; required?: boolean }>;
  rules: Rule[];
}
export interface Partitions {
  partitions: { id: string; regionRegex: string; regions: Record<string, unknown>; outputs: Scope }[];
}
export interface AuthScheme {
  name: string;
  signingName?: string;
  signingRegion?: string;
  signingRegionSet?: string[];
  disableDoubleEncoding?: boolean;
}
export interface Endpoint {
  url: string;
  headers: Record<string, string>;
  authSchemes: AuthScheme[] | null;
}

export class EndpointError extends CliError {}

const isObject = (value: unknown): value is Scope =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const TEMPLATE = /\{[a-zA-Z#]+\}/;

class Library {
  constructor(private readonly partitions: Partitions) {}

  resolve(value: unknown, scope: Scope): unknown {
    if (isObject(value) && 'fn' in value) return this.call(value as unknown as Call, scope);
    if (isObject(value) && 'ref' in value) return scope[value.ref as string] ?? null;
    return typeof value === 'string' && TEMPLATE.test(value) ? this.template(value, scope) : value;
  }

  template(text: string, scope: Scope): string {
    return text.replace(/\{\{|\}\}|\{([^{}]+)\}/g, (whole, reference?: string) => {
      if (reference === undefined) return whole[0]!;
      let value: unknown = scope;
      for (const part of reference.split('#')) value = (value as Scope)[part];
      return String(value ?? 'None');
    });
  }

  call(call: Call, scope: Scope): unknown {
    const args = call.argv.map((argument) => this.resolve(argument, scope));
    const run = this.functions[call.fn];
    if (!run) throw new EndpointError(`未知の関数: ${call.fn}`);
    const result = run(...args) ?? null;
    if (call.assign !== undefined) {
      if (call.assign in scope) {
        throw new EndpointError(
          `Assignment ${call.assign} already exists in scoped variables and cannot be overwritten`,
        );
      }
      scope[call.assign] = result;
    }
    return result;
  }

  // biome-ignore lint/suspicious/noExplicitAny: 引数の型は規則の側で決まっている
  private readonly functions: Record<string, (...args: any[]) => unknown> = {
    isSet: (value) => value !== null,
    not: (value) => !value,
    stringEquals: (a, b) => a === b,
    booleanEquals: (a, b) => a === b,
    getAttr: (value, path: string) => getAttribute(value, path),
    isValidHostLabel: (value, subdomains) => isHostLabel(value, subdomains),
    uriEncode: (value) => (value === null ? null : percentEncode(value)),
    parseURL: parseUrl,
    substring: (value: string, start: number, stop: number, reverse: boolean) => {
      // biome-ignore lint/suspicious/noControlCharactersInRegex: ASCII かどうかの判定
      if (start >= stop || value.length < stop || !/^[\x00-\x7f]*$/.test(value)) return null;
      return reverse ? value.slice(value.length - stop, value.length - start) : value.slice(start, stop);
    },
    'aws.partition': (region: string | null) => {
      const all = this.partitions.partitions;
      const found =
        region === null ? undefined : all.find((p) => region in p.regions || new RegExp(p.regionRegex).test(region));
      const partition = found ?? all[0]!;
      return { ...partition.outputs, name: partition.id };
    },
    'aws.parseArn': (value: string | null) => {
      if (!value?.startsWith('arn:')) return null;
      const parts = value.split(':');
      if (parts.length < 6) return null;
      const [, partition, service, region, accountId] = parts;
      const resource = parts.slice(5).join(':');
      if (!partition || !service || !resource) return null;
      return { partition, service, region, accountId, resourceId: resource.replaceAll(':', '/').split('/') };
    },
    'aws.isVirtualHostableS3Bucket': (value, subdomains) => isBucketLabel(value, subdomains),
  };
}

function getAttribute(value: unknown, path: string): unknown {
  let current = value;
  for (const part of path.split('.')) {
    const indexed = /(\w*)\[(\d+)\]/.exec(part);
    if (!indexed) {
      current = (current as Scope)[part];
      continue;
    }
    if (indexed[1]) current = (current as Scope)[indexed[1]];
    return (current as unknown[] | undefined)?.[Number(indexed[2])] ?? null;
  }
  return current;
}

function isHostLabel(value: string | null, subdomains: boolean): boolean {
  if (value === null || (!subdomains && value.includes('.'))) return false;
  if (subdomains) return value.split('.').every((label) => isHostLabel(label, false));
  return /^(?!-)[a-zA-Z\d-]{1,63}(?<!-)$/.test(value);
}

function isBucketLabel(value: string | null, subdomains: boolean): boolean {
  if (value === null || value.length < 3 || value.toLowerCase() !== value || /^\d{1,3}(\.\d{1,3}){3}$/.test(value))
    return false;
  return subdomains ? value.split('.').every((label) => isBucketLabel(label, false)) : isHostLabel(value, false);
}

export interface UrlParts {
  scheme: string;
  authority: string;
  path: string;
  query: string;
}

/** urlsplit。WHATWG の URL と違い、大文字や既定のポートを書き換えない */
export function splitUrl(url: string): UrlParts {
  const found = /^(?:([A-Za-z][A-Za-z0-9+.-]*):)?(?:\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?/.exec(url)!;
  return {
    scheme: (found[1] ?? '').toLowerCase(),
    authority: found[2] ?? '',
    path: found[3] ?? '',
    query: found[4] ?? '',
  };
}

function parseUrl(value: string | null): unknown {
  if (value === null) return null;
  const { scheme, authority, path, query } = splitUrl(value);
  const port = /:([^:\]]*)$/.exec(authority)?.[1];
  if (port && !(/^\d+$/.test(port) && Number(port) <= 65535)) return null;
  if (!['http', 'https'].includes(scheme) || query !== '') return null;
  let normalizedPath = percentEncode(normalizePath(path), '/');
  if (!normalizedPath.endsWith('/')) normalizedPath += '/';
  const host = authority.replace(/^.*@/, '').replace(/:\d*$/, '');
  return {
    scheme,
    authority,
    path,
    normalizedPath,
    isIp: /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || /^\[[0-9a-fA-F:.]+(%[^\]]*)?\]$/.test(host),
  };
}

/** `.` と `..` を取り除く */
export function normalizePath(path: string): string {
  if (path === '') return '/';
  const out: string[] = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return (path.startsWith('/') ? '/' : '') + out.join('/') + (path.endsWith('/') && out.length > 0 ? '/' : '');
}

function checkType(name: string, type: string, value: unknown): void {
  const [matches, expected] = {
    string: [typeof value === 'string', 'str'] as const,
    boolean: [typeof value === 'boolean', 'bool'] as const,
    stringarray: [Array.isArray(value), 'tuple'] as const,
  }[type.toLowerCase()] ?? [true, ''];
  if (!matches) throw new EndpointError(`Value (${name}) is the wrong type. Must be <class '${expected}'>.`);
}

/** 規則を評価する。params は書き換えない */
export function evaluateRules(ruleset: Ruleset, partitions: Partitions, params: Scope): Endpoint {
  const scope: Scope = { ...params };
  for (const [name, spec] of Object.entries(ruleset.parameters)) {
    if (scope[name] === undefined || scope[name] === null) {
      if (spec.default !== undefined) scope[name] = spec.default;
      else if (spec.required) throw new EndpointError(`Cannot find value for required parameter ${name}`);
    } else checkType(name, spec.type, scope[name]);
  }
  const library = new Library(partitions);
  const run = (rule: Rule, variables: Scope): Endpoint | null => {
    for (const condition of rule.conditions) {
      const result = library.call(condition, variables);
      if (result === false || result === null) return null;
    }
    if (rule.type === 'error') throw new EndpointError(String(library.resolve(rule.error, variables)));
    if (rule.type === 'tree') {
      for (const child of rule.rules) {
        const result = run(child, { ...variables });
        if (result) return result;
      }
      return null;
    }
    const expand = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(expand);
      if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand(item)]));
      return typeof value === 'string' && TEMPLATE.test(value) ? library.template(value, variables) : value;
    };
    const properties = expand(rule.endpoint.properties ?? {}) as { authSchemes?: AuthScheme[] };
    return {
      url: String(library.resolve(rule.endpoint.url, variables)),
      headers: Object.fromEntries(
        Object.entries(rule.endpoint.headers ?? {}).map(([name, values]) => [
          name,
          String(library.resolve(values[0], variables)),
        ]),
      ),
      authSchemes: properties.authSchemes ?? null,
    };
  };
  for (const rule of ruleset.rules) {
    const result = run(rule, { ...scope });
    if (result) return result;
  }
  const shown = Object.entries(params).map(
    ([key, value]) => `${key}: ${value === true ? 'True' : value === false ? 'False' : value}`,
  );
  throw new EndpointError(`No endpoint found for parameters:\n${shown.join('\n')}`);
}

export interface Builtins {
  region: string | null;
  fips: boolean;
  dualstack: boolean;
  /** 利用者が指定した接続先 */
  endpoint: string | null;
  accountId: () => string | null;
  accountIdMode: string;
}

/** 操作の入力と設定から、規則に渡す値を集める */
export function ruleParameters(ruleset: Ruleset, operation: OperationModel, params: Dict, builtins: Builtins): Scope {
  const out: Scope = {};
  const fixed = operation.data.staticContextParams ?? {};
  const dynamic = new Map<string, string>();
  for (const [name, member] of operation.input?.members ?? []) {
    if (member.model.contextParam) dynamic.set(member.model.contextParam.name, name);
  }
  const computed = operation.data.operationContextParams ?? {};
  for (const [name, spec] of Object.entries(ruleset.parameters)) {
    let value: unknown = fixed[name]?.value ?? null;
    if (value === null && dynamic.has(name)) value = params.get(dynamic.get(name)!) ?? null;
    if (value === null && computed[name]) value = search(computed[name].path, params as Value);
    if (value === null && spec.builtIn) value = builtin(spec.builtIn, builtins);
    if (value !== null) out[name] = value;
  }
  return out;
}

function builtin(name: string, values: Builtins): unknown {
  switch (name) {
    case 'AWS::Region':
      return values.region;
    case 'AWS::UseFIPS':
      return values.endpoint === null && values.fips;
    case 'AWS::UseDualStack':
      return values.endpoint === null && values.dualstack;
    case 'SDK::Endpoint':
      return values.endpoint;
    case 'AWS::Auth::AccountId':
      return values.accountId();
    case 'AWS::Auth::AccountIdEndpointMode':
      return values.accountIdMode;
    case 'AWS::STS::UseGlobalEndpoint':
      return false;
    default:
      throw new EndpointError(`Unknown builtin variable name: ${name}`);
  }
}

interface LegacyEndpoint {
  hostname?: string;
  dnsSuffix?: string;
  credentialScope?: { region?: string; service?: string };
  variants?: (LegacyEndpoint & { tags: string[] })[];
  [key: string]: unknown;
}
export interface LegacyData {
  partitions: {
    partition: string;
    dnsSuffix: string;
    regionRegex?: string;
    regions: Record<string, unknown>;
    defaults?: LegacyEndpoint;
    services: Record<
      string,
      {
        endpoints: Record<string, LegacyEndpoint>;
        defaults?: LegacyEndpoint;
        partitionEndpoint?: string;
        isRegionalized?: boolean;
      }
    >;
  }[];
}

export const noRegion = () =>
  new CliError(
    'You must specify a region. You can also configure your region by running "aws configure".',
    EXIT.configuration,
    'NoRegion',
  );

export interface LegacyResult {
  /** 規則に渡すリージョン。region が無いときはサービスの既定 */
  endpointName: string;
  signingRegion: string;
  signingName: string | null;
}

const WITHOUT_DUALSTACK = ['aws-iso', 'aws-iso-b'];

/** endpoints.json から、リージョンの補完と署名の範囲を求める */
export function resolveLegacy(
  data: LegacyData,
  service: string,
  region: string | null,
  options: { fips: boolean; dualstack: boolean; customEndpoint: boolean },
): LegacyResult {
  const matches = (partition: LegacyData['partitions'][number], name: string) =>
    name in partition.regions || (partition.regionRegex !== undefined && new RegExp(partition.regionRegex).test(name));
  const variantError = (tags: string[], message: string) =>
    new CliError(
      `Unable to construct a modeled endpoint with the following variant(s) [${tags.map((t) => `'${t}'`).join(', ')}]: ${message}`,
    );

  const attempt = (partition: LegacyData['partitions'][number], force: boolean): LegacyResult | null => {
    if (options.dualstack && WITHOUT_DUALSTACK.includes(partition.partition)) {
      throw variantError(
        ['dualstack'],
        `Dualstack endpoints are currently not supported for ${partition.partition} partition`,
      );
    }
    const definition = partition.services[service] ?? { endpoints: {} };
    const wanted = region ?? definition.partitionEndpoint;
    if (wanted === undefined) throw noRegion();
    let name = wanted;
    if (!(wanted in definition.endpoints)) {
      if (!matches(partition, wanted) && !force) return null;
      if (definition.partitionEndpoint && definition.isRegionalized === false) name = definition.partitionEndpoint;
    }
    const layers = [definition.endpoints[name] ?? {}, definition.defaults ?? {}, partition.defaults ?? {}];
    const tags = [...(options.dualstack ? ['dualstack'] : []), ...(options.fips ? ['fips'] : [])];
    const variants =
      tags.length === 0
        ? []
        : layers.flatMap(
            (layer) =>
              layer.variants?.find((v) => v.tags.length === tags.length && tags.every((t) => v.tags.includes(t))) ?? [],
          );
    if (tags.length > 0 && variants.length === 0) {
      throw variantError(tags, `Endpoint does not exist for ${service} in region ${name}`);
    }
    const scope = [...variants, ...layers].find((layer) => layer.credentialScope)?.credentialScope ?? {};
    // 接続先を指定したときは、署名のリージョンを補正しない
    if (options.customEndpoint)
      return { endpointName: region ?? '', signingRegion: region ?? '', signingName: scope.service ?? null };
    return { endpointName: name, signingRegion: scope.region ?? name, signingName: scope.service ?? null };
  };

  for (const partition of data.partitions) {
    if (options.dualstack && WITHOUT_DUALSTACK.includes(partition.partition)) continue;
    const result = attempt(partition, false);
    if (result) return result;
  }
  return attempt(
    data.partitions.find((p) => p.partition === 'aws')!,
    true,
  )!;
}
