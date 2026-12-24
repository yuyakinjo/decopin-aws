/** 認証情報を、上流と同じ順番で探す */
import { readConfigFile, readIni, type Section, type Settings } from './config.ts';
import { CliError, EXIT, Unsupported } from './errors.ts';
import { isDict, loads, shellSplit, str, type Dict } from './python.ts';
import type { Credentials } from './sigv4.ts';

const partial = (provider: string, name: string) =>
  new CliError(`Partial credentials found in ${provider}, missing: ${name}`);
const failed = (message: string) => new CliError(`Error when retrieving credentials from custom-process: ${message}`);

export const noCredentials = () =>
  new CliError(
    'Unable to locate credentials. You can configure credentials by running "aws login".',
    EXIT.configuration,
    'NoCredentials',
  );

/**
 * 見つからなければ null。
 * EC2 のインスタンスの認証情報 (IMDS) はまだ見ない。ほかの未対応の方法は、設定されていれば止まる。
 */
export async function loadCredentials(settings: Settings): Promise<Credentials | null> {
  const { env } = settings;
  const name = settings.profileName ?? 'default';
  const profile = settings.config.profiles.get(name) ?? (new Map() as Section);

  if (settings.explicitProfile === null && env.AWS_ACCESS_KEY_ID) {
    if (!env.AWS_SECRET_ACCESS_KEY) throw partial('env', 'AWS_SECRET_ACCESS_KEY');
    return {
      accessKey: env.AWS_ACCESS_KEY_ID,
      secretKey: env.AWS_SECRET_ACCESS_KEY,
      token: env.AWS_SECURITY_TOKEN || env.AWS_SESSION_TOKEN || null,
      accountId: env.AWS_ACCOUNT_ID || null,
    };
  }
  if (profile.has('role_arn') && !profile.has('web_identity_token_file'))
    throw new Unsupported('role_arn による AssumeRole');
  if (
    profile.has('web_identity_token_file') ||
    (settings.explicitProfile === null && env.AWS_WEB_IDENTITY_TOKEN_FILE)
  ) {
    throw new Unsupported('Web ID トークンによる AssumeRole');
  }
  if (['sso_session', 'sso_start_url', 'sso_account_id', 'sso_role_name'].some((key) => profile.has(key))) {
    throw new Unsupported('IAM Identity Center (SSO) の認証情報');
  }

  const shared = readIni(settings.path('credentials_file'), env)?.get(name);
  if (shared?.has('aws_access_key_id')) return fromSection(shared, 'shared-credentials-file');
  if (profile.has('login_session')) throw new Unsupported('aws login の認証情報');
  const process = profile.get('credential_process');
  if (typeof process === 'string') return fromProcess(process, profile);
  const config = readConfigFile(settings.path('config_file'), env)?.profiles.get(name);
  if (config?.has('aws_access_key_id')) return fromSection(config, 'config-file');

  if (env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI || env.AWS_CONTAINER_CREDENTIALS_FULL_URI) {
    throw new Unsupported('コンテナの認証情報');
  }
  return null;
}

function fromSection(section: Section, provider: string): Credentials {
  const text = (key: string) => {
    const value = section.get(key);
    return typeof value === 'string' ? value : null;
  };
  const secretKey = text('aws_secret_access_key');
  if (secretKey === null) throw partial(provider, 'aws_secret_access_key');
  return {
    accessKey: text('aws_access_key_id') ?? '',
    secretKey,
    token: text('aws_security_token') ?? text('aws_session_token'),
    accountId: text('aws_account_id'),
  };
}

async function fromProcess(command: string, profile: Section): Promise<Credentials> {
  const words = shellSplit(command);
  let child;
  try {
    child = Bun.spawn(words, { stdout: 'pipe', stderr: 'pipe', stdin: 'inherit' });
  } catch {
    throw new CliError(`[Errno 2] No such file or directory: '${words[0]}'`);
  }
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw failed(err);
  const parsed = loads(out);
  if (!isDict(parsed)) throw new CliError('credential_process の出力が JSON のオブジェクトではありません');
  const version = parsed.get('Version');
  if (version !== 1n && version !== 1) {
    throw failed(
      `Unsupported version '${version === undefined ? '<Version key not provided>' : str(version)}' for credential process provider, supported versions: 1`,
    );
  }
  const required = (key: string, source: Dict) => {
    if (!source.has(key)) throw failed(`Missing required key in response: '${key}'`);
    return str(source.get(key)!);
  };
  const optional = (key: string) => (parsed.get(key) ? str(parsed.get(key)!) : null);
  const configured = profile.get('aws_account_id');
  return {
    accessKey: required('AccessKeyId', parsed),
    secretKey: required('SecretAccessKey', parsed),
    token: optional('SessionToken'),
    accountId: optional('AccountId') ?? (typeof configured === 'string' ? configured : null),
  };
}
