/** どのコマンドにも付けられる引数 (awscli/data/cli.json と customizations/globalargs.py) */
import type { Action } from './argparse.ts';
import type { Settings } from './config.ts';
import { splitUrl } from './endpoints.ts';
import { paramValidation } from './errors.ts';
import type { HttpOptions } from './http.ts';
import { compile, type Query } from './jmespath.ts';
import { FORMATS } from './output/format.ts';
import type { Value } from './python.ts';
import { toInteger } from './shorthand.ts';

/** `--version` が現れた */
export class VersionRequested extends Error {}

const text = (name: string, choices?: string[], dest = name.replaceAll('-', '_')): Action => ({
  flag: `--${name}`,
  dest,
  nargs: null,
  required: false,
  choices,
});
const flag = (name: string, value = true, dest = name.replaceAll('-', '_')): Action => ({
  flag: `--${name}`,
  dest,
  nargs: 0,
  required: false,
  constant: value,
  fallback: !value,
});

export const GLOBAL_ACTIONS: Action[] = [
  flag('debug'),
  text('endpoint-url'),
  flag('no-verify-ssl', false, 'verify_ssl'),
  flag('no-paginate', false, 'paginate'),
  text('output', FORMATS),
  text('query'),
  text('profile'),
  text('region'),
  {
    ...flag('version'),
    onSeen: () => {
      throw new VersionRequested();
    },
  },
  { ...text('color', ['on', 'off', 'auto']), fallback: 'auto' },
  flag('no-sign-request', false, 'sign_request'),
  text('ca-bundle'),
  text('cli-read-timeout', undefined, 'read_timeout'),
  text('cli-connect-timeout', undefined, 'connect_timeout'),
  text('cli-binary-format', ['base64', 'raw-in-base64-out']),
  flag('no-cli-pager'),
  flag('cli-auto-prompt'),
  flag('no-cli-auto-prompt'),
  text('cli-error-format', ['legacy', 'json', 'yaml', 'text', 'table', 'enhanced']),
  flag('help'),
];
/** 書き間違いの候補に出す名前 */
export const GLOBAL_NAMES = GLOBAL_ACTIONS.map((action) => action.flag!.slice(2));

export interface Globals {
  endpointUrl: string | null;
  paginate: boolean;
  output: string | null;
  query: Query | null;
  profile: string | null;
  region: string | null;
  color: string;
  sign: boolean;
  /** 指定が無ければ null。設定ファイルの ca_bundle を見る */
  verify: boolean | string | null;
  timeouts: Pick<HttpOptions, 'connectTimeout' | 'readTimeout'>;
  binaryFormat: string | null;
  pager: boolean;
  errorFormat: string | null;
}

export function resolveGlobals(values: Map<string, Value>): Globals {
  const string = (name: string) => (values.get(name) as string | null | undefined) ?? null;
  const expression = string('query');
  let query: Query | null = null;
  try {
    if (expression !== null) query = compile(expression);
  } catch (error) {
    throw paramValidation(`Bad value for --query ${expression}: ${(error as Error).message}`);
  }
  const endpointUrl = string('endpoint_url');
  if (endpointUrl !== null && !splitUrl(endpointUrl).scheme) {
    throw paramValidation(
      `Bad value for --endpoint-url "${endpointUrl}": scheme is missing.  Must be of the form http://<hostname>/ or https://<hostname>/`,
    );
  }
  const seconds = (name: string) => Number(toInteger(string(name) ?? 60n)) || null;
  return {
    endpointUrl,
    paginate: values.get('paginate') as boolean,
    output: string('output'),
    query,
    profile: string('profile') || null,
    region: string('region') || null,
    color: string('color')!,
    sign: values.get('sign_request') as boolean,
    verify: values.get('verify_ssl') === false ? false : string('ca_bundle'),
    timeouts: { readTimeout: seconds('read_timeout'), connectTimeout: seconds('connect_timeout') },
    binaryFormat: string('cli_binary_format'),
    pager: values.get('no_cli_pager') !== true,
    errorFormat: string('cli_error_format'),
  };
}

/** 対話で引数を尋ねるか */
export function autoPrompt(args: string[], settings: Settings): string {
  const [on, off] = ['--cli-auto-prompt', '--no-cli-auto-prompt'].map((name) => args.includes(name));
  if (on && off) {
    throw paramValidation('Both --cli-auto-prompt and --no-cli-auto-prompt cannot be specified at the same time.');
  }
  if (off || ['help', '--help', '--version'].some((name) => args.includes(name))) return 'off';
  if (on) return 'on';
  try {
    return settings.get('cli_auto_prompt')!.toLowerCase();
  } catch {
    return 'off'; // プロファイルが無い
  }
}
