"""
Global hata işleyicileri (app/core/errors.py ``install_error_handlers``).

Düz HTTPException, Pydantic 422 ve yakalanmamış istisnalar da standart
``{detail, code, message, source, retryable}`` gövdesiyle dönmeli; ``detail``
eski biçimiyle korunmalı (eski istemciler onu okur).
"""

from __future__ import annotations

import unittest

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from pydantic import BaseModel, Field

from app.core.errors import AppHTTPException, install_error_handlers


class _Body(BaseModel):
    n: int = Field(ge=1)


def _app() -> FastAPI:
    app = FastAPI()
    install_error_handlers(app)

    @app.get("/plain/{status}")
    def plain(status: int):
        raise HTTPException(status_code=status, detail="Düz hata")

    @app.get("/dict")
    def dict_detail():
        raise HTTPException(status_code=422, detail={"message": "Strateji geçersiz", "errors": ["a", "b"]})

    @app.get("/app")
    def app_error():
        raise AppHTTPException(404, "Veri yok", code="data_range_empty", source="data", retryable=False)

    @app.post("/validate")
    def validate(body: _Body):
        return body

    @app.get("/boom")
    def boom():
        raise RuntimeError("gizli iç ayrıntı")

    return app


class TestGlobalErrorHandlers(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(_app(), raise_server_exceptions=False)

    def test_plain_http_exception_gets_standard_fields(self):
        cases = {
            400: ("bad_request", "strategy", False),
            404: ("not_found", "data", False),
            429: ("rate_limited", "server", True),
            502: ("provider_unavailable", "data", True),
            500: ("http_500", "server", True),
        }
        for status, (code, source, retryable) in cases.items():
            body = self.client.get(f"/plain/{status}").json()
            self.assertEqual(body["detail"], "Düz hata")
            self.assertEqual(body["message"], "Düz hata")
            self.assertEqual((body["code"], body["source"], body["retryable"]), (code, source, retryable), status)

    def test_dict_detail_kept_and_message_lists_errors(self):
        r = self.client.get("/dict")
        body = r.json()
        self.assertEqual(r.status_code, 422)
        self.assertEqual(body["detail"], {"message": "Strateji geçersiz", "errors": ["a", "b"]})
        self.assertEqual(body["message"], "Strateji geçersiz: a; b")

    def test_app_error_unchanged(self):
        body = self.client.get("/app").json()
        self.assertEqual(body["code"], "data_range_empty")

    def test_validation_error_keeps_list_detail(self):
        r = self.client.post("/validate", json={"n": 0})
        body = r.json()
        self.assertEqual(r.status_code, 422)
        self.assertIsInstance(body["detail"], list)
        self.assertEqual(body["code"], "validation_error")
        self.assertEqual(body["source"], "strategy")
        self.assertIn("n:", body["message"])

    def test_unhandled_exception_is_json_500_without_internals(self):
        r = self.client.get("/boom")
        self.assertEqual(r.status_code, 500)
        body = r.json()
        self.assertEqual((body["code"], body["source"], body["retryable"]), ("internal_error", "server", True))
        self.assertNotIn("gizli", r.text)

    def test_unknown_route_404_is_standard(self):
        body = self.client.get("/yok-boyle-bir-yol").json()
        self.assertEqual(body["code"], "not_found")


class TestMainAppUsesHandlers(unittest.TestCase):
    def test_missing_token_401_has_code(self):
        from main import app

        body = TestClient(app).get("/api/strategy/list").json()
        self.assertIn("detail", body)
        self.assertEqual(body["code"], "unauthorized")


if __name__ == "__main__":
    unittest.main()
