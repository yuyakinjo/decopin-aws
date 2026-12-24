/** サービスごとの特別な扱い (botocore/handlers.py と awscli/customizations) */
import { createHash } from 'node:crypto';
import { paramValidation, Unsupported } from './errors.ts';
import type { Globals } from './globals.ts';
import type { OperationModel } from './model.ts';
import type { WireRequest } from './protocols/protocol.ts';
import type { Dict } from './python.ts';

/** コマンドラインで指定する決まりのもの。環境変数や設定ファイルの指定では足りない */
export function rejectCommand(command: string, globals: Globals): void {
  if (command === 'cloudsearchdomain' && globals.endpointUrl === null) {
    throw paramValidation('--endpoint-url is required for cloudsearchdomain commands');
  }
}

export function rejectOperation(operation: OperationModel): void {
  if (operation.data.httpChecksum || operation.data.httpChecksumRequired) {
    throw new Unsupported('本文のチェックサムが必要な操作');
  }
}

/** 検査の前に、入力へ足す */
export function adjustParameters(operation: OperationModel, params: Dict): void {
  if (operation.service.hyphenizedId === 'glacier' && params.get('accountId') == null) params.set('accountId', '-');
}

/** 直列化の後、署名の前に、ヘッダーへ足す */
export function adjustRequest(operation: OperationModel, { headers, body }: WireRequest): void {
  switch (operation.service.hyphenizedId) {
    case 'api-gateway':
      if (!headers.has('Accept')) headers.set('Accept', 'application/json');
      break;
    case 'glacier':
      headers.set('x-amz-glacier-version', operation.service.metadata.apiVersion ?? '');
      if (operation.name !== 'UploadArchive' && operation.name !== 'UploadMultipartPart') break;
      if (!headers.has('x-amz-content-sha256')) headers.set('x-amz-content-sha256', sha256(body).toString('hex'));
      if (!headers.has('x-amz-sha256-tree-hash')) headers.set('x-amz-sha256-tree-hash', treeHash(body));
      break;
  }
}

const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest();
const MEBIBYTE = 1024 * 1024;

/** 1 MiB ごとのハッシュを、2 つずつまとめて 1 つにする */
function treeHash(body: Uint8Array): string {
  let hashes: Buffer[] = [];
  for (let at = 0; at === 0 || at < body.length; at += MEBIBYTE) hashes.push(sha256(body.subarray(at, at + MEBIBYTE)));
  while (hashes.length > 1) {
    hashes = Array.from({ length: Math.ceil(hashes.length / 2) }, (_, i) => {
      const [first, second] = [hashes[i * 2]!, hashes[i * 2 + 1]];
      return second ? sha256(Buffer.concat([first, second])) : first;
    });
  }
  return hashes[0]!.toString('hex');
}
