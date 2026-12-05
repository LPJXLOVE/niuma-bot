"""Evaluation-only OpenAI-compatible local embedding server; no credentials or real user data."""
import argparse
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from fastembed import TextEmbedding

p = argparse.ArgumentParser()
p.add_argument('--port', type=int, default=17781)
p.add_argument('--cache', default='/tmp/openbot-memory-embedding-models')
p.add_argument('--model', default='BAAI/bge-small-zh-v1.5')
args = p.parse_args()
model_id = args.model
started = time.perf_counter()
model = TextEmbedding(model_name=model_id, cache_dir=args.cache, threads=4)
lock = threading.Lock()
print(json.dumps({'ready': True, 'model': model_id, 'loadSeconds': time.perf_counter() - started, 'port': args.port}), flush=True)

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.end_headers()
        self.wfile.write(json.dumps({'model': model_id, 'ready': True}).encode())

    def do_POST(self):
        start = time.perf_counter()
        try:
            body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            if body.get('model') != model_id:
                raise ValueError('unsupported embedding model')
            texts = body['input'] if isinstance(body['input'], list) else [body['input']]
            with lock:
                vectors = list(model.embed(texts, batch_size=32))
            result = {'model': model_id, 'data': [{'index': i, 'embedding': v.tolist()} for i, v in enumerate(vectors)], 'elapsedMs': (time.perf_counter()-start)*1000, 'usage': {'localCompute': True, 'tokensNotReported': True}}
            self.send_response(200)
        except Exception as e:
            result = {'error': str(e)}; self.send_response(400)
        self.send_header('Content-Type', 'application/json'); self.end_headers()
        self.wfile.write(json.dumps(result).encode())

    def log_message(self, *_):
        pass

ThreadingHTTPServer(('127.0.0.1', args.port), Handler).serve_forever()
