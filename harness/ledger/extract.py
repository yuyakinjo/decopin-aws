"""上流の aws-cli を動かし、全カスタマイズ適用後のコマンド表を JSON に書き出す。

usage: python -I -B extract.py <aws-cli のソース> <出力先> [並列数]

判断 (差分の分類、状態) はここではしない。上流の Python でしか得られない値だけを出す。
AWS へは接続しない。呼び出し側が HOME と AWS_* を空にして起動する。
"""

import argparse
import ast
import functools
import hashlib
import json
import multiprocessing
import os
import re
import sys
from collections import defaultdict

SRC = os.path.abspath(sys.argv[1])
sys.path.insert(0, SRC)

CUSTOM = 'awscli/customizations/'
# waiter の実装は全サービス共通なので、クラスの定義場所でも own に入れない
GENERIC_FILES = {CUSTOM + 'waiters.py', CUSTOM + 'commands.py'}
RUNTIME_EVENTS = ('operation-args-parsed', 'calling-command',
                  'before-building-argument-table-parser')
CLIENT_EVENTS = ('provide-client-params', 'before-parameter-build', 'before-call',
                 'before-sign', 'after-call')


def sha(data):
    if not isinstance(data, bytes):
        data = json.dumps(data, sort_keys=True, separators=(',', ':'),
                          ensure_ascii=False, default=str).encode()
    return hashlib.sha256(data).hexdigest()


# ---- API 定義 ----

def is_doc(key, value):
    # `documentation` という名前のメンバーを消さないよう、値が文字列のときだけ説明文とみなす
    return key in ('documentation', 'documentationUrl') and isinstance(value, str)


def clean(x):
    if isinstance(x, dict):
        return {k: clean(v) for k, v in x.items() if not is_doc(k, v)}
    return [clean(v) for v in x] if isinstance(x, list) else x


def doc_strings(x, path=''):
    if isinstance(x, dict):
        for k in sorted(x):
            if is_doc(k, x[k]):
                yield [f'{path}/{k}', x[k]]
            else:
                yield from doc_strings(x[k], f'{path}/{k}')
    elif isinstance(x, list):
        for i, v in enumerate(x):
            yield from doc_strings(v, f'{path}/{i}')


def ordered(x):
    # メンバーの並びは引数の並びと usage に出るので、sort_keys で失われないよう配列にする
    if isinstance(x, dict):
        return {k: [[n, ordered(m)] for n, m in v.items()]
                if k == 'members' and isinstance(v, dict) else ordered(v)
                for k, v in x.items()}
    return [ordered(v) for v in x] if isinstance(x, list) else x


def refs(x):
    if isinstance(x, dict):
        for k, v in x.items():
            if k == 'shape' and isinstance(v, str):
                yield v
            else:
                yield from refs(v)
    elif isinstance(x, list):
        for v in x:
            yield from refs(v)


class ServiceFacts:
    """1 サービスの API 定義。sdk-extras を合成した後の値を loader から得る。"""

    def __init__(self, session, name):
        loader = session.get_component('data_loader')

        def load(kind):
            from botocore.exceptions import DataNotFoundError
            try:
                return loader.load_service_model(name, kind)
            except DataNotFoundError:
                return {}

        self.raw = load('service-2')
        self.pages = load('paginators-1').get('pagination', {})
        self.waiters = load('waiters-2').get('waiters', {})
        shapes = self.raw.get('shapes', {})
        self.edges = {k: set(refs(v)) for k, v in shapes.items()}
        self.shape_sha = {k: sha(ordered(clean(v))) for k, v in shapes.items()}
        self.shape_docs = {k: sha(list(doc_strings(v))) for k, v in shapes.items()}
        self.common = sha([clean(self.raw.get('metadata', {})),
                           clean(load('endpoint-rule-set-1'))])
        self.ops, self.op_docs = {}, {}
        for op_name, op in self.raw.get('operations', {}).items():
            seen, todo = set(), list(refs(op))
            while todo:
                s = todo.pop()
                if s not in seen:
                    seen.add(s)
                    todo.extend(self.edges[s])
            names = sorted(seen)
            self.ops[op_name] = sha([ordered(clean(op)), [[s, self.shape_sha[s]] for s in names],
                                     self.pages.get(op_name)])
            self.op_docs[op_name] = sha([list(doc_strings(op)),
                                         [[s, self.shape_docs[s]] for s in names]])


