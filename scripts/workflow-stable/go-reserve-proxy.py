#!/usr/bin/env python3
"""A local per-request Go worker budget gate. The leader does not traverse this proxy."""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sys
import threading
import time
import uuid
from urllib.error import HTTPError
from urllib.request import Request, urlopen
sys.dont_write_bytecode = True
sys.pycache_prefix = "/dev/null"
sys.path.insert(0, str(Path(__file__).resolve().parent))
from go_reserve import Budget, Reserved, request_bound

API = 'https://opencode.ai/inference/go'


class Upstream:
    def __init__(self, key):
        self.key = key
        self.models = {}
        self.observed = 0
        # Go may be shared by multiple API keys. One conservative host-wide pool prevents key-level races.
        self.budget_file = Path.home()/'.cache/workflow-stable/go-reserve/shared/weekly.json'

    @property
    def budget(self):
        return Budget(self.budget_file)

    def get(self, path):
        with urlopen(Request(API + path, headers={'Authorization': 'Bearer ' + self.key,
                    'User-Agent': 'spamkt-workflow/go-reserve'}), timeout=8) as response:
            return json.load(response)

    def model(self, name):
        if time.time() - self.observed > 60:
            self.models = {m['id']: m for m in self.get('/v1/models')['data']}
            self.observed = time.time()
        return self.models[name]


class Proxy(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, upstream):
        self.upstream = upstream
        self.secret = uuid.uuid4().hex
        super().__init__(('127.0.0.1', 0), Handler)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass  # never record prompts, keys, paths, provider messages or response text

    def reject(self, status, message):
        body = json.dumps({'error': {'message': message, 'type': 'workflow_capacity'}}).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        base = '/' + self.server.secret
        suffix = self.path[len(base):] if self.path.startswith(base) else ''
        if suffix not in ('/chat/completions', '/responses'):
            return self.reject(404, 'unsupported Go request path')
        lease = None
        actual = None
        upstream = self.server.upstream
        try:
            size = int(self.headers.get('Content-Length', 0))
            if not 0 < size <= 16_000_000:
                return self.reject(400, 'invalid Go request size')
            data = json.loads(self.rfile.read(size))
            if suffix == '/chat/completions' and data.get('stream') is True:
                data.setdefault('stream_options', {})['include_usage'] = True
            body = json.dumps(data).encode()
            model = upstream.model(data['model'])
            monthly = min(model['go']['monthly_usage'].values())
            usage = upstream.get('/v1/usage')['usage']
            lease = upstream.budget.reserve(usage['weekly'], request_bound(model), usage['rolling'])
            headers = {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + upstream.key,
                       'User-Agent': self.headers.get('User-Agent', 'spamkt-workflow/go-reserve')}
            session = self.headers.get('x-opencode-session')
            if session: headers['x-opencode-session'] = session
            request = Request(API + '/openai/v1' + suffix, data=body, headers=headers, method='POST')
            try:
                response = urlopen(request, timeout=300)
            except HTTPError as error:
                response = error
            with response:
                self.send_response(response.status)
                self.send_header('Content-Type', response.headers.get('Content-Type', 'application/json'))
                self.end_headers()
                streamed = 'text/event-stream' in response.headers.get('Content-Type', '')
                for line in response:
                    try:
                        event = json.loads(line[5:].strip() if streamed and line.startswith(b'data:') else line)
                        if isinstance(event, dict):
                            usage = event.get('usage')
                            if not isinstance(usage, dict):
                                response_obj = event.get('response')
                                usage = response_obj.get('usage') if isinstance(response_obj, dict) and isinstance(response_obj.get('usage'), dict) else {}
                            meta = usage.get('opencode') if isinstance(usage, dict) else None
                            cost = meta.get('list_cost') if isinstance(meta, dict) else None
                        else:
                            cost = None
                        if type(cost) in (int, float) and cost >= 0:
                            actual = cost / monthly * 200
                    except (ValueError, AttributeError, TypeError):
                        pass
                    self.wfile.write(line)
                    self.wfile.flush()
        except Reserved as error:
            self.reject(429, str(error))
        except (OSError, ValueError, KeyError, TypeError):
            if lease is None:
                self.reject(503, 'Go usage telemetry unavailable; worker request was not sent')
            # After admission a stream may have consumed its budget. Keep the bound when usage is missing.
        finally:
            if lease is not None:
                upstream.budget.finish(lease, actual)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--key-env', required=True)
    parser.add_argument('--ready-file', required=True)
    parser.add_argument('--parent', required=True, type=int)
    args = parser.parse_args()
    key = os.environ.get(args.key_env)
    if not key: raise ValueError('missing Go API key')
    proxy = Proxy(Upstream(key))
    Path(args.ready_file).write_text('http://127.0.0.1:' + str(proxy.server_port) + '/' + proxy.secret)
    def watch():
        while os.getppid() == args.parent:
            time.sleep(.5)
        os._exit(0)
    threading.Thread(target=watch, daemon=True).start()
    proxy.serve_forever()


if __name__ == '__main__':
    main()
