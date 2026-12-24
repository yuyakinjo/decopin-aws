/** 1 つのサービスへの呼び出し。接続先の決定、直列化、署名、送信、再試行、応答の解釈 */
import { STATUS_CODES } from 'node:http';
import { gzipSync } from 'node:zlib';
import type { Settings } from './config.ts';
import { noCredentials } from './credentials.ts';
import { loadLegacyEndpoints, loadPartitions, loadRuleset } from './data.ts';
import {
  EndpointError,
  evaluateRules,
  noRegion,
  resolveLegacy,
  ruleParameters,
  splitUrl,
  type AuthScheme,
  type Endpoint,
  type LegacyResult,
} from './endpoints.ts';
import { CliError, ClientError, Unsupported } from './errors.ts';
import { rejectProxy, send, TransportError, type HttpOptions } from './http.ts';
import { resolveAuthPreference, resolveAuthType, type OperationModel, type ServiceModel } from './model.ts';
import type { ParseOptions, Protocol, WireRequest, WireResponse } from './protocols/protocol.ts';
import { adjustParameters, adjustRequest, rejectOperation } from './customizations.ts';
import { jsonProtocol } from './protocols/json.ts';
import { restJsonProtocol } from './protocols/rest-json.ts';
import { isDict, percentEncode, truthy, type Dict, type Value } from './python.ts';
import { hostHeader, sign, type Credentials } from './sigv4.ts';
import { validate } from './validate.ts';

export interface ClientOptions {
  region: string | null;
  endpointUrl: string | null;
  signed: boolean;
  credentials: Credentials | null;
  http: HttpOptions;
  parse: ParseOptions;
  userAgent: string;
  sleep?: (seconds: number) => Promise<void>;
  /** 応答を作り物で済ませる (`--generate-cli-skeleton output`) */
  stub?: (operation: OperationModel) => Dict;
}

const PROTOCOLS: Record<string, Protocol> = { json: jsonProtocol, 'rest-json': restJsonProtocol };

/** botocore が選ぶ順に探す。未対応の方式なら null */
export function selectProtocol(service: ServiceModel): Protocol | null {
  const { protocols, protocol } = service.metadata;
  const name = ['json', 'rest-json', 'rest-xml', 'smithy-rpc-v2-cbor', 'query', 'ec2'].find((p) =>
    (protocols ?? [protocol]).includes(p),
  );
  return (name !== undefined && PROTOCOLS[name]) || null;
}

/** エンドポイントと、操作のパスとクエリを合わせる */
export function joinUrl(endpoint: string, request: Pick<WireRequest, 'path' | 'query' | 'hostPrefix'>): string {
  const base = splitUrl(endpoint);
  let path: string;
  if (request.path === '' || request.path === '/') path = base.path || '/';
  else if (base.path.endsWith('/') && request.path.startsWith('/')) path = base.path.slice(0, -1) + request.path;
  else path = base.path + request.path;
  const url = `${base.scheme}://${request.hostPrefix ?? ''}${base.authority}${path}${base.query ? `?${base.query}` : ''}`;
  if (request.query === null) return url;
  const query = request.query.map(([key, value]) => `${percentEncode(key)}=${percentEncode(value)}`).join('&');
  return `${url}${url.includes('?') ? '&' : '?'}${query}`;
}

function checkRegion(region: string | null): void {
  if (region !== null && !/^(?![0-9]+$)(?!-)[a-zA-Z0-9-]{0,63}(?<!-)$/.test(region)) {
    throw new CliError(`Provided region_name '${region}' doesn't match a supported format.`);
  }
}

function checkEndpointUrl(url: string): void {
  const { authority } = splitUrl(url);
  const host = authority.replace(/^.*@/, '').replace(/:\d*$/, '').replace(/\.$/, '');
  const label = /^((?!-)[A-Z\d_-]{1,63}(?<!-)\.)*((?!-)[A-Z\d_-]{1,63}(?<!-))$/i;
  const valid =
    !/[\t\r\n]/.test(url) && host.length <= 255 && (label.test(host) || /^\[[0-9a-f:.]+(%[^\]]+)?\]$/i.test(host));
  if (!valid) throw new CliError(`Invalid endpoint: ${url}`);
}

