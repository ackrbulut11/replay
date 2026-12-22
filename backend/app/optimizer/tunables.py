"""
Bir stratejideki AYARLANABİLİR sayıları bulur ve yeni değerleri uygular.

Yalnızca `parameters` listesini taramak yetmiyor: stratejilerin çoğunda (hazır
şablonların yarısından fazlası dahil) sayılar doğrudan kuralın içinde duruyor —
"EMA 200", "RSI < 30", "2 × ATR". Kullanıcıdan optimizasyondan önce hepsini elle
parametreye çevirmesini istemek özelliği kullanılmaz kılardı.

Aynı sayı kuralların birkaç yerinde geçebilir (girişte ve çıkışta EMA 20). Bunlar
TEK ayar sayılır ve birlikte değişir; ayrı ayrı oynatmak kullanıcının kurduğu
stratejiyi bozardı.
"""

from __future__ import annotations

import copy
import math
from typing import Any, Iterator, Mapping, Optional, Union

from app.indicators.registry import INDICATOR_INFO
from app.rules.evaluator import MAX_EXPR_DEPTH, iter_conditions

Number = Union[int, float]

# Motor seviyesindeki yüzde alanları: (etiket, alt sınır, üst sınır, boşken öneri).
_RISK_FIELDS: dict[str, tuple[str, float, float, tuple[float, float, float]]] = {
    "stop_loss_pct": ("Zarar durdur (%)", 0.1, 90.0, (2.0, 10.0, 2.0)),
    "take_profit_pct": ("Kâr al (%)", 0.1, 1000.0, (4.0, 20.0, 4.0)),
}

# 0–100 arasında salınan göstergeler: eşikleri bu bandın dışına önerilmez.
_PERCENT_SCALE = {"RSI", "Stochastic", "ADX"}


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _num(value: Number) -> str:
    """Anahtar ve etiketlerde kararlı sayı yazımı: 20.0 ve 20 aynı ayardır."""
    return f"{float(value):g}"


def _operand_name(operand: Any) -> str:
    """Sabitin neyle birlikte kullanıldığını okunur biçimde söyler ("RSI", "ATR")."""
    if not isinstance(operand, dict):
        return ""
    kind = operand.get("type")
    if kind == "indicator":
        return str(operand.get("name", ""))
    if kind == "price":
        return str(operand.get("field", ""))
    if kind == "pnl":
        return "K/Z %"
    if kind == "expr":
        return _operand_name(operand.get("right")) or _operand_name(operand.get("left"))
    return ""


def _operand_literals(operand: Any, context: str, depth: int = 0) -> Iterator[tuple[dict, dict, str]]:
    """Operandın içindeki sayıları `(tanım, sözlük, alan)` olarak verir."""
    if not isinstance(operand, dict) or depth > MAX_EXPR_DEPTH:
        return
    kind = operand.get("type")

    if kind == "indicator" and _is_number(operand.get("period")):
        name, period = str(operand.get("name", "")), operand["period"]
        info = INDICATOR_INFO.get(name, {})
        low, high = info.get("min_period", 1), info.get("max_period", 500)
        if low < high:  # mum formasyonlarının periyodu yok (1–1)
            yield {
                "key": f"indicator:{name}:{_num(period)}",
                "label": f"{name} periyodu ({_num(period)})",
                "integer": True, "current": period, "min": low, "max": high,
            }, operand, "period"

    # Sıfır ayarlanacak bir eşik değil yapının parçasıdır: "MACD > 0", "çekiç var mı".
    elif kind == "value" and _is_number(operand.get("value")) and operand["value"] != 0:
        value = operand["value"]
        low, high = (0, 100) if context in _PERCENT_SCALE else (None, None)
        yield {
            "key": f"value:{context}:{_num(value)}",
            "label": f"{context} için sabit ({_num(value)})" if context else f"Sabit ({_num(value)})",
            "integer": False, "current": value, "min": low, "max": high,
        }, operand, "value"

    elif kind == "expr":
        left, right = operand.get("left"), operand.get("right")
        yield from _operand_literals(left, _operand_name(right) or context, depth + 1)
        yield from _operand_literals(right, _operand_name(left) or context, depth + 1)


