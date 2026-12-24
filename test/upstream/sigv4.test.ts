/** AWS の署名の公式テスト一式 (上流の tests/unit/botocore/auth/test_sigv4.py と同じデータと除外) */
import { expect, test } from 'bun:test';
import { Glob } from 'bun';
import { dirname, join } from 'node:path';
import { percentEncode } from '../../src/python.ts';
import { canonicalRequest, sign, stringToSign, type SignableRequest } from '../../src/sigv4.ts';
import { UPSTREAM_TESTS } from './source.ts';

const DIRECTORY = join(UPSTREAM_TESTS, 'unit/botocore/auth/aws4_testsuite');
const IGNORED = [
  'normalize-path/get-space',
  'get-vanilla-query-order-key-case',
  'get-vanilla-query-order-key',
  'get-vanilla-query-order-value',
];
const NOW = new Date('2015-08-30T12:36:00Z');
const SCOPE = { region: 'us-east-1', service: 'service' };

function parse(text: string): SignableRequest {
  const [head = '', ...rest] = text.split('\n\n');
  const [start = '', ...lines] = head.split('\n');
  const [, method = '', path = ''] = /^(\S+) (.*) HTTP\/1\.1$/.exec(start)!;
  const headers = new Map<string, string>();
  let last = '';
  for (const line of lines.filter(Boolean)) {
    const at = line.indexOf(':');
    // 値の折り返しと、同じ名前のヘッダーは、1 つの値にまとめる
    if (/^\s/.test(line)) headers.set(last, `${headers.get(last)} ${line.trim()}`);
    else {
      last = line.slice(0, at).toLowerCase();
      const value = line.slice(at + 1).trim();
      headers.set(last, headers.has(last) ? `${headers.get(last)},${value}` : value);
    }
  }
  const [bare = '', query] = path.split('?');
  const encoded =
    query &&
    [...new URLSearchParams(query)].map(([key, value]) => `${percentEncode(key)}=${percentEncode(value)}`).join('&');
  return {
    method,
    url: `https://${headers.get('host')}${bare}${query === undefined ? '' : `?${encoded}`}`,
    headers,
    body: new TextEncoder().encode(rest.join('\n\n')),
  };
}

const requests = [...new Glob('**/*.req').scanSync(DIRECTORY)]
  .sort()
  .filter((path) => !IGNORED.includes(dirname(path)));

test('テストデータがある', () => expect(requests.length).toBeGreaterThan(20));

for (const path of requests) {
  test(dirname(path), async () => {
    const read = async (extension: string) =>
      (await Bun.file(join(DIRECTORY, path.replace(/req$/, extension))).text()).replaceAll('\r', '');
    const request = parse((await read('req')).replace(/^\uFEFF/, ''));
    // 署名の対象にトークンが入る例だけ、トークンを渡す
    const token = /security-token/.test(await read('authz'))
      ? /x-amz-security-token:(\S+)/i.exec(await read('sreq'))![1]!
      : null;
    sign(
      request,
      { accessKey: 'AKIDEXAMPLE', secretKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', token, accountId: null },
      SCOPE,
      NOW,
    );
    const actual = request.headers.get('Authorization');
    request.headers.delete('Authorization');
    const { text } = canonicalRequest(request);
    expect({ canonical: text, toSign: stringToSign(text, '20150830T123600Z', SCOPE), actual }).toEqual({
      canonical: await read('creq'),
      toSign: await read('sts'),
      actual: await read('authz'),
    });
  });
}
