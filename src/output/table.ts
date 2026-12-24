/** `--output table` (awscli/table.py と TableFormatter) */
import { CliError } from '../errors.ts';
import { compareStrings, isDict, str, truthy, typeName, type Dict, type Value } from '../python.ts';

/** 重ねて表示する文字のうち、東アジアの文字幅が W か A のもの */
const WIDE_MARKS = /^[\xad\u0300-\u036f\u302a-\u302d\u3099\u309a\ufe00-\ufe0f\u{16fe4}\u{e0100}-\u{e01ef}]$/u;
/** 上流と同じ数え方。1 文字ずつ、全角と幅があいまいな文字は 2、ほかは制御文字も 1 */
function width(text: string): number {
  let total = 0;
  for (const char of text) {
    total += WIDE_MARKS.test(char) || Bun.stringWidth(char, { ambiguousIsNarrow: false }) === 2 ? 2 : 1;
  }
  return total;
}
const spaces = (count: number) => ' '.repeat(Math.max(0, count));
const dashes = (count: number) => '-'.repeat(Math.max(0, count));
const half = (value: number) => Math.floor(value / 2);
const isNested = (value: Value): value is Value[] | Dict => Array.isArray(value) || isDict(value);

/** Python の round。ちょうど半分は偶数へ丸める */
function round(value: number): number {
  const floor = Math.floor(value);
  const rest = value - floor;
  return rest > 0.5 || (rest === 0.5 && floor % 2 !== 0) ? floor + 1 : floor;
}

class Section {
  title = '';
  headers: string[] = [];
  rows: string[][] = [];
  indent = 0;
  private columns: number | null = null;
  private widths: number[] = [];

  addHeaders(headers: string[]): void {
    this.measure(headers);
    this.columns ??= headers.length;
    this.headers = headers;
  }

  addRow(row: Value[]): void {
    this.columns ??= row.length;
    if (row.length !== this.columns)
      throw new CliError(`Row should have ${this.columns} elements, instead it has ${row.length}`);
    const texts = row.map(str);
    this.rows.push(texts);
    this.measure(texts);
  }

  private measure(row: string[]): void {
    if (this.widths.length === 0) this.widths = row.map(width);
    else this.widths = this.widths.map((current, at) => Math.max(current, width(row[at] ?? '')));
  }

  /** 列の幅を、表全体の幅に合わせて配る */
  scaled(total: number): number[] {
    const wanted = this.widths.map((w) => w + 4);
    if (wanted.length === 0) return wanted;
    const factor = total / wanted.reduce((a, b) => a + b, 0);
    const out = wanted.map((w) => round(factor * w));
    let extra = out.reduce((a, b) => a + b, 0) - total;
    while (extra !== 0) {
      const step = extra > 0 ? -1 : 1;
      const order = [...out.keys()];
      for (const at of extra > 0 ? order : order.reverse()) {
        out[at]! += step;
        extra += step;
        if (extra === 0) break;
      }
    }
    return out;
  }

  get total(): number {
    const outer = this.indent * 2;
    const inner = this.widths.reduce((sum, w) => sum + w + 4, 0) + 2;
    return Math.max(width(this.title) + 2, inner) + outer;
  }

  /** 1 行だけの表を、見出しと値の 2 列にする */
  vertical(): Section {
    if (this.rows.length !== 1 || this.headers.length === 0) return this;
    const section = new Section();
    section.title = this.title;
    section.indent = this.indent;
    for (const [at, header] of this.headers.entries()) section.addRow([header, this.rows[0]![at]!]);
    return section;
  }
}

export interface TableOptions {
  color: boolean;
  terminalWidth: number;
}

function center(text: string, total: number, left: string): string {
  const size = width(text);
  const start = half(total) - half(size) - 1;
  return `${left}${spaces(start)}${text}${spaces(total - 1 - (left.length + start + size))}|`;
}

class Table {
  private sections: Section[] = [];
  private current!: Section;

  constructor(private readonly options: TableOptions) {}