# ---- コマンド表 ----

def handler_modules(handler):
    """イベントに登録された呼び出し可能オブジェクトの定義元。"""
    found = set()
    todo = [handler]
    while todo:
        h = todo.pop()
        if isinstance(h, functools.partial):
            todo.append(h.func)
            todo.extend(a for a in h.args if callable(a))
            todo.extend(a for a in h.keywords.values() if callable(a))
            continue
        owner = getattr(h, '__self__', None)
        if owner is not None:
            found.add(type(owner).__module__)
        mod = getattr(h, '__module__', None)
        found.add(mod if isinstance(mod, str) else type(h).__module__)
        for cell in getattr(h, '__closure__', None) or ():
            try:
                if callable(cell.cell_contents):
                    todo.append(cell.cell_contents)
            except ValueError:
                pass
    return {m for m in found if m and m.startswith('awscli.')}


def plain(value):
    try:
        json.dumps(value)
        return value
    except TypeError:
        if isinstance(value, (set, frozenset, dict)) or hasattr(value, '__iter__'):
            return sorted(str(v) for v in value) if isinstance(value, (set, frozenset)) \
                else [str(v) for v in value]
        return re.sub(r' at 0x[0-9a-f]+', '', repr(value))


def arguments(table):
    out = []
    for name, arg in table.items():
        item = {'name': name, 'type': arg.cli_type_name or 'string',
                'required': bool(arg.required), 'positional': bool(arg.positional_arg)}
        if arg.nargs is not None:
            item['nargs'] = arg.nargs
        if arg.choices:
            item['choices'] = [plain(c) for c in arg.choices]
        default = getattr(arg, '_default', None)
        if default is not None:
            item['default'] = plain(default)
        out.append(item)
    return out


def arg_docs(table):
    return [[n, str(getattr(a, 'documentation', '') or '')] for n, a in table.items()]


def inline_shape(model):
    """API 定義に無い、カスタマイズが作った引数の型。"""
    out = {'type': model.type_name}
    if model.type_name == 'structure':
        out['members'] = {n: inline_shape(m) for n, m in model.members.items()}
        out['required'] = list(model.required_members)
    elif model.type_name == 'list':
        out['member'] = inline_shape(model.member)
    elif model.type_name == 'map':
        out['key'], out['value'] = inline_shape(model.key), inline_shape(model.value)
    elif getattr(model, 'enum', None):
        out['enum'] = list(model.enum)
    return out


def bindings(cmd):
    """引数の書き方と、値の型。ケースを作るためだけに使い、台帳には入れない。"""
    from awscli.arguments import CLIArgument
    model = cmd._operation_model
    members = model.input_shape.members if model.input_shape else {}
    out = []
    for name, arg in cmd.arg_table.items():
        # 値を取るかどうかは、上流が実際に登録する argparse の設定から読む
        parser = argparse.ArgumentParser(add_help=False, conflict_handler='resolve')
        arg.add_to_parser(parser)
        action = parser._actions[-1]
        item = {'name': name, 'flag': action.nargs == 0,
                'positional': not action.option_strings, 'many': action.nargs in ('*', '+')}
        serialized = getattr(arg, '_serialized_name', None)
        shape = getattr(arg, 'argument_model', None)
        if isinstance(arg, CLIArgument) and serialized in members \
                and members[serialized].type_name == arg.cli_type_name:
            item['member'] = serialized
        elif shape is not None:
            item['shape'] = inline_shape(shape)
        out.append(item)
    return out