const TRANSIENT_CODES = new Set(['RequestTimeout', 'RequestTimeoutException', 'PriorRequestNotComplete']);
const TRANSIENT_STATUS = new Set([500, 502, 503, 504]);
const THROTTLED_CODES = new Set([
  'Throttling',
  'ThrottlingException',
  'ThrottledException',
  'RequestThrottledException',
  'TooManyRequestsException',
  'ProvisionedThroughputExceededException',
  'TransactionInProgressException',
  'RequestLimitExceeded',
  'BandwidthLimitExceeded',
  'LimitExceededException',
  'RequestThrottled',
  'SlowDown',
  'PriorRequestNotComplete',
  'EC2ThrottledException',
]);
const EXPIRED_CODES = new Set(['ExpiredToken', 'ExpiredTokenException']);
const DYNAMODB = new Set(['dynamodb', 'dynamodb-streams']);
const LONG_POLLING: Record<string, string[]> = {
  sqs: ['ReceiveMessage'],
  sfn: ['GetActivityTask'],
  swf: ['PollForActivityTask', 'PollForDecisionTask'],
  kinesis: ['ReceiveQueueRecords', 'ReceiveDeadLetterQueueRecords'],
};

interface Attempt {
  response: WireResponse | null;
  parsed: Dict | null;
  error: Error | null;
}

export class Client {
  private readonly protocol: Protocol;
  private readonly region: string | null;
  private readonly endpointUrl: string | null;
  private readonly legacy: LegacyResult;
  private readonly fips: boolean;
  private readonly dualstack: boolean;
  private readonly accountIdMode: string;
  private readonly maxAttempts: number;
  private readonly compressionThreshold: number;
  private readonly sleep: (seconds: number) => Promise<void>;
  /** 再試行に使える残り。ページをまたいで共有する */
  private quota = 500;

  constructor(
    private readonly service: ServiceModel,
    private readonly settings: Settings,
    private readonly options: ClientOptions,
  ) {
    const protocol = selectProtocol(service);
    if (!protocol) throw new Unsupported(`${service.metadata.protocol} 方式のサービス`);
    this.protocol = protocol;
    this.sleep = options.sleep ?? ((seconds) => Bun.sleep(seconds * 1000));

    const wanted = options.region ?? settings.get('region');
    checkRegion(wanted);
    const pseudo = wanted !== null && /^fips-|-fips$/.test(wanted);
    this.region = pseudo ? wanted!.replace('fips-', '').replace('-fips', '') : wanted;
    this.fips = pseudo || settings.flag('use_fips_endpoint');
    this.dualstack = settings.flag('use_dualstack_endpoint');
    this.endpointUrl = options.endpointUrl ?? settings.endpointUrl(service.serviceId);
    this.legacy = resolveLegacy(loadLegacyEndpoints(), service.metadata.endpointPrefix, this.region, {
      fips: this.fips,
      dualstack: this.dualstack,
      customEndpoint: this.endpointUrl !== null,
    });
    if (this.endpointUrl !== null) checkEndpointUrl(this.endpointUrl);

    this.maxAttempts = this.readRetries();
    this.compressionThreshold = this.readCompression();
    this.accountIdMode = this.readAccountIdMode();
  }

  private readRetries(): number {
    const attempts = this.settings.integer('max_attempts');
    if (attempts !== null && attempts < 1) {
      throw new CliError(
        `Value provided to "max_attempts": ${attempts} must be an integer greater than or equal to one.`,
      );
    }
    const mode = this.settings.get('retry_mode')!;
    if (mode === 'adaptive') throw new Unsupported('retry_mode = adaptive');
    if (mode !== 'standard') {
      throw new CliError(`Invalid value provided to "mode": "${mode}" must be one of: "standard" or "adaptive"`);
    }
    return attempts ?? (DYNAMODB.has(this.service.hyphenizedId) ? 4 : 3);
  }

