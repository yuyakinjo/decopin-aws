/** 応答を `--output` の形式で書き出す (awscli/formatter.py) */
import { CliError } from '../errors.ts';
import type { Query } from '../jmespath.ts';
import { setPath, type Pages } from '../paginate.ts';
import { dumps, isDict, type Dict, type Value } from '../python.ts';
import type { Instant } from '../time.ts';
import { formatTable, type TableOptions } from './table.ts';
import { formatText } from './text.ts';
import { dumpYaml } from './yaml.ts';

export const FORMATS = ['json', 'text', 'table', 'yaml', 'yaml-stream', 'off'];

export interface Sink {
  write(text: string): void;
  /** 書いた分を出し切る */
  flush(): Promise<void>;
}

export interface FormatOptions {
  query: Query | null;
  table: TableOptions;
  /** 色を付ける道具が、書き込みのたびに色を戻す */
  resetAfterWrite: boolean;
}

/** JSON に無い型 (awscli/utils.py の json_encoder) */
const encodeOther = (value: Uint8Array | Instant) =>
  value instanceof Uint8Array ? Buffer.from(value).toString('base64') : value.isoformat();
const isEmpty = (value: Value) => isDict(value) && value.size === 0;
const yaml = (value: Value) =>
  Array.isArray(value) || isDict(value) ? dumpYaml(value) : `${dumps(value, { ascii: false })}\n`;

export async function format(
  name: string,
  title: string,
  response: Dict | Pages,
  options: FormatOptions,
  sink: Sink,
): Promise<void> {
  if (!FORMATS.includes(name)) throw new CliError(`Unknown output type: ${name}`);
  const { query } = options;
  const apply = (value: Value) => (query ? query.search(value) : value);
  const paged = !isPlain(response);
  switch (name) {
    case 'off':
      if (paged) for await (const _ of response);
      return;
    case 'text': {
      const write = (value: Value) => formatText(apply(value), (text) => sink.write(text));
      if (paged) await textPages(response, write, sink);
      else write(response);
      break;
    }
    case 'yaml-stream':
      if (paged) {
        for await (const page of response) {
          sink.write(yaml([apply(page)]));
          await sink.flush();
        }
      } else {
        const value = apply(response);
        if (!isEmpty(value)) sink.write(yaml([value]));
      }
      break;
    default: {
      const value = apply(paged ? await response.full() : response);
      if (name === 'table') {
        formatTable(title, value, options.table, (text) =>
          sink.write(options.resetAfterWrite ? `${text}\x1b[0m` : text),
        );
      } else if (!isEmpty(value))
        sink.write(
          name === 'json' ? `${dumps(value, { indent: 4, ascii: false, fallback: encodeOther })}\n` : yaml(value),
        );
    }
  }
  await sink.flush();
}

const isPlain = (response: Dict | Pages): response is Dict => isDict(response);

/** ページごとに、結果のキーだけを出す */
async function textPages(pages: Pages, write: (value: Value) => void, sink: Sink): Promise<void> {
  let first = true;
  for await (const page of pages) {
    const current: Dict = first ? pages.fixedPart : new Map();
    first = false;
    for (const key of pages.resultKeys) setPath(current, key.text, key.search(page));
    write(current);
    await sink.flush();
  }
  if (pages.resumeToken) write(new Map([['NextToken', new Map([['NextToken', pages.resumeToken]])]]));
}
