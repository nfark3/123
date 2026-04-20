"""Threaded static server + reverse proxy for local dev."""
import http.server
import socketserver
import urllib.request
import os

PORT = 9001
BACKEND = "http://127.0.0.1:8002"
STATIC_DIR = os.path.dirname(os.path.abspath(__file__))

class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=STATIC_DIR, **kw)

    def do_GET(self):
        if self.path.startswith("/rocket/api/") or self.path.startswith("/api/"):
            return self._proxy()
        if self.path.startswith("/ws/") or self.path.startswith("/rocket/ws/"):
            self.send_error(501, "WebSocket not supported")
            return
        if self.path.startswith("/rocket/"):
            self.path = self.path[len("/rocket"):]
        super().do_GET()

    def do_POST(self):
        if self.path.startswith("/rocket/api/") or self.path.startswith("/api/"):
            return self._proxy()
        self.send_error(404)

    def _proxy(self):
        backend_path = self.path
        if backend_path.startswith("/rocket"):
            backend_path = backend_path[len("/rocket"):]
        url = BACKEND + backend_path

        content_len = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(content_len) if content_len else None

        req = urllib.request.Request(url, data=body, method=self.command)
        for h in ("Content-Type", "Accept"):
            v = self.headers.get(h)
            if v:
                req.add_header(h, v)

        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                data = resp.read()
                self.send_response(resp.status)
                for k, v in resp.getheaders():
                    if k.lower() not in ("transfer-encoding", "connection"):
                        self.send_header(k, v)
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                self.wfile.write(data)
        except urllib.error.HTTPError as e:
            data = e.read()
            self.send_response(e.code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            self.wfile.write(data)
        except Exception as e:
            self.send_error(502, str(e))

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()

    def log_message(self, fmt, *args):
        pass  # silent

class ThreadedServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True

if __name__ == "__main__":
    print(f"🚀 Production build on http://localhost:{PORT}")
    print(f"   API proxy → {BACKEND}")
    ThreadedServer(("0.0.0.0", PORT), Handler).serve_forever()