class Walker:
    def __init__(self):
        from awscli.clidriver import create_clidriver
        self.driver = create_clidriver()
        self.session = self.driver.session
        self.emitter = self.session.get_component('event_emitter')
        self.table = self.driver.subcommand_table
        self.facts = {}
        # 全コマンドに効くモジュール。ページングのように、引数表を作るときに
        # コマンド名を指定してハンドラーを追加登録するものも、個別処理とは数えない
        self.generic = set()
        for e in ('building-argument-table', *RUNTIME_EVENTS, 'process-cli-arg', *CLIENT_EVENTS):
            for h in self.handlers(f'{e}.zz-probe.zz-probe'):
                self.generic |= handler_modules(h)

    def service_facts(self, name):
        if name not in self.facts:
            self.facts[name] = ServiceFacts(self.session, name)
        return self.facts[name]

    def handlers(self, event):
        ensure = getattr(self.emitter, '_ensure_initialized', None)
        if ensure:
            ensure(event)
        return list(self.emitter._handlers.prefix_search(event))

    def own_handlers(self, event, probe):
        """event だけに効くハンドラー。同じ形の架空の event にも効くものは共通とみなす。"""
        generic = {id(h) for h in self.handlers(probe)}
        found = set()
        for h in self.handlers(event):
            if id(h) not in generic:
                found |= handler_modules(h)
        return found - self.generic

    def walk(self, top):
        out, nodes = [], []
        self._visit(self.table[top], [top], out, nodes)
        service = getattr(self._real(self.table[top]), '_service_name', None)
        facts = self.service_facts(service) if service else None
        return {
            'top': top, 'service': service, 'commands': out, 'nodes': nodes,
            'ops': facts.ops if facts else {}, 'common': facts.common if facts else None,
        }

    @staticmethod
    def _real(cmd):
        return cmd._resolve() if hasattr(cmd, '_resolve') else cmd

    def _visit(self, cmd, path, out, nodes):
        from awscli.clidriver import ServiceCommand
        cmd = self._real(cmd)
        children = cmd.subcommand_table
        nodes.append(['/'.join(path), arguments(cmd.arg_table)])
        if not children or self._runnable(cmd):
            out.append(self._describe(cmd, path))
        extra = set()
        if isinstance(cmd, ServiceCommand):
            extra = self.own_handlers(f'building-command-table.{cmd.name}',
                                      'building-command-table.zz-probe')
        for name, child in children.items():
            child = self._real(child)
            child._ledger_parent_modules = extra if not self._from_model(child, cmd, name) else set()
            self._visit(child, path + [name], out, nodes)

    @staticmethod
    def _from_model(child, parent, name):
        """カスタマイズされず、API 定義から作られたままの操作か。"""
        from awscli.clidriver import ServiceOperation
        from botocore import xform_name
        return (type(child) is ServiceOperation
                and xform_name(child._operation_model.name, '-') == name) or name == 'wait'

    @staticmethod
    def _runnable(cmd):
        """子を持つが、それ自体も実行できるコマンド (`aws configure` など) か。"""
        import inspect
        import textwrap
        from awscli.clidriver import ServiceCommand, ServiceOperation
        from awscli.customizations.commands import BasicCommand
        if isinstance(cmd, ServiceOperation):
            return True
        if isinstance(cmd, ServiceCommand) or not isinstance(cmd, BasicCommand):
            return False
        run = type(cmd)._run_main
        if run is BasicCommand._run_main:
            return False
        tree = ast.parse(textwrap.dedent(inspect.getsource(run)))
        calls = {ast.unparse(n.func) for n in ast.walk(tree) if isinstance(n, ast.Call)}
        return not calls <= {'self._raise_usage_error'}

    def _describe(self, cmd, path):
        from awscli.clidriver import ServiceOperation
        args = arguments(cmd.arg_table)
        modules = set(getattr(cmd, '_ledger_parent_modules', ()))
        cls = type(cmd).__module__
        row = {'id': '/'.join(path), 'arguments': args, 'readonly': False, 'paginated': False,
               'classModule': cls,
               'docs': [arg_docs(cmd.arg_table), self._description(cmd)]}
        if not isinstance(cmd, ServiceOperation):
            lineage = '_'.join(path)
            for e in (f'building-arg-table.{lineage}', f'building-command-table.{lineage}',
                      f'before-building-argument-table-parser.{".".join(path)}'):
                probe = e.split('.')[0] + '.zz-probe'
                modules |= self.own_handlers(e, probe)
            return {**row, 'kind': 'custom', 'modules': sorted(modules)}

        model = cmd._operation_model
        service = model.service_model.service_name
        facts = self.service_facts(service)
        raw = facts.raw['operations'][model.name]
        row.update(operation=model.name, service=service,
                   protocol=model.service_model.resolved_protocol,
                   readonly=raw.get('readonly') is True, bindings=bindings(cmd))
        if type(cmd).__module__ == 'awscli.customizations.waiters':
            waiter = next(n for n in facts.waiters if n == cmd._operation_caller._waiter_name)
            row['docs'].append(facts.op_docs[model.name])
            return {**row, 'kind': 'waiter', 'modules': [], 'waiterName': waiter,
                    'waiter': sha(clean(facts.waiters[waiter]))}

        row['paginated'] = model.name in facts.pages
        row['docs'].append(facts.op_docs[model.name])
        parent, name = cmd._parent_name, cmd._name
        modules |= self.own_handlers(f'building-argument-table.{parent}.{name}',
                                     'building-argument-table.zz-probe.zz-probe')
        sid = model.service_model.service_id.hyphenize()
        events = [(e, parent, name) for e in RUNTIME_EVENTS]
        events += [('process-cli-arg', s, name)
                   for s in sorted({parent, model.service_model.endpoint_prefix})]
        events += [(e, sid, model.name) for e in CLIENT_EVENTS]
        runtime, exact = set(), set()
        for e, service_part, op_part in events:
            event = f'{e}.{service_part}.{op_part}'
            runtime |= self.own_handlers(event, f'{e}.zz-probe.zz-probe')
            exact |= self.own_handlers(event, f'{e}.{service_part}.zz-probe')
        # botocore 自身のハンドラーは全体で共有するコードとして扱う
        runtime = {m for m in runtime if m.startswith('awscli.customizations.')}
        # サービス全体に効く処理は code 指紋には入れるが、個別対応が要る印にはしない
        exact &= runtime
        # サービス固有のハンドラーが効かない名前で同じ操作を作り、引数を比べる
        bare = ServiceOperation(name='zz-probe', parent_name='zz-probe', session=self.session,
                                operation_model=model, operation_caller=None)
        pristine = (type(cmd) is ServiceOperation and path[-1] == self._cli_name(model)
                    and arguments(bare.arg_table) == args and not exact)
        return {**row, 'kind': 'model' if pristine else 'model-modified',
                'modules': sorted(modules | runtime)}

    @staticmethod
    def _cli_name(model):
        from botocore import xform_name
        return xform_name(model.name, '-')

    @staticmethod
    def _description(cmd):
        out = []
        for key in ('DESCRIPTION', 'SYNOPSIS', 'EXAMPLES'):
            v = getattr(cmd, key, '')
            out.append(v if isinstance(v, str) else str(getattr(v, 'filename', '')))
        return out


