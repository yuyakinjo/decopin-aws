/** 設定ファイル、環境変数、コマンドラインの設定を、決まった順番で引く */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { CliError } from './errors.ts';
import { parseInteger, shellSplit } from './python.ts';

export type Environment = Record<string, string | undefined>;
export type Section = Map<string, string | Map<string, string>>;

/** 未定義の変数はそのまま残す */
export function expandVariables(text: string, env: Environment): string {
  return text.replace(
    /\$(?:(\w+)|\{([^}]*)\})/g,
    (whole, bare?: string, braced?: string) => env[(bare ?? braced)!] ?? whole,
  );
}

export function expandUser(path: string, env: Environment): string {
  return /^~(?=\/|$)/.test(path) ? `${(env.HOME ?? homedir()).replace(/\/+$/, '')}${path.slice(1)}` || '/' : path;
}

const isFile = (path: string) => existsSync(path) && statSync(path).isFile();

/** configparser.RawConfigParser。ファイルが無ければ null */
export function readIni(file: string, env: Environment): Map<string, Section> | null {
  const path = expandUser(expandVariables(file, env), env);
  if (!isFile(path)) return null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
    return parseIni(text);
  } catch {
    throw new CliError(`Unable to parse config file: ${path}`);
  }
}

export function parseIni(text: string): Map<string, Section> {
  const sections = new Map<string, Map<string, string[]>>();
  let section: Map<string, string[]> | null = null;
  let option: string[] | null = null;
  let indent = 0;
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.trim();
    const comment = /^[#;]/.test(line);
    if (line === '' || comment) {
      // 空行は値の一部になり得る。最後の空行は後で落とす
      if (!comment && section && option) option.push('');
      continue;
    }
    const level = raw.length - raw.trimStart().length;
    if (section && option && level > indent) {
      option.push(line);
      continue;
    }
    indent = level;
    const header = /^\[(.+)\]/.exec(line);
    if (header) {
      if (sections.has(header[1]!)) throw new Error('DuplicateSectionError');
      section = new Map();
      sections.set(header[1]!, section);
      option = null;
      continue;
    }
    const pair = /^(.*?)\s*[=:]\s*(.*)$/.exec(line);
    if (!section || !pair || pair[1] === '') throw new Error('ParsingError');
    const name = pair[1]!.trimEnd().toLowerCase();
    if (section.has(name)) throw new Error('DuplicateOptionError');
    option = [pair[2]!];
    section.set(name, option);
  }

  const defaults = sections.get('DEFAULT') ?? new Map<string, string[]>();
  sections.delete('DEFAULT');
  return new Map(
    [...sections].map(([name, options]) => [
      name,
      new Map(
        [...options, ...[...defaults].filter(([key]) => !options.has(key))].map(([key, lines]) => {
          const value = lines.join('\n').trimEnd();
          return [key, value.startsWith('\n') ? nested(value) : value];
        }),
      ),
    ]),
  );
}

function nested(value: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of value
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)) {
    const at = line.indexOf('=');
    if (at < 0) throw new Error('not enough values to unpack');
    out.set(line.slice(0, at).trim(), line.slice(at + 1).trim());
  }
  return out;
}

export interface FileConfig {
  profiles: Map<string, Section>;
  services: Map<string, Section>;
}

/** `[profile 名前]` と `[services 名前]` を取り出す */
export function readConfigFile(file: string, env: Environment): FileConfig | null {
  const parsed = readIni(file, env);
  if (!parsed) return null;
  const config: FileConfig = { profiles: new Map(), services: new Map() };
  for (const [key, values] of parsed) {
    const target = key.startsWith('profile') ? config.profiles : key.startsWith('services') ? config.services : null;
    if (key === 'default') config.profiles.set(key, values);
    if (!target) continue;
    let parts: string[];
    try {
      parts = shellSplit(key);
    } catch {
      continue;
    }
    if (parts.length === 2) target.set(parts[1]!, values);
  }
  return config;
}

interface Variable {
  /** 設定ファイルでの名前 */
  key?: string;
  env?: string[];
  fallback?: string;
}

