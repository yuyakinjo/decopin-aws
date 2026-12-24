import type { Form } from '../cases/generate.ts';

export type Kind = 'model' | 'model-modified' | 'waiter' | 'custom';

export interface Argument {
  name: string;
  type: string;
  required: boolean;
  positional: boolean;
  nargs?: string | number;
  choices?: unknown[];
  default?: unknown;
}

export interface Fingerprints {
  interface: string;
  model: string;
  code: string;
  docs: string;
  own: string;
}

export interface Command {
  id: string;
  kind: Kind;
  operation?: string;
  protocol?: string;
  readonly: boolean;
  paginated: boolean;
  fingerprints: Fingerprints;
  sources: string[];
  arguments: Argument[];
  firstSeen: string;
  lastChanged: string;
}

export interface Upstream {
  tag: string;
  commit: string;
}

/** `ledger/<service>.json` の中身。 */
export interface ServiceLedger {
  schemaVersion: 1;
  service: string;
  upstream: Upstream;
  shared: string;
  commands: Command[];
}

/** 台帳全体。 */
export interface Ledger {
  upstream: Upstream;
  shared: string;
  commands: Map<string, Command>;
}

/** `upstream.lock.json` の中身。 */
export interface UpstreamLock extends Upstream {
  schemaVersion: 1;
  distributions: { platform: string; url: string; sha256: string }[];
  /** 台帳全体のハッシュ。手での編集を `flow check` で見つけるために置く。 */
  ledger: string;
  /** 生成ケースの目録全体のハッシュ。 */
  cases: string;
}

/** extract.py の出力。ハッシュには `sha256:` が付かない。 */
export interface Extracted {
  shared: string;
  sharedFiles: string[];
  commands: (Omit<Command, 'fingerprints' | 'firstSeen' | 'lastChanged'> &
    Record<'model' | 'code' | 'docs', string>)[];
  /** グループも含む、コマンド表の全ての節。 */
  nodes: [path: string, args: Argument[]][];
  files: Record<string, string>;
  /** 独自コマンド以外の、引数の書き方と型。ケースの生成にだけ使う。 */
  forms: Record<string, Form>;
}