# ---- Python ソースの帰属 ----

class Sources:
    def __init__(self):
        self.text, self.sha, self.assets = {}, {}, defaultdict(set)
        base = os.path.join(SRC, 'awscli')
        for d, dirs, names in os.walk(base):
            rel = os.path.relpath(d, SRC).replace(os.sep, '/')
            dirs[:] = sorted(x for x in dirs if x not in ('__pycache__', '.changes'))
            if rel in ('awscli/examples', 'awscli/topics'):
                dirs[:] = []
                continue
            if rel == 'awscli/botocore/data':
                dirs[:] = []  # サービスごとの定義は model 指紋が受け持つ
            for n in sorted(names):
                p = f'{rel}/{n}'
                if n.endswith('.pyc') or p == 'awscli/data/ac.index':
                    continue
                data = open(os.path.join(SRC, p), 'rb').read()
                if p in ('awscli/__init__.py', 'awscli/botocore/__init__.py'):
                    # 版番号は User-Agent にしか出ない。含めると毎回 shared が変わる
                    data = re.sub(rb"(?m)^__version__ = .*$", b'', data)
                self.sha[p] = sha(data)
                if n.endswith('.py'):
                    self.text[p] = data.decode()
        for p in self.sha:
            if p.startswith(CUSTOM) and p not in self.text:
                d = os.path.dirname(p)
                while not any(os.path.dirname(t) == d for t in self.text):
                    d = os.path.dirname(d)
                self.assets[d].add(p)
        self.direct = {p: self._imports(p) for p in self.text if p.startswith(CUSTOM)}

    def file_of(self, module):
        base = module.replace('.', '/')
        for p in (f'{base}.py', f'{base}/__init__.py'):
            if p in self.text:
                return p
        return None

    def _imports(self, path):
        """読み込む customizations のファイル。関数の中の import も含める。"""
        package = path[:-3].split('/')[:-1]
        found = set()

        def add(module):
            f = self.file_of(module)
            if f and f.startswith(CUSTOM):
                found.add(f)
            return f

        for node in ast.walk(ast.parse(self.text[path])):
            if isinstance(node, ast.Import):
                for a in node.names:
                    add(a.name)
            elif isinstance(node, ast.ImportFrom):
                base = package[:len(package) - node.level + 1] if node.level else []
                module = '.'.join(base + (node.module.split('.') if node.module else []))
                for a in node.names:
                    if not add(f'{module}.{a.name}'):
                        add(module)
            elif isinstance(node, ast.Constant) and isinstance(node.value, str) \
                    and node.value.startswith('awscli.customizations.'):
                add(node.value)  # importlib などで文字列から読むもの
        return found - {path}

    @functools.lru_cache(None)
    def closure(self, seeds):
        seen, todo = set(), list(seeds)
        while todo:
            p = todo.pop()
            if p not in seen:
                seen.add(p)
                todo.extend(self.direct.get(p, ()))
        for p in list(seen):
            seen |= self.assets.get(os.path.dirname(p), set())
            parts = os.path.dirname(p).split('/')
            for i in range(3, len(parts) + 1):  # 親パッケージの __init__ も実行される
                init = '/'.join(parts[:i]) + '/__init__.py'
                if init in self.text:
                    seen.add(init)
        return frozenset(seen)


