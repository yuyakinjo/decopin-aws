"""上流の部品に乱数で作った値を与え、結果を test/unit/values.recorded.jsonl に記録する。

python3.14 -I test/record/values.py <上流のソース> <依存パッケージの site-packages> <出力先> [件数] [乱数の種]
"""
import argparse
import io
import json
import random
import sys

SOURCE, SITE, OUT = sys.argv[1:4]
COUNT = int(sys.argv[4]) if len(sys.argv) > 4 else 160
R = random.Random(int(sys.argv[5]) if len(sys.argv) > 5 else 1)
sys.path[:0] = [SOURCE, SITE]

import jmespath  # noqa: E402
from awscli import formatter, table  # noqa: E402
from awscli.shorthand import ShorthandParser  # noqa: E402

CHARACTERS = ['a', 'b', 'Z', '0', '1', ' ', ' ', ' ', '\n', '\t', '"', "'", '\\', ':', '#', '-', '?', ',', '[', ']', '{', '}', '&', '*', '!', '|', '>', '%', '@', '`', '=', '.', '_', 'é', '日', '本', '\x85', '\u2028', '\x07', '\x1b', '\xa0', '\ufeff', '😀', '~', '\r', '\x7f']
WORDS = ['true', 'null', '~', 'yes', 'no', 'on', '1', '1.0', '1e3', '0x1f', '0o17', '012', '1_000', '.5', '-.inf', '.nan', '2020-01-01', '2020-01-01T00:00:00Z', '2020-01-01 00:00:00', '<<', '=', '---', '...', '--- a', '- a', 'a: b', 'a:', 'a #b', '#a', '1:20', '0b11', '+1', '-', '', 'N', 'arn:aws:dynamodb:us-east-1:123456789012:table/a', '!', '&', '*', '0o8', '1.5e+10', '.', '+.5', '1__', '_1']


def text():
    k = R.random()
    if k < .25: return R.choice(WORDS)
    if k < .55: return ''.join(R.choice(CHARACTERS) for _ in range(R.randrange(0, 8)))
    if k < .7: return ' '.join(R.choice(['foo', 'barbaz', 'x', "it's", 'lorem', '日本語', 'a:b']) for _ in range(R.randrange(1, 60)))
    if k < .76: return R.choice([' ', '  ', '\n', '', '"', '\n ', '\t']).join('w' * R.randrange(1, 30) for _ in range(R.randrange(1, 12)))
    if k < .78: return 'k' * R.choice([126, 128, 129, 200])
    return ''.join(R.choice('abcdefXYZ019-_/') for _ in range(R.randrange(1, 14)))


def value(depth):
    k = R.random()
    if depth > 0 and k < .3: return {text(): value(depth - 1) for _ in range(R.randrange(0, 4))}
    if depth > 0 and k < .55:
        n = R.randrange(0, 4)
        if R.random() < .5:
            keys = [text() for _ in range(3)]
            return [{q: value(depth - 1) for q in keys if R.random() < .8} for _ in range(n)]
        return [value(depth - 1) for _ in range(n)]
    if k < .85: return text()
    return R.choice([None, True, False, 0, -5, 10**20, 1.5, 1e16, 1e-7, 1e300, 0.1, 123456789.0, 3.0])
PIECES = ['a', 'b=', 'Key=', 'c=d', ',', ',', '=', '[', ']', '{', '}', ' ', '  ', '\n', "'", '"', '\\', '\\,', '\\"', "\\'", '日', '😀', 'x y', '1', '-', '.', '@', ':', '/', '#', '&', '|', '~', '^', '\t', '\x1c', '\u3000', "'q r'", '"s,t"', 'a=[b,c]', 'a={b=c}', 'k={a=[1,{z=2}]}']


def shorthand():
    if R.random() < .3: return ''.join(R.choice(PIECES) for _ in range(R.randrange(0, 9)))
    return ','.join(R.choice(['a', 'b', 'Key', 'x.y', 'a-b', '']) + R.choice(['=', '=', ' = ', '@=', '']) + ''.join(R.choice(PIECES) for _ in range(R.randrange(0, 4))) for _ in range(R.randrange(1, 5)))


TOKENS = ['foo', 'bar', 'baz', 'items', '"q k"', '@', '*', '[*]', '[]', '[0]', '[-1]', '[1:]', '[::-1]', '[?a>`1`]', '[?a==\'x\']', '[?a]', '[?!a]', '.', '.', '|', '||', '&&', '==', '!=', '<', '`1`', '`"x"`', '`[1,2]`', "'r'", 'length(@)', 'keys(@)', 'sort(@)', 'sort_by(@, &a)', 'max_by(items, &a)', 'join(\',\', @)', 'to_string(@)', 'to_number(@)', 'type(@)', 'values(@)', 'not_null(a, b)', 'reverse(@)', 'sum(@)', 'avg(@)', 'min(@)', 'contains(@, \'a\')', 'starts_with(@, \'a\')', 'map(&a, @)', 'merge(@, @)', 'to_array(@)', 'abs(@)', 'ceil(a)', 'floor(a)', '{x: a, y: b}', '[a, b]', '(', ')', '!', 'nofn(@)', 'length()', ' ', '&a']
DOCUMENT = {'foo': {'bar': [1, 2.5, 3], 'baz': 'str', 'a': None}, 'items': [{'a': 1, 'b': 'x'}, {'a': 3, 'b': 'y'}, {'a': 2}], 'bar': ['b', 'a', 'c'], 'baz': [[1, 2], [3], 4], 'a': 1, 'b': -2.5, 'q k': True, 'e': [], 'm': {}}


def expression():
    k = R.random()
    if k < .3: return ''.join(R.choice(TOKENS) for _ in range(R.randrange(1, 6)))
    s = R.choice(['foo', 'bar', 'baz', 'items', '@', 'a', '*', '"q k"'])
    for _ in range(R.randrange(0, 4)):
        t = R.choice(TOKENS)
        s += t if t[0] in '[.|&=!<' or R.random() < .1 else R.choice(['.', ' | ', ' || ', ' && ', '==', '<', '.']) + t
    return s


def render(name, response, width):
    out = io.StringIO()
    args = argparse.Namespace(query=None, color='off')
    if name == 'table':
        writer = formatter.TableFormatter(args)
        writer.table._terminal_width = width
        writer.table._styler = table.Styler()
    else:
        writer = formatter.get_formatter(name, args)
    writer('Title', response, out)
    return out.getvalue()


FORMATS = ['json', 'text', 'table', 'yaml', 'yaml-stream']


def attempt(run):
    try:
        return {'value': run()}
    except Exception as error:
        return {'error': str(error)}


with open(OUT, 'w') as out:
    for number in range(COUNT):
        given = shorthand()
        rows = [('shorthand', given, attempt(lambda: ShorthandParser().parse(given)))]
        query = expression()
        rows.append(('query', query, attempt(lambda: jmespath.compile(query).search(DOCUMENT))))
        response = {text() or 'k': value(3) for _ in range(R.randrange(1, 4))}
        width = R.choice([80, 80, 40, 200])
        if number < COUNT // 4:
            results = {name: attempt(lambda: render(name, response, width)) for name in FORMATS}
            rows.append(('format', {'response': response, 'width': width}, results))
        for row in rows:
            try:
                out.write(json.dumps(row) + '\n')
            except TypeError:
                pass  # `&a` だけの式は、値にならない
