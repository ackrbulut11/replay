"""
Sağlayıcıların ortak HTTP yardımcısı: bağlantı gerçekten yeniden kullanılıyor mu?

Ağa çıkılmaz: testler yerelde küçük bir HTTP/1.1 sunucusu açar ve ona kaç AYRI
bağlantı geldiğini sayar.
"""

from __future__ import annotations

import queue
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

import requests

from app.data.providers import binance as binance_mod
from app.data.providers import http


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"  # keep-alive

    def do_GET(self):
        self.server.ports.append(self.client_address[1])
        self.server.cookies.append(self.headers.get("Cookie"))
        body = b"{}"
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Set-Cookie", "iz=1; Path=/")
        self.end_headers()
        self.wfile.write(body)
        # Yanıt "bağlantı açık" der ama sunucu hemen kapatır: istemcinin
        # elindeki boştaki bağlantı bayatlar.
        if self.path == "/kapat":
            self.close_connection = True

    def log_message(self, *args):
        pass


class TestPooledGet(unittest.TestCase):
    def setUp(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.server.daemon_threads = True
        self.server.ports = []
        self.server.cookies = []
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.server.server_port}"
        for patcher in (
            mock.patch.object(http, "_idle", {}),
            mock.patch.object(http, "MAX_IDLE_SESSIONS", 2),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def test_connection_survives_the_thread_that_opened_it(self):
        """`/quotes` her istekte yeni iş parçacıkları açıyor; bağlantı yine de yaşamalı."""
        for _ in range(3):
            worker = threading.Thread(target=http.get, args=(self.base + "/",))
            worker.start()
            worker.join()
        self.assertEqual(len(self.server.ports), 3)
        self.assertEqual(len(set(self.server.ports)), 1)

    def test_connection_closed_by_the_server_is_not_an_error(self):
        http.get(self.base + "/kapat")
        time.sleep(0.05)
        self.assertEqual(http.get(self.base + "/").status_code, 200)

    def test_cookies_are_not_carried_between_requests(self):
        http.get(self.base + "/")
        http.get(self.base + "/")
        self.assertEqual(self.server.cookies, [None, None])

    def test_idle_sessions_are_bounded(self):
        threads = [threading.Thread(target=http.get, args=(self.base + "/",)) for _ in range(8)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertLessEqual(http._idle_sessions(self.base).qsize(), 2)


class TestRetryPolicy(unittest.TestCase):
    """Yalnızca BİZİM bayat bağlantımız tekrar denenir."""

    def _run(self, idle_session, error):
        idle = queue.LifoQueue()
        if idle_session is not None:
            idle.put(idle_session)
        fresh = mock.Mock()
        fresh.get.side_effect = error
        with mock.patch.object(http, "_idle", {"x": idle}), \
                mock.patch.object(http, "_new_session", return_value=fresh):
            with self.assertRaises(type(error)):
                http.get("http://x")
        return fresh.get.call_count, idle.qsize()

    def test_dropped_idle_connection_is_retried_once(self):
        dropped = requests.exceptions.ConnectionError(http.ProtocolError("kapandi"))
        stale = mock.Mock()
        stale.get.side_effect = dropped
        self.assertEqual(self._run(stale, dropped), (1, 0))
        self.assertEqual(stale.get.call_count, 1)

    def test_timeout_is_not_retried(self):
        timeout = requests.exceptions.ReadTimeout("yavas")
        stale = mock.Mock()
        stale.get.side_effect = timeout
        self.assertEqual(self._run(stale, timeout), (0, 0))

    def test_fresh_connection_failure_is_not_retried(self):
        dropped = requests.exceptions.ConnectionError(http.ProtocolError("kapandi"))
        self.assertEqual(self._run(None, dropped), (1, 0))


class TestEndpointProbe(unittest.TestCase):
    def test_does_not_wait_for_the_slowest_mirror(self):
        """İlk yanıt kazanır; yanıt vermeyen yansı ilk isteği bekletmemeli."""
        fast = binance_mod.KLINE_ENDPOINTS[2]
        release = threading.Event()
        self.addCleanup(release.set)

        def probe(url):
            if url == fast:
                return url, 0.01
            release.wait(5)
            return None

        started = time.monotonic()
        with mock.patch.object(binance_mod, "_probe_one", probe):
            self.assertEqual(binance_mod._probe_fastest_endpoint(), fast)
        self.assertLess(time.monotonic() - started, 2)


if __name__ == "__main__":
    unittest.main()