def _rule_literals(strategy: Mapping[str, Any]) -> Iterator[tuple[dict, dict, str]]:
    groups = [strategy.get("entry_rules"), strategy.get("exit_rules")]
    groups.extend(strategy.get("timeframe_filters") or [])
    for group in groups:
        for condition in iter_conditions(group or {}):
            left, right = condition.get("left"), condition.get("right")
            yield from _operand_literals(left, _operand_name(right))
            if condition.get("operator") in ("rising", "falling"):
                # Sağ taraf eşik değil "kaç mum öncesine göre": tam sayı olmalı.
                if isinstance(right, dict) and _is_number(right.get("value")):
                    name, bars = _operand_name(left), right["value"]
                    yield {
                        "key": f"bars:{name}:{_num(bars)}",
                        "label": f"{name} eğim penceresi ({_num(bars)} mum)",
                        "integer": True, "current": bars, "min": 1, "max": 200,
                    }, right, "value"
                continue
            yield from _operand_literals(right, _operand_name(left))
            yield from _operand_literals(condition.get("right2"), _operand_name(left))


def _suggest(current: Number, integer: bool, low: Optional[Number], high: Optional[Number]) -> dict:
    """Mevcut değerin iki yanında üçer adımlık bir başlangıç aralığı.

    Uçlar mevcut değerden adım adım sayılır; böylece kullanıcının bugünkü ayarı
    her zaman ızgaranın üstündedir ve yeni değerlerle aynı tabloda görünür.
    """
    value = float(current)
    raw = abs(value) / 6 or 1.0
    # Adım tek anlamlı basamağa iner (33 → 30): eksen etiketleri okunur kalsın.
    magnitude = 10.0 ** math.floor(math.log10(raw))
    step = math.floor(raw / magnitude + 1e-9) * magnitude
    if integer:
        step = max(1.0, round(step))
    down = 3 if low is None else min(3, math.floor((value - low) / step + 1e-9))
    up = 3 if high is None else min(3, math.floor((high - value) / step + 1e-9))
    cast = int if integer else (lambda v: round(v, 8))
    return {
        "min": cast(value - max(down, 0) * step),
        "max": cast(value + max(up, 0) * step),
        "step": cast(step),
    }


def list_tunables(strategy: Mapping[str, Any]) -> list[dict]:
    """Stratejinin ayarlanabilir sayıları: tanımlı parametreler, stop/hedef, kural sabitleri."""
    found: dict[str, dict] = {}

    for param in strategy.get("parameters") or []:
        name, default = param.get("name"), param.get("default")
        if not name or not _is_number(default):
            continue
        found[f"param:{name}"] = {
            "key": f"param:{name}",
            "label": param.get("description") or name,
            "integer": param.get("type", "int") == "int",
            "current": default, "min": param.get("min"), "max": param.get("max"), "uses": 1,
        }

    for field, (label, low, high, _) in _RISK_FIELDS.items():
        current = strategy.get(field)
        found[f"field:{field}"] = {
            "key": f"field:{field}", "label": label, "integer": False,
            "current": current if _is_number(current) else None, "min": low, "max": high, "uses": 1,
        }

    for meta, _, _ in _rule_literals(strategy):
        if meta["key"] in found:
            found[meta["key"]]["uses"] += 1
        else:
            found[meta["key"]] = {**meta, "uses": 1}

    for item in found.values():
        if item["current"] is None:
            low, high, step = _RISK_FIELDS[item["key"].split(":", 1)[1]][3]
            item["suggested"] = {"min": low, "max": high, "step": step}
        else:
            item["suggested"] = _suggest(item["current"], item["integer"], item["min"], item["max"])
    return list(found.values())


def apply_values(strategy: Mapping[str, Any], values: Mapping[str, Number]) -> dict:
    """Seçilen değerleri taşıyan YENİ bir strateji sözlüğü döndürür; girdi değişmez."""
    result = copy.deepcopy(dict(strategy))
    remaining = set(values)

    for param in result.get("parameters") or []:
        key = f"param:{param.get('name')}"
        if key in values:
            param["default"] = values[key]
            remaining.discard(key)

    for field in _RISK_FIELDS:
        key = f"field:{field}"
        if key in values:
            result[field] = values[key]
            remaining.discard(key)

    # Anahtarlar MEVCUT değerden türediği için önce hepsi toplanır, sonra yazılır:
    # EMA 20 → 50 yapılırken zaten 50 olan başka bir EMA'ya bulaşmasın.
    for meta, holder, field in list(_rule_literals(result)):
        if meta["key"] in values:
            holder[field] = values[meta["key"]]
            remaining.discard(meta["key"])

    if remaining:
        raise ValueError("Stratejide böyle bir ayar yok: " + ", ".join(sorted(remaining)))
    return result
