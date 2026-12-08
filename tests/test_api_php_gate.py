"""The api.php access gate, exercised under PHP's built-in server.

A stub upstream stands in for FastAPI and records what the proxy forwards.
Skipped when no php binary is installed.
"""

import json
import shutil
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
API_PHP = ROOT / "frontend" / "crazy" / "api.php"
TOKEN = "TestToken123456"  # test-only value
SHARED_SECRET = "upstream-shared-secret"

pytestmark = pytest.mark.skipif(
    shutil.which("php") is None, reason="php is not installed"
)


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class Upstream(BaseHTTPRequestHandler):
    received: list[dict] = []

    def do_GET(self):
        Upstream.received.append({
            "path": self.path,
            "service": self.headers.get("X-Life-Bio-Service"),
            "access": self.headers.get("X-Life-Bio-Access"),
        })
        body = json.dumps({"upstream": "ok"}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def start_php(docroot: Path, port: int) -> subprocess.Popen:
    process = subprocess.Popen(
        ["php", "-S", f"127.0.0.1:{port}", "-t", str(docroot)],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    for _ in range(50):
        try:
            socket.create_connection(("127.0.0.1", port), 0.1).close()
            return process
        except OSError:
            time.sleep(0.1)
    process.kill()
    raise RuntimeError("php -S did not start")


def make_site(tmp_path: Path, upstream_port: int, access_token: str) -> Path:
    docroot = tmp_path / "site"
    docroot.mkdir()
    shutil.copy(API_PHP, docroot / "api.php")
    (docroot / "api-config.php").write_text(
        "<?php\nreturn [\n"
        f"    'droplet_url' => 'http://127.0.0.1:{upstream_port}',\n"
        f"    'shared_secret' => '{SHARED_SECRET}',\n"
        f"    'access_token' => '{access_token}',\n"
        "];\n"
    )
    return docroot


def call(port: int, token: str | None = None, path: str = "/v1/bootstrap"):
    query = f"path={path}" if token is None else f"token={token}&path={path}"
    request = urllib.request.Request(f"http://127.0.0.1:{port}/api.php?{query}")
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            return response.status, json.loads(response.read() or b"null")
    except urllib.error.HTTPError as error:
        return error.code, json.loads(error.read() or b"null")


@pytest.fixture()
def upstream():
    port = free_port()
    server = HTTPServer(("127.0.0.1", port), Upstream)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    Upstream.received = []
    yield port
    server.shutdown()


@pytest.fixture()
def site(tmp_path, upstream):
    port = free_port()
    process = start_php(make_site(tmp_path, upstream, TOKEN), port)
    yield port
    process.kill()


def test_missing_token_is_refused_and_never_forwarded(site):
    status, body = call(site)
    assert status == 403
    assert body["code"] == "ACCESS_DENIED"
    assert Upstream.received == []


def test_wrong_token_is_refused(site):
    status, body = call(site, TOKEN[:-1] + "x")
    assert status == 403
    assert body["code"] == "ACCESS_DENIED"
    assert Upstream.received == []


def test_correct_token_is_proxied_and_not_forwarded(site):
    status, body = call(site, TOKEN)
    assert status == 200
    assert body == {"upstream": "ok"}
    assert Upstream.received == [{
        "path": "/v1/bootstrap",
        "service": SHARED_SECRET,
        "access": None,
    }]


def test_short_token_works(tmp_path, upstream):
    port = free_port()
    process = start_php(make_site(tmp_path, upstream, "7XKP3LQ97YC"), port)
    try:
        status, _ = call(port, "7XKP3LQ97YC")
        assert status == 200
    finally:
        process.kill()


@pytest.mark.parametrize("configured", ["", "CHANGE_ME"])
def test_unset_server_token_fails_closed(tmp_path, upstream, configured):
    port = free_port()
    process = start_php(make_site(tmp_path, upstream, configured), port)
    try:
        status, body = call(port, configured)
        assert status == 503
        assert body["code"] == "ACCESS_NOT_CONFIGURED"
        assert Upstream.received == []
    finally:
        process.kill()


def test_config_file_prints_nothing_when_requested_directly(site):
    with urllib.request.urlopen(
        f"http://127.0.0.1:{site}/api-config.php", timeout=10
    ) as response:
        assert response.read() == b""
