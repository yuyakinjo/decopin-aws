/** 署名バージョン 4 */
import { createHash, createHmac } from 'node:crypto';
import { normalizePath, splitUrl } from './endpoints.ts';
import { percentEncode } from './python.ts';

export interface Credentials {
  accessKey: string;
  secretKey: string;
  token: string | null;
  accountId: string | null;
}

export interface SignableRequest {
  method: string;
  url: string;
  headers: Map<string, string>;
  body: Uint8Array;
}

/** 途中の経路で変わり得るので署名しないヘッダー */
const UNSIGNED = new Set([
  'connection',
  'expect',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'user-agent',
  'x-amzn-trace-id',
]);

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Uint8Array, data: string) => createHmac('sha256', key).update(data).digest();

/** `20150830T123600Z` */
export const amzDate = (now: Date) => now.toISOString().replace(/[-:]|\.\d{3}/g, '');

/** 既定以外のポートだけを付けたホスト名 */
export function hostHeader(url: string): string {
  const { scheme, authority } = splitUrl(url);
  const found = /^(?:.*@)?(\[[^\]]*\]|[^:]*)(?::(\d+))?$/.exec(authority);
  const host = (found?.[1] ?? authority).toLowerCase();
  const standard = scheme === 'https' ? '443' : '80';
  return found?.[2] && found[2] !== standard ? `${host}:${found[2]}` : host;
}

export interface SigningScope {
  region: string;
  service: string;
  /** false なら、https のときだけ本文を署名に含めない */
  signPayload?: boolean;
}

export function canonicalRequest(
  request: SignableRequest,
  signPayload = true,
): { text: string; signedHeaders: string } {
  const { path, query, scheme } = splitUrl(request.url);
  const headers = new Map<string, string>();
  for (const [name, value] of request.headers) {
    const key = name.toLowerCase();
    if (!UNSIGNED.has(key)) headers.set(key, value.split(/\s+/).filter(Boolean).join(' '));
  }
  if (!headers.has('host')) headers.set('host', hostHeader(request.url));
  const names = [...headers.keys()].sort();
  const pairs =
    query === ''
      ? []
      : query.split('&').map((pair) => {
          const at = pair.indexOf('=');
          return at < 0 ? [pair, ''] : [pair.slice(0, at), pair.slice(at + 1)];
        });
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  pairs.sort((a, b) => order(a[0]!, b[0]!) || order(a[1]!, b[1]!));
  const signedHeaders = names.join(';');
  const payload =
    headers.get('x-amz-content-sha256') ??
    (scheme === 'https' && !signPayload ? 'UNSIGNED-PAYLOAD' : sha256(request.body));
  const text = [
    request.method.toUpperCase(),
    percentEncode(normalizePath(path), '/~'),
    pairs.map(([key, value]) => `${key}=${value}`).join('&'),
    ...names.map((name) => `${name}:${headers.get(name)}`),
    '',
    signedHeaders,
    payload,
  ].join('\n');
  return { text, signedHeaders };
}

export function stringToSign(canonical: string, date: string, scope: SigningScope): string {
  return [
    'AWS4-HMAC-SHA256',
    date,
    `${date.slice(0, 8)}/${scope.region}/${scope.service}/aws4_request`,
    sha256(canonical),
  ].join('\n');
}

/** headers に日付、トークン、署名を足す */
export function sign(request: SignableRequest, credentials: Credentials, scope: SigningScope, now: Date): void {
  const date = amzDate(now);
  const { headers } = request;
  headers.set('X-Amz-Date', date);
  if (credentials.token) headers.set('X-Amz-Security-Token', credentials.token);
  if (scope.signPayload === false) headers.set('X-Amz-Content-SHA256', 'UNSIGNED-PAYLOAD');
  const { text, signedHeaders } = canonicalRequest(request, scope.signPayload);
  const key = [scope.region, scope.service, 'aws4_request'].reduce<Uint8Array>(
    (previous, part) => hmac(previous, part),
    hmac(`AWS4${credentials.secretKey}`, date.slice(0, 8)),
  );
  const signature = createHmac('sha256', key)
    .update(stringToSign(text, date, scope))
    .digest('hex');
  headers.set(
    'Authorization',
    `AWS4-HMAC-SHA256 Credential=${credentials.accessKey}/${date.slice(0, 8)}/${scope.region}/${scope.service}/aws4_request, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  );
}
