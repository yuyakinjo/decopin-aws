/** `--output text` (awscli/text.py) */
import { CliError } from '../errors.ts';
import { compareStrings, isDict, str, typeName, type Dict, type Value } from '../python.ts';

const isNested = (value: Value): value is Value[] | Dict => Array.isArray(value) || isDict(value);

export function formatText(
  value: Value,
  write: (text: string) => void,
  identifier: string | null = null,
  keys: string[] | null = null,
): void {
  if (isDict(value)) formatDict(value, write, identifier, keys);
  else if (Array.isArray(value)) formatList(value, write, identifier);
  else write(`${str(value)}\n`);
}

function formatList(items: Value[], write: (text: string) => void, identifier: string | null): void {
  if (items.length === 0) return;
  if (items.some(isDict)) {
    const keys = new Set<string>();
    for (const item of items) {
      if (!isDict(item)) throw new CliError(`'${typeName(item)}' object has no attribute 'items'`);
      for (const [key, value] of item) if (!isNested(value)) keys.add(key);
    }
    const columns = [...keys].sort(compareStrings);
    for (const item of items) formatText(item, write, identifier, columns);
    return;
  }
  const scalars = items.filter((item) => !isNested(item));
  if (scalars.length > 0) {
    if (identifier === null) write(`${scalars.map(str).join('\t')}\n`);
    else for (const item of scalars) write(`${identifier.toUpperCase()}\t${str(item)}\n`);
  }
  for (const item of items) if (isNested(item)) formatText(item, write, identifier);
}

function formatDict(dict: Dict, write: (text: string) => void, identifier: string | null, keys: string[] | null): void {
  const names = [...dict.keys()].sort(compareStrings);
  const scalars = (keys ?? names.filter((name) => !isNested(dict.get(name)!))).map((name) =>
    dict.has(name) ? str(dict.get(name)!) : '',
  );
  if (scalars.length > 0)
    write(`${[...(identifier === null ? [] : [identifier.toUpperCase()]), ...scalars].join('\t')}\n`);
  for (const name of names) {
    if (keys ? !keys.includes(name) : isNested(dict.get(name)!)) formatText(dict.get(name)!, write, name);
  }
}