  private readCompression(): number {
    const text = this.settings.get('request_min_compression_size_bytes')!;
    const base = `Invalid value "${text}" for request_min_compression_size_bytes.`;
    if (!/^\s*[+-]?\d+(_\d+)*\s*$/.test(text))
      throw new CliError(`${base} Value must be an integer. Received <class 'str'> instead.`);
    const size = this.settings.integer('request_min_compression_size_bytes')!;
    if (size < 1 || size > 1048576) throw new CliError(`${base} Value must be between 1 and 1048576.`);
    return size;
  }

  private readAccountIdMode(): string {
    if (!this.options.signed) return 'disabled';
    const mode = this.settings.get('account_id_endpoint_mode')!.toLowerCase();
    if (!['preferred', 'disabled', 'required'].includes(mode)) {
      throw new CliError(
        `The configured value '${mode}' for 'account_id_endpoint_mode' is invalid. Valid values are: ('preferred', 'disabled', 'required').`,
      );
    }
    return mode;
  }

  /** save には、ファイルへ書く本文を渡す。出力先の引数を持つ操作だけが使う */
  async call(name: string, input: Dict, save?: (body: AsyncIterable<Uint8Array>) => Promise<void>): Promise<Dict> {
    const operation = this.service.operation(name);
    rejectOperation(operation);
    if (operation.data.endpointdiscovery?.required && this.endpointUrl === null) {
      throw new Unsupported('接続先の探索 (endpoint discovery) が必要な操作');
    }
    const params: Dict = new Map(input);
    for (const member of operation.idempotencyMembers) if (!params.has(member)) params.set(member, crypto.randomUUID());
    adjustParameters(operation, params);

    const endpoint = this.resolveEndpoint(operation, params);
    if (operation.input) validate(params, operation.input);
    const request = this.protocol.serialize(params, operation);
    if (this.settings.flag('disable_host_prefix_injection')) request.hostPrefix = null;
    for (const [key, value] of Object.entries(endpoint.headers)) request.headers.set(key, value);
    request.headers.set('User-Agent', this.options.userAgent);
    if (operation.data.endpointoperation)
      request.headers.set('x-amz-api-version', this.service.metadata.apiVersion ?? '');
    adjustRequest(operation, request);
    this.compress(request, operation);
    if (this.options.stub) {
      // 上流は、作り物の応答も出力の型で検査する
      const response = this.options.stub(operation);
      if (operation.output) validate(response, operation.output);
      return response;
    }

    const url = joinUrl(endpoint.url, request);
    rejectProxy(url, this.settings.env);
    const signer = this.signer(operation, endpoint.authSchemes);
    const { response, parsed, error } = await this.sendWithRetries(operation, url, request, signer);
    if (error) throw error;
    if (response!.status >= 300) throw this.clientError(operation, parsed!);
    if (response!.stream) await save!(response!.stream);
    return parsed!;
  }

  private resolveEndpoint(operation: OperationModel, params: Dict): Endpoint {
    const ruleset = loadRuleset(this.service.name);
    if (!ruleset) throw new Unsupported('エンドポイントの規則が無いサービス');
    try {
      const values = ruleParameters(ruleset, operation, params, {
        region: this.region ?? this.legacy.endpointName,
        fips: this.fips,
        dualstack: this.dualstack,
        endpoint: this.endpointUrl,
        accountId: () => this.options.credentials?.accountId ?? null,
        accountIdMode: this.accountIdMode,
      });
      return evaluateRules(ruleset, loadPartitions(), values);
    } catch (error) {
      if (!(error instanceof EndpointError)) throw error;
      const { message } = error;
      if (message.startsWith('Invalid Configuration: Missing Region')) throw noRegion();
      const isEvents =
        message === 'Invalid Configuration: FIPS is not supported with EventBridge multi-region endpoints.' ||
        message === 'EndpointId must be a valid host label.';
      throw new CliError(isEvents ? `Invalid endpoint configuration: ${message}` : message);
    }
  }

  private compress(request: WireRequest, operation: OperationModel): void {
    const encodings = operation.data.requestcompression?.encodings;
    if (!encodings?.includes('gzip') || this.settings.flag('disable_request_compression')) return;
    if (request.body.length < this.compressionThreshold) return;
    request.body = new Uint8Array(gzipSync(request.body));
    const existing = request.headers.get('Content-Encoding');
    request.headers.set('Content-Encoding', existing ? `${existing},gzip` : 'gzip');
  }

