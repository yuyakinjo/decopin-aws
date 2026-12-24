/** botocore/validate.py。直列化の前に入力をモデルと照らす */
import { paramValidation } from './errors.ts';
import type { Shape } from './model.ts';
import { floatRepr, isDict, length, str, typeRepr, type Value } from './python.ts';
import { Instant, toUtc } from './time.ts';

const cls = (name: string) => `<class '${name}'>`;

export function validate(params: Value, shape: Shape): void {
  const problems: string[] = [];
  visit(params, shape, '', problems);
  if (problems.length > 0) throw paramValidation(`Parameter validation failed:\n${problems.join('\n')}`);
}

function display(name: string): string {
  if (name === '') return 'input';
  return name.startsWith('.') ? name.slice(1) : name;
}

function visit(value: Value, shape: Shape, name: string, problems: string[]): void {
  const wrongType = (...valid: string[]) => {
    problems.push(
      `Invalid type for parameter ${display(name)}, value: ${str(value)}, type: ${typeRepr(value)}, valid types: ${valid.join(', ')}`,
    );
  };
  const range = (size: number | bigint, kind: 'length' | 'value') => {
    const declared = shape.model.min ?? (shape.model.hostLabel ? 1 : null);
    if (declared === null || size >= Number(declared)) return;
    const minimum = typeof declared === 'number' && !Number.isInteger(declared) ? floatRepr(declared) : declared;
    const label = kind === 'length' ? 'valid min length' : 'valid min value';
    problems.push(
      `Invalid ${kind} for parameter ${display(name)}, value: ${str(typeof size === 'bigint' ? size : kind === 'length' ? BigInt(size) : size)}, ${label}: ${minimum}`,
    );
  };

  if (shape.model.jsonvalue && shape.model.location === 'header' && shape.type === 'string') return;
  if (shape.isDocument) {
    visitDocument(value, name, problems);
    return;
  }
  switch (shape.type) {
    case 'structure': {
      if (!isDict(value)) return wrongType(cls('dict'));
      if (shape.isUnion && value.size !== 1) {
        const members = [...shape.members.keys()].join('. ');
        problems.push(
          value.size === 0
            ? `Must set one of the following keys for tagged unionstructure ${display(name)}: ${members}.`
            : `Invalid number of parameters set for tagged union structure ${display(name)}. Can only set one of the following keys: ${members}.`,
        );
      }
      for (const required of shape.required) {
        if (!value.has(required)) problems.push(`Missing required parameter in ${display(name)}: "${required}"`);
      }
      const known: string[] = [];
      for (const key of value.keys()) {
        if (shape.members.has(key)) known.push(key);
        else {
          problems.push(
            `Unknown parameter in ${display(name)}: "${key}", must be one of: ${[...shape.members.keys()].join(', ')}`,
          );
        }
      }
      for (const key of known) visit(value.get(key)!, shape.members.get(key)!, `${name}.${key}`, problems);
      return;
    }
    case 'list': {
      if (!Array.isArray(value)) return wrongType(cls('list'), cls('tuple'));
      range(value.length, 'length');
      value.forEach((item, i) => visit(item, shape.member, `${name}[${i}]`, problems));
      return;
    }
    case 'map': {
      if (!isDict(value)) return wrongType(cls('dict'));
      for (const [key, item] of value) {
        visit(key, shape.key, `${name} (key: ${key})`, problems);
        visit(item, shape.value, `${name}.${key}`, problems);
      }
      return;
    }
    case 'string':
      if (typeof value !== 'string') return wrongType(cls('str'));
      return range(length(value), 'length');
    case 'integer':
    case 'long':
      // Python の bool は int の一種
      if (typeof value === 'boolean') return;
      if (typeof value !== 'bigint') return wrongType(cls('int'));
      return range(value, 'value');
    case 'float':
    case 'double':
      if (typeof value === 'boolean') return;
      if (typeof value !== 'bigint' && typeof value !== 'number') {
        return wrongType(cls('float'), cls('decimal.Decimal'), cls('int'));
      }
      return range(value, 'value');
    case 'boolean':
      if (typeof value !== 'boolean') wrongType(cls('bool'));
      return;
    case 'blob':
      if (typeof value !== 'string' && !(value instanceof Uint8Array)) {
        wrongType(cls('bytes'), cls('bytearray'), 'file-like object');
      }
      return;
    case 'timestamp':
      if (value instanceof Instant) return;
      if (typeof value === 'string' || typeof value === 'bigint' || typeof value === 'number') {
        try {
          toUtc(value);
          return;
        } catch {
          // 下で型の誤りとして報告する
        }
      }
      return wrongType(cls('datetime.datetime'), 'timestamp-string');
    default:
      throw new Error(`未知の型: ${shape.type}`);
  }
}

/** document は JSON にできる値なら何でもよい。入力は JSON から来るので、型の誤りは起きない */
function visitDocument(value: Value, name: string, problems: string[]): void {
  if (isDict(value)) for (const [key, item] of value) visitDocument(item, key, problems);
  else if (Array.isArray(value)) value.forEach((item, i) => visitDocument(item, `${name}[${i}]`, problems));
  else if (value instanceof Uint8Array || value instanceof Instant) {
    const valid = ['str', 'int', 'bool', 'float', 'list', 'dict'].map(cls).join(', ');
    problems.push(
      `Invalid type for document parameter ${display(name)}, value: ${str(value)}, type: ${typeRepr(value)}, valid types: ${valid}`,
    );
  }
}