  build(title: string | null, value: Value, indent = 0): boolean {
    if (!truthy(value)) return false;
    if (title !== null) this.open(title, indent);
    if (Array.isArray(value)) {
      if (isDict(value[0])) this.list(value, indent, title);
      else {
        for (const item of value) {
          if (!isNested(item)) this.current.addRow([item]);
          else {
            const cells = isDict(item) ? [...item.keys()] : item;
            if (cells.some(isNested)) this.build(null, item);
            else this.current.addRow(cells);
          }
        }
      }
    } else if (isDict(value)) this.dict(value, indent);
    return true;
  }

  private open(title: string, indent: number): void {
    this.current = new Section();
    this.current.title = title;
    this.current.indent = indent;
    this.sections.push(this.current);
  }

  private dict(value: Dict, indent: number): void {
    const [headers, nested] = group(value);
    if (headers.length === 1) this.current.addRow([headers[0]!, value.get(headers[0]!)!]);
    else if (headers.length > 0) {
      this.current.addHeaders(headers);
      this.current.addRow(headers.map((key) => value.get(key)!));
    }
    for (const key of nested) this.build(key, value.get(key)!, indent + 1);
  }

  private list(items: Value[], indent: number, title: string | null): void {
    const headers = new Set<string>();
    const nested = new Set<string>();
    for (const item of items) {
      if (!isDict(item)) throw new CliError(`'${typeName(item)}' object is not subscriptable`);
      const [scalarKeys, nestedKeys] = group(item);
      for (const key of scalarKeys) headers.add(key);
      for (const key of nestedKeys) nested.add(key);
    }
    const columns = [...headers].sort(compareStrings);
    const children = [...nested].sort(compareStrings);
    this.current.addHeaders(columns);
    for (const [at, item] of (items as Dict[]).entries()) {
      if (at > 0 && children.length > 0) {
        this.open(title ?? '', indent);
        this.current.addHeaders(columns);
      }
      this.current.addRow(columns.map((key) => (item.has(key) ? item.get(key)! : '')));
      for (const key of children) if (item.has(key)) this.build(key, item.get(key)!, indent + 1);
    }
  }

  render(write: (text: string) => void): void {
    const total = () => Math.max(...this.sections.map((section) => section.total));
    if (total() > this.options.terminalWidth) this.sections = this.sections.map((section) => section.vertical());
    const full = total();
    write(`${dashes(full)}\n`);
    const edge = this.options.color ? '\x1b[2m\x1b[33m|\x1b[0m' : '|';
    for (const section of this.sections) {
      const border = edge.repeat(section.indent);
      this.section(section, full - section.indent * 2, (line) => {
        write(border);
        write(line);
        write(border);
        write('\n');
      });
    }
  }

  private section(section: Section, total: number, line: (text: string) => void): void {
    if (section.title) {
      line(center(section.title, total, '|'));
      if (section.headers.length === 0 && section.rows.length === 0) line(`+${dashes(total - 2)}+`);
    }
    const widths = section.scaled(total);
    const rule = widths.map((w, at) => (at === 0 ? `+${dashes(w - 2)}+` : `${dashes(w - 1)}+`)).join('');
    if (section.headers.length > 0) {
      line(rule);
      line(widths.map((w, at) => center(section.headers[at]!, w, at === 0 ? '|' : '')).join(''));
    }
    if (section.rows.length === 0 || widths.length === 0) return;
    line(rule);
    for (const row of section.rows) line(widths.map((w, at) => this.cell(row[at]!, w, at === 0 ? '|' : '')).join(''));
    line(rule);
  }

  private cell(text: string, total: number, left: string): string {
    const size = width(text);
    const padding = total - (size + 2 + left.length + 1) >= 0 ? 2 : 0;
    const styled = this.options.color ? `\x1b[1m\x1b[34m${text}\x1b[0m` : text;
    return `${left}${spaces(padding)}${styled}${spaces(total - (left.length + padding + size) - 1)}|`;
  }
}

function group(dict: Dict): [scalars: string[], nested: string[]] {
  const names = [...dict.keys()].sort(compareStrings);
  return [names.filter((name) => !isNested(dict.get(name)!)), names.filter((name) => isNested(dict.get(name)!))];
}

export function formatTable(title: string, value: Value, options: TableOptions, write: (text: string) => void): void {
  const table = new Table(options);
  if (table.build(title, value)) table.render(write);
}