  /** 送る直前に、日付と署名を付ける */
  private signer(operation: OperationModel, schemes: AuthScheme[] | null) {
    const preference = this.settings.get('auth_scheme_preference');
    let type =
      operation.data.auth?.length && preference
        ? resolveAuthPreference(preference.split(','), operation.data.auth)
        : operation.authType;
    let region = this.legacy.signingRegion;
    let service = this.legacy.signingName ?? this.service.signingName;
    if (schemes) {
      const named = schemes.map((s) => ({ ...s, name: s.name.replace(/^sig/, '') }));
      const preferred =
        preference &&
        resolveAuthPreference(
          preference.split(','),
          schemes.map((s) => s.name),
        );
      const scheme = named.find((s) =>
        preferred ? s.name === preferred : ['v4', 'v4a', 'bearer', 'none'].includes(s.name),
      );
      if (!scheme)
        throw new CliError(`Signature version(s) are not supported: ${schemes.map((s) => s.name).join(', ')}`);
      type = scheme.name;
      region = scheme.signingRegionSet?.join(',') ?? scheme.signingRegion ?? region;
      service = scheme.signingName ?? service;
    }
    if (!this.options.signed) return null;
    type ||= this.serviceAuthType(preference, service);
    if (type === 'none') return null;
    if (type === 'v4a') throw new Unsupported('SigV4a の署名');
    if (type === 'bearer') throw new Unsupported('Bearer トークンの認証');
    if (type !== 'v4' && type !== 'v4-unsigned-body') throw new Unsupported(`${type} の署名`);
    const { credentials } = this.options;
    if (!credentials) throw noCredentials();
    const signPayload = !(operation.data.unsignedPayload || type === 'v4-unsigned-body');
    return (method: string, url: string, headers: Map<string, string>, body: Uint8Array) =>
      sign({ method, url, headers, body }, credentials, { region, service, signPayload }, new Date());
  }

  /** 操作にも接続先の規則にも指定が無いときの、サービスの署名の種類 */
  private serviceAuthType(preference: string | null, signingName: string): string {
    const { auth, signatureVersion } = this.service.metadata;
    if (!auth?.length) return signatureVersion ?? 'v4';
    const token = signingName === 'bedrock' && this.settings.env.AWS_BEARER_TOKEN_BEDROCK !== undefined;
    if (token && auth.includes('smithy.api#httpBearerAuth')) return 'bearer';
    return preference ? resolveAuthPreference(preference.split(','), auth) : resolveAuthType(auth);
  }

  private async sendWithRetries(
    operation: OperationModel,
    url: string,
    request: WireRequest,
    signer: ReturnType<Client['signer']>,
  ): Promise<Attempt> {
    const invocation = crypto.randomUUID();
    let ttl = '';
    let spent = 0;
    for (let attempt = 1; ; attempt++) {
      const headers = new Map([['Host', hostHeader(url)], ...request.headers]);
      signer?.(request.method, url, headers, request.body);
      // ここからは署名に含めない
      headers.set('Accept-Encoding', 'identity');
      headers.set('amz-sdk-invocation-id', invocation);
      headers.set('amz-sdk-request', `${ttl}attempt=${attempt}; max=${this.maxAttempts}`);
      if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method))
        headers.set('Content-Length', String(request.body.length));