const VARIABLES = {
  config_file: { env: ['AWS_CONFIG_FILE'], fallback: '~/.aws/config' },
  credentials_file: { env: ['AWS_SHARED_CREDENTIALS_FILE'], fallback: '~/.aws/credentials' },
  region: { key: 'region', env: ['AWS_REGION', 'AWS_DEFAULT_REGION'] },
  output: { key: 'output', env: ['AWS_DEFAULT_OUTPUT'], fallback: 'json' },
  cli_binary_format: { key: 'cli_binary_format', fallback: 'base64' },
  cli_auto_prompt: { key: 'cli_auto_prompt', env: ['AWS_CLI_AUTO_PROMPT'], fallback: 'off' },
  cli_error_format: { key: 'cli_error_format', env: ['AWS_CLI_ERROR_FORMAT'], fallback: 'enhanced' },
  cli_timestamp_format: { key: 'cli_timestamp_format', fallback: 'iso8601' },
  ca_bundle: { key: 'ca_bundle', env: ['AWS_CA_BUNDLE'] },
  use_dualstack_endpoint: { key: 'use_dualstack_endpoint', env: ['AWS_USE_DUALSTACK_ENDPOINT'] },
  use_fips_endpoint: { key: 'use_fips_endpoint', env: ['AWS_USE_FIPS_ENDPOINT'] },
  ignore_configured_endpoint_urls: {
    key: 'ignore_configured_endpoint_urls',
    env: ['AWS_IGNORE_CONFIGURED_ENDPOINT_URLS'],
  },
  endpoint_discovery_enabled: {
    key: 'endpoint_discovery_enabled',
    env: ['AWS_ENDPOINT_DISCOVERY_ENABLED'],
    fallback: 'auto',
  },
  retry_mode: { key: 'retry_mode', env: ['AWS_RETRY_MODE'], fallback: 'standard' },
  max_attempts: { key: 'max_attempts', env: ['AWS_MAX_ATTEMPTS'] },
  request_min_compression_size_bytes: {
    key: 'request_min_compression_size_bytes',
    env: ['AWS_REQUEST_MIN_COMPRESSION_SIZE_BYTES'],
    fallback: '10240',
  },
  disable_request_compression: { key: 'disable_request_compression', env: ['AWS_DISABLE_REQUEST_COMPRESSION'] },
  account_id_endpoint_mode: {
    key: 'account_id_endpoint_mode',
    env: ['AWS_ACCOUNT_ID_ENDPOINT_MODE'],
    fallback: 'preferred',
  },
  disable_host_prefix_injection: { key: 'disable_host_prefix_injection', env: ['AWS_DISABLE_HOST_PREFIX_INJECTION'] },
  auth_scheme_preference: { key: 'auth_scheme_preference', env: ['AWS_AUTH_SCHEME_PREFERENCE'] },
} satisfies Record<string, Variable>;

export type VariableName = keyof typeof VARIABLES;

export class Settings {
  private files: FileConfig | null = null;

  constructor(
    readonly env: Environment,
    /** `--profile` */
    readonly explicitProfile: string | null = null,
  ) {}

  get profileName(): string | null {
    return this.explicitProfile ?? this.env.AWS_PROFILE ?? this.env.AWS_DEFAULT_PROFILE ?? null;
  }

  /** 認証情報ファイルの値は、設定ファイルの同じプロファイルの値より強い */
  get config(): FileConfig {
    if (!this.files) {
      const files = readConfigFile(this.path('config_file'), this.env) ?? { profiles: new Map(), services: new Map() };
      for (const [name, values] of readIni(this.path('credentials_file'), this.env) ?? []) {
        files.profiles.set(name, new Map([...(files.profiles.get(name) ?? []), ...values]));
      }
      this.files = files;
    }
    return this.files;
  }

  get profile(): Section {
    const name = this.profileName;
    if (name === null) return this.config.profiles.get('default') ?? new Map();
    const found = this.config.profiles.get(name);
    if (!found) throw new CliError(`The config profile (${name}) could not be found`);
    return found;
  }

  path(name: 'config_file' | 'credentials_file'): string {
    return this.environment(VARIABLES[name].env) ?? VARIABLES[name].fallback;
  }

  private environment(names: readonly string[]): string | undefined {
    for (const name of names) if (this.env[name] !== undefined) return this.env[name];
    return undefined;
  }

  get(name: VariableName): string | null {
    const variable: Variable = VARIABLES[name];
    const fromEnvironment = this.environment(variable.env ?? []);
    if (fromEnvironment !== undefined) return fromEnvironment;
    return (variable.key && this.text(variable.key)) ?? variable.fallback ?? null;
  }

  /** プロファイルの、入れ子でない値 */
  text(key: string): string | undefined {
    const value = this.profile.get(key);
    return typeof value === 'string' ? value : undefined;
  }

  flag(name: VariableName): boolean {
    return this.get(name)?.toLowerCase() === 'true';
  }

  integer(name: VariableName): number | null {
    const value = this.get(name);
    return value === null ? null : Number(parseInteger(value));
  }

  /** ページャー。空文字は「使わない」 */
  get pager(): string {
    return this.env.AWS_PAGER ?? this.text('cli_pager') ?? this.env.PAGER ?? 'less';
  }

  /** serviceId は `Cognito Identity` の形 */
  endpointUrl(serviceId: string): string | null {
    if (this.flag('ignore_configured_endpoint_urls')) return null;
    const name = serviceId.replace(/[ -]/g, '_');
    const direct = this.env[`AWS_ENDPOINT_URL_${name.toUpperCase()}`] ?? this.env.AWS_ENDPOINT_URL;
    if (direct !== undefined) return direct;
    const section = this.text('services');
    if (section !== undefined) {
      const services = this.config.services.get(section);
      if (!services) {
        throw new CliError(
          `The profile is configured to use the services section but the "${section}" services configuration does not exist.`,
        );
      }
      const service = services.get(name.toLowerCase());
      const url = service instanceof Map ? service.get('endpoint_url') : undefined;
      if (url !== undefined) return url;
    }
    return this.text('endpoint_url') ?? null;
  }
}
