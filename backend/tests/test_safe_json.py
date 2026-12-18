"""NaN/Infinity içeren yanıtlar 500 değil, ``null`` ile dönmeli (app/core/responses.py)."""

from __future__ import annotations

import json
import unittest

from fastapi import APIRouter, FastAPI
from fastapi.testclient import TestClient
from pydantic import BaseModel

from app.core.responses import SafeJSONResponse, sanitize_non_finite


class _M(BaseModel):
    x: float
    extra: dict


class TestSafeJson(unittest.TestCase):
    def setUp(self):
        app = FastAPI(default_response_class=SafeJSONResponse)
        router = APIRouter()

        @router.get("/dict")
        def d():
            return {"a": float("nan"), "b": [1.5, float("inf"), {"c": float("-inf")}], "ok": 2}

        @router.get("/model", response_model=_M)
        def m():
            return _M(x=float("nan"), extra={"y": float("inf")})

        app.include_router(router, prefix="/api")
        self.client = TestClient(app)

    def test_non_finite_becomes_null_in_router_route(self):
        r = self.client.get("/api/dict")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json(), {"a": None, "b": [1.5, None, {"c": None}], "ok": 2})
        # Geçerli (katı) JSON olmalı: tarayıcının JSON.parse'ı NaN'ı reddeder.
        json.loads(r.text, parse_constant=lambda c: self.fail(f"geçersiz sabit {c}"))

    def test_response_model_route(self):
        r = self.client.get("/api/model")
        self.assertEqual(r.status_code, 200)
        self.assertIsNone(r.json()["x"])
        self.assertIsNone(r.json()["extra"]["y"])

    def test_sanitize_leaves_finite_values(self):
        self.assertEqual(sanitize_non_finite({"a": 1, "b": "x", "c": [0.5, True, None]}),
                         {"a": 1, "b": "x", "c": [0.5, True, None]})

    def test_main_app_uses_safe_response(self):
        from main import app

        self.assertIs(app.router.default_response_class, SafeJSONResponse)
        # Router'larla eklenen uçların bu sınıfı devraldığını yukarıdaki
        # include_router testi gösteriyor.



if __name__ == "__main__":
    unittest.main()