      const result = await this.sendOnce(operation, { method: request.method, url, headers, body: request.body });
      const { response, parsed } = result;
      if (!this.shouldRetry(operation, result)) {
        if (response && response.status >= 200 && response.status < 300)
          this.quota = Math.min(500, this.quota + (spent || 1));
        return result;
      }
      if (attempt >= this.maxAttempts) {
        parsed?.set('MaxAttemptsReached', BigInt(attempt - 1));
        return result;
      }
      const throttled = this.isThrottled(operation, result);
      const cost = throttled ? 5 : 14;
      const scale = throttled ? 1 : DYNAMODB.has(this.service.hyphenizedId) ? 0.025 : 0.05;
      const delay = this.delay(Math.random() * Math.min(scale * 2 ** (attempt - 1), 20), response);
      if (cost > this.quota) {
        if (LONG_POLLING[this.service.hyphenizedId]?.includes(operation.name)) await this.sleep(delay);
        return result;
      }
      this.quota -= cost;
      spent = cost;
      const date = Date.parse(response?.headers.get('date') ?? '');
      const { readTimeout } = this.options.http;
      if (!Number.isNaN(date) && readTimeout !== null) {
        ttl = `ttl=${new Date(date + readTimeout * 1000).toISOString().replace(/[-:]|\.\d{3}/g, '')}; `;
      }
      await this.sleep(delay);
    }
  }

  private async sendOnce(
    operation: OperationModel,
    request: { method: string; url: string; headers: Map<string, string>; body: Uint8Array },
  ): Promise<Attempt> {
    let response: WireResponse;
    try {
      response = await send(request, this.options.http, operation.streamingOutput !== null);
    } catch (error) {
      if (!(error instanceof TransportError)) throw error;
      return { response: null, parsed: null, error };
    }
    return { response, parsed: this.interpret(operation, response), error: null };
  }

  private interpret(operation: OperationModel, response: WireResponse): Dict {
    const { parse } = this.options;
    if (response.status <= 300) return this.protocol.parse(response, operation.output, parse);
    if (response.status >= 500) {
      const text = new TextDecoder().decode(response.body).trim();
      if (text === '' || text.startsWith('<html>')) {
        return new Map([
          [
            'Error',
            new Map([
              ['Code', String(response.status)],
              ['Message', STATUS_CODES[response.status] ?? ''],
            ]),
          ],
        ]);
      }
    }
    const parsed = this.protocol.parseError(response);
    const shape = this.service.errorShape(errorCode(parsed));
    if (shape)
      for (const [key, value] of this.protocol.parseModeledError(response, shape, parse)) parsed.set(key, value);
    return parsed;
  }

  private shouldRetry(operation: OperationModel, result: Attempt): boolean {
    const { response, parsed, error } = result;
    if (error) return true;
    const code = errorCode(parsed);
    if (code !== null && TRANSIENT_CODES.has(code)) return true;
    if (TRANSIENT_STATUS.has(response!.status)) return true;
    if (code !== null && THROTTLED_CODES.has(code)) return true;
    const declared = code === null ? null : operation.errorShape(code);
    if (response!.status === 429 && !declared) return true;
    if (code !== null && EXPIRED_CODES.has(code) && !declared) return true;
    if (declared?.model.retryable) return true;
    const checksum = response!.headers.get('x-amz-crc32');
    return (
      this.service.hyphenizedId === 'dynamodb' &&
      checksum !== undefined &&
      Bun.hash.crc32(response!.body) !== Number(checksum)
    );
  }

  private isThrottled(operation: OperationModel, { response, parsed }: Attempt): boolean {
    const code = errorCode(parsed);
    if (code !== null && THROTTLED_CODES.has(code)) return true;
    const declared = code === null ? null : operation.errorShape(code);
    if (declared?.model.retryable) return declared.model.retryable.throttling === true;
    return response?.status === 429 && !declared;
  }

  private delay(jittered: number, response: WireResponse | null): number {
    const header = response?.headers.get('x-amz-retry-after')?.trim();
    if (header === undefined || !/^\+?\d+$/.test(header)) return jittered;
    return Math.max(jittered, Math.min(Number(header) / 1000, 5 + jittered));
  }

  private clientError(operation: OperationModel, parsed: Dict): ClientError {
    const reached = parsed.get('MaxAttemptsReached');
    parsed.delete('MaxAttemptsReached');
    if (!parsed.has('Error')) parsed.set('Error', new Map());
    const shape = this.service.errorShape(errorCode(parsed));
    const fields = new Set(['Code', 'Message', ...(shape?.members.keys() ?? [])]);
    return new ClientError(parsed, operation.name, fields, typeof reached === 'bigint' ? Number(reached) : null);
  }
}

function errorCode(parsed: Dict | null): string | null {
  const error: Value | undefined = parsed?.get('Error');
  if (!isDict(error)) return null;
  const code = error.get('Code');
  return typeof code === 'string' && truthy(code) ? code : null;
}