def example_docs(command_id):
    """そのコマンドの例と説明文のファイル。"""
    base = os.path.join(SRC, 'awscli/examples', *command_id.split('/'))
    files = [f'{base}.rst'] + [os.path.join(base, n) for n in
                               ('_description.rst', '_examples.rst', '_synopsis.rst')]
    return [sha(open(f, 'rb').read()) for f in files if os.path.isfile(f)]


def called_operations(files, sources, services, own_service):
    """独自コマンドが呼びうる API 操作を、コード中の名前から広めに推定する。"""
    words, literals = set(), set()
    paths = [p for p in files if p in sources.text]
    if any('s3transfer' in sources.text[p] for p in paths):
        paths += [p for p in sources.text if p.startswith('awscli/s3transfer/')]
        literals.add('s3')
    for p in paths:
        words |= sources_words(sources.text[p])
        literals |= set(re.findall(r'''['"]([a-z0-9-]+)['"]''', sources.text[p]))
    if own_service:
        literals.add(own_service)
    out = []
    for s in sorted(literals & services.keys()):
        hits = sorted(op for op in services[s]['ops']
                      if op in words or services[s]['snake'][op] in words)
        if hits:
            out.append([s, services[s]['common'], [[op, services[s]['ops'][op]] for op in hits]])
    return out


