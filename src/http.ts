/** 1 回の HTTP のやり取り。送るヘッダーは呼び出し側が全て決める */
import { readFileSync } from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import type { Environment } from './config.ts';
import { splitUrl } from './endpoints.ts';
import { CliError, Unsupported } from './errors.ts';
import type { WireResponse } from './protocols/protocol.ts';

/** 応答を受け取れなかった。再試行の対象になる */
export class TransportError extends CliError {}

export interface HttpOptions {
  /** false は証明書を確かめない。文字列は CA の束のファイル */
  verify: boolean | string;
  /** 秒。null は無制限 */
  connectTimeout: number | null;
  readTimeout: number | null;
}

const TLS_ERROR = /^(ERR_TLS|ERR_SSL|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO|EPROTO|ERR_OSSL)/;
const CLOSED = new Set(['ECONNRESET', 'EPIPE', 'ECONNABORTED', 'ERR_STREAM_PREMATURE_CLOSE', 'HPE_INVALID_CONSTANT']);

export function send(
  request: { method: string; url: string; headers: Map<string, string>; body: Uint8Array },
  options: HttpOptions,
): Promise<WireResponse> {
  const { url } = request;
  const secure = splitUrl(url).scheme === 'https';
  const target = hostAndPort(url);
  const ca = typeof options.verify === 'string' ? readBundle(options.verify) : undefined;
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (seconds: number | null, message: string) => {
      clearTimeout(timer);
      if (seconds === null) return;
      timer = setTimeout(() => {
        reject(new TransportError(`${message} timeout on endpoint URL: "${url}"`));
        outgoing.destroy();
      }, seconds * 1000);
    };
    const fail = (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(new TransportError(describe(error, url)));
    };
    const outgoing = (secure ? https : http).request(
      {
        method: request.method,
        hostname: target.host,
        port: target.port ?? (secure ? 443 : 80),
        // 署名した文字列をそのまま送る
        path: url.slice(url.indexOf('/', url.indexOf('//') + 2)),
        headers: Object.fromEntries(request.headers),
        agent: false,
        ...(secure ? { rejectUnauthorized: options.verify !== false, ...(ca && { ca }) } : {}),
      },
      (incoming) => {
        const chunks: Uint8Array[] = [];
        arm(options.readTimeout, 'Read');
        incoming.on('data', (chunk: Uint8Array) => {
          chunks.push(chunk);
          arm(options.readTimeout, 'Read');
        });
        incoming.on('error', fail);
        incoming.on('aborted', () => fail(Object.assign(new Error('aborted'), { code: 'ECONNRESET' })));
        incoming.on('end', () => {
          clearTimeout(timer);
          const headers = new Map(
            Object.entries(incoming.headers).map(([key, value]) => [
              key,
              Array.isArray(value) ? value.join(', ') : (value ?? ''),
            ]),
          );
          resolve({ status: incoming.statusCode ?? 0, headers, body: new Uint8Array(Buffer.concat(chunks)) });
        });
      },
    );
    outgoing.removeHeader('Connection'); // 上流は送らない
    outgoing.on('socket', (socket) => {
      const ready = secure ? 'secureConnect' : 'connect';
      if (socket.connecting) socket.once(ready, () => arm(options.readTimeout, 'Read'));
      else arm(options.readTimeout, 'Read');
    });
    outgoing.on('error', fail);
    arm(options.connectTimeout, 'Connect');
    outgoing.end(request.body);
  });
}

/** WHATWG の URL は `sync-127.0.0.1` のようなホスト名を断るので使わない */
function hostAndPort(url: string): { host: string; port: number | null } {
  const [, host, port] = /^(?:.*@)?(.*?)(?::(\d*))?$/.exec(splitUrl(url).authority)!;
  return { host: host!.replace(/^\[|\]$/g, ''), port: port ? Number(port) : null };
}

function readBundle(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    throw new CliError(`Could not find a suitable TLS CA certificate bundle, invalid path: ${path}`);
  }
}

function describe(error: NodeJS.ErrnoException, url: string): string {
  const code = error.code ?? '';
  if (TLS_ERROR.test(code) || /certificate/i.test(error.message))
    return `SSL validation failed for ${url} ${error.message}`;
  if (CLOSED.has(code)) return `Connection was closed before we received a valid response from endpoint URL: "${url}".`;
  return `Could not connect to the endpoint URL: "${url}"`;
}

/** プロキシは未対応。黙って直接つながず、止める */
export function rejectProxy(url: string, env: Environment): void {
  const { scheme } = splitUrl(url);
  const proxy = env[`${scheme}_proxy`] ?? env[`${scheme.toUpperCase()}_PROXY`] ?? env.all_proxy ?? env.ALL_PROXY;
  if (!proxy) return;
  const host = hostAndPort(url).host.toLowerCase();
  const bypass = (env.no_proxy ?? env.NO_PROXY ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase().replace(/^\./, ''))
    .filter(Boolean);
  if (bypass.some((entry) => entry === '*' || host === entry || host.endsWith(`.${entry}`))) return;
  throw new Unsupported('プロキシ経由の通信');
}
