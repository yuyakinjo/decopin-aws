"""生成したケースを上流の Python の中で動かし、結果を JSON で返す。

usage: python -I -B replay.py <aws-cli のソース> < ケース (1 行 1 件)

ケースが意図どおりに働くことを、生成器の試験で確かめるためだけに使う。プロセスを立ち上げ直さず
HTTP の送信も差し替えるので速いが、公式配布物の実行ではない。検証の証拠にはならない。
"""

import base64
import contextlib
import io
import json
import os
import sys
import tempfile
import time

sys.path.insert(0, os.path.abspath(sys.argv[1]))
os.environ.update(AWS_ACCESS_KEY_ID='AKIDEXAMPLE', AWS_SECRET_ACCESS_KEY='dummy',
                  AWS_REGION='us-east-1', AWS_DEFAULT_REGION='us-east-1', AWS_PAGER='',
                  AWS_MAX_ATTEMPTS='1', AWS_CONFIG_FILE='/dev/null',
                  AWS_SHARED_CREDENTIALS_FILE='/dev/null', TZ='UTC')
time.tzset()

import awscli  # noqa: E402, F401  同梱の botocore を読み込めるようにする
import botocore.httpsession  # noqa: E402
from awscli.clidriver import AWSCLIEntryPoint, create_clidriver  # noqa: E402
from botocore.awsrequest import AWSResponse  # noqa: E402
from botocore.loaders import Loader  # noqa: E402

models = {}
load = Loader.load_service_model


def load_once(self, service_name, type_name, api_version=None):
    key = (service_name, type_name, api_version)
    if key not in models:
        models[key] = load(self, service_name, type_name, api_version)
    return models[key]


# 1 件ごとに CLI を作り直すので、読み取り専用の API 定義だけは使い回す
Loader.load_service_model = load_once
time.sleep = lambda *_: None
state = {}


class Raw(io.BytesIO):
    def stream(self, *_args, **_kwargs):
        data = self.read()
        while data:
            yield data
            data = self.read()


def send(_self, request):
    state['requests'] += 1
    if not state['responses']:
        state['starved'] = True
        raise RuntimeError(f'NO_RESPONSE {request.method} {request.url}')
    r = state['responses'].pop(0)
    if 'bodyBase64' in r:
        body = base64.b64decode(r['bodyBase64'])
    else:
        body = r.get('body', '')
        body = (body if isinstance(body, str) else json.dumps(body)).encode()
    return AWSResponse(request.url, r['status'], botocore.compat.HTTPHeaders.from_dict(
        {'content-length': str(len(body)), **r.get('headers', {})}), Raw(body))


botocore.httpsession.URLLib3Session.send = send


def run(case):
    state.update(requests=0, starved=False, responses=list(case['responses']))
    out, err = io.TextIOWrapper(io.BytesIO(), 'utf-8'), io.StringIO()
    with tempfile.TemporaryDirectory() as d:
        os.chdir(d)
        for name, text in case.get('files', {}).items():
            with open(name, 'w') as f:
                f.write(text)
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                rc = AWSCLIEntryPoint(create_clidriver(case['argv'])).main(case['argv'])
            except SystemExit as e:
                rc = e.code
            except Exception as e:  # noqa: BLE001
                rc = f'{type(e).__name__}: {e}'[:300]
        os.chdir('/')
    out.flush()
    return {'command': case['command'], 'id': case['id'], 'rc': rc, 'requests': state['requests'],
            'unused': len(state['responses']), 'starved': state['starved'], 'stdout': out.buffer.getvalue().decode(),
            'stderr': err.getvalue()[-600:]}


for line in sys.stdin:
    print(json.dumps(run(json.loads(line))), file=sys.__stdout__, flush=True)