@functools.lru_cache(None)
def sources_words(text):
    return frozenset(re.findall(r'[A-Za-z_][A-Za-z0-9_]+', text))


# ---- 実行 ----

def work(top):
    # 上流はプラグインを遅延読み込みするので、同じプロセスで先に見たサービスの
    # ハンドラーが残ると結果が変わる。実際の利用と同じく、毎回まっさらな状態から始める
    return Walker().walk(top)


def model_size(top):
    base = os.path.join(SRC, 'awscli/botocore/data', top)
    return sum(os.path.getsize(os.path.join(d, n)) for d, _, ns in os.walk(base) for n in ns)


def main():
    jobs = int(sys.argv[3]) if len(sys.argv) > 3 else max(2, (os.cpu_count() or 4) - 2)
    tops = sorted(Walker().table, key=lambda t: (-model_size(t), t))
    with multiprocessing.get_context('spawn').Pool(jobs) as pool:
        results = sorted(pool.imap_unordered(work, tops, 1), key=lambda r: r['top'])

    from botocore import xform_name
    services = {r['service']: {'ops': r['ops'], 'common': r['common'],
                               'snake': {op: xform_name(op) for op in r['ops']}}
                for r in results if r['service']}
    sources = Sources()

    # 2 つ以上のサービスから届くファイルは shared に置く。
    # ただし、独自コマンドのクラスを定義するファイルは必ずそのコマンドの own に残す。
    reach, users = {}, defaultdict(set)
    for r in results:
        for c in r['commands']:
            files = {sources.file_of(m) for m in [*c['modules'], c['classModule']]}
            seeds = {f for f in files if f and f.startswith(CUSTOM)} - GENERIC_FILES
            reach[c['id']] = sources.closure(frozenset(seeds))
            for f in reach[c['id']]:
                users[f].add(r['top'])
    own_files, commands, forms = set(), [], {}
    for r in results:
        for c in r['commands']:
            cls = sources.file_of(c['classModule'])
            own = sorted(f for f in reach[c['id']] if f not in GENERIC_FILES
                         and (len(users[f]) == 1 or f == cls))
            own_files |= {f for f in own if len(users[f]) == 1}
            if c['kind'] == 'custom':
                model = called_operations(reach[c['id']], sources, services, r['service'])
            else:
                s = services[c['service']]
                model = [s['common'], s['ops'][c['operation']], c.get('waiter')]
            row = {k: c[k] for k in ('id', 'kind', 'operation', 'protocol', 'readonly', 'paginated')
                   if k in c}
            if c['kind'] != 'custom':
                forms[c['id']] = {'service': c['service'], 'waiter': c.get('waiterName'),
                                  'bindings': c['bindings']}
            commands.append({
                **row, 'arguments': c['arguments'], 'sources': own,
                'model': sha(model), 'code': sha([[f, sources.sha[f]] for f in own]),
                'docs': sha([c['docs'], example_docs(c['id'])]),
            })
    pyproject = open(os.path.join(SRC, 'pyproject.toml')).read()
    deps = re.search(r'(?ms)^dependencies = \[.*?^\]', pyproject).group(0)
    shared = sorted([f, h] for f, h in sources.sha.items() if f not in own_files)
    json.dump({
        'shared': sha([shared, deps]),
        'sharedFiles': [f for f, _ in shared],
        'commands': commands,
        'nodes': [n for r in results for n in r['nodes']],
        'files': sources.sha,
        'forms': forms,
    }, open(sys.argv[2], 'w'), ensure_ascii=False)


if __name__ == '__main__':
    main()
