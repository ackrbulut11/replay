"""
Kural Değerlendirme Yardımcısı (Rule Evaluator).

Bir koşul bloğunu (condition group) AND/OR mantığıyla değerlendirir.
İndikatör ve fiyat değerlerini DataFrame'den çeker,
parametre referanslarını ($fast_ema gibi) çözümler.

Bir operand farklı bir zaman dilimi (`timeframe`) istediğinde ve o dilimin
verisi elde yoksa ANA ZAMAN DİLİMİNE DÜŞÜLMEZ — NaN döndürülür, koşul da
"yetersiz veri" sayılıp sağlanmaz. Eskiden düşülüyordu ve bu, üst dilim
yüklemesi başarısız olduğunda "15dk grafik + 4S EMA200 filtresi"ni sessizce
"15dk grafik + 15dk EMA200 filtresi"ne çeviriyordu: kullanıcı test ettiği
stratejinin bu olmadığını hiç öğrenemiyordu. Yükleme hatasının kendisi
`StrategyEngine.load_multi_tf_data` tarafından ayrıca yükseltilir.
"""

from __future__ import annotations

import math
from typing import Callable, Union

import numpy as np
import pandas as pd

from app.indicators.registry import IndicatorRegistry
from app.rules.conditions import LOOKBACK_OPERATORS, OPERATOR_REGISTRY, get_operator


# Koşul ağacının azami derinliği. Sınırsız bırakmak, elle hazırlanmış (ya da
# ileride AI tarafından üretilmiş) bir JSON'un özyinelemeyle yığını taşırmasına
# izin verirdi; bu sınır anlaşılır bir hataya çevirir.
MAX_GROUP_DEPTH = 10

# Aritmetik ifadenin azami iç içe derinliği. Kural JSON'ı kullanıcıdan geliyor;
# sınırsız özyineleme yığını taşırır.
MAX_EXPR_DEPTH = 8


def _safe_divide(left: float, right: float) -> float:
    """Sıfıra bölmede NaN döner — koşul "yetersiz veri" sayılıp sağlanmaz."""
    return float("nan") if right == 0 else left / right


# Aritmetik operandın desteklediği işlemler.
ARITHMETIC_OPS: dict[str, Callable[[float, float], float]] = {
    "+": lambda a, b: a + b,
    "-": lambda a, b: a - b,
    "*": lambda a, b: a * b,
    "/": _safe_divide,
}


def is_condition_group(item: dict) -> bool:
    """Bir öğe alt grup mu, düz koşul mu?

    Alt grubun ayırt edici işareti kendi `conditions` listesini taşımasıdır.
    Düz koşulda `left`/`operator`/`right` bulunur.
    """
    return isinstance(item, dict) and "conditions" in item


def iter_conditions(group: dict, _depth: int = 0):
    """Bir grubun (alt grupları dahil) TÜM düz koşullarını sırayla verir.

    Kural ağacını gezmesi gereken her yer bunu kullanır — warmup hesabı,
    zaman dilimi toplama, doğrulama. Aksi halde her biri kendi gezicisini
    yazar ve iç içe gruplar birinde desteklenip diğerinde sessizce atlanır
    (RULES.md #8).
    """
    if _depth > MAX_GROUP_DEPTH or not isinstance(group, dict):
        return
    for item in group.get("conditions", []) or []:
        if is_condition_group(item):
            yield from iter_conditions(item, _depth + 1)
        elif isinstance(item, dict):
            yield item


def iter_operands(group: dict):
    """Bir grubun tüm koşullarındaki tüm operandları verir.

    Aritmetik operandların (`type: "expr"`) içine de girer: `close - 2*ATR(14)`
    ifadesindeki ATR de bir indikatördür ve warmup hesabına girmesi gerekir.
    """

    def _walk(operand, depth=0):
        if not isinstance(operand, dict) or depth > MAX_EXPR_DEPTH:
            return
        yield operand
        if operand.get("type") == "expr":
            yield from _walk(operand.get("left"), depth + 1)
            yield from _walk(operand.get("right"), depth + 1)

    for condition in iter_conditions(group):
        for side in ("left", "right", "right2"):
            yield from _walk(condition.get(side))


def resolve_parameter(
    value: Union[int, float, str],
    params: dict[str, Union[int, float]],
) -> Union[int, float]:
    """
    Parametre referanslarını çözümler.

    '$fast_ema' gibi string referansları params dict'inden değere çevirir.
    Sayısal değerler olduğu gibi döndürülür.
    """
    if isinstance(value, str) and value.startswith("$"):
        param_name = value[1:]  # $ karakterini kaldır
        if param_name not in params:
            raise ValueError(f"Tanımsız parametre referansı: {value}")
        return params[param_name]
    return value


def _bar_duration(df: pd.DataFrame, cache: dict | None = None, bar_index: int | None = None):
    """Metadata yoksa süreyi yalnızca değerlendirilmiş geçmişten çıkarır."""
    prefix = df if bar_index is None else df.iloc[:bar_index + 1]
    if "timestamp" not in prefix or len(prefix) < 2:
        return None
    differences = pd.to_datetime(prefix["timestamp"]).diff().dropna()
    differences = differences[differences > pd.Timedelta(0)]
    return differences.min() if not differences.empty else None


def _close_times(timestamps, timeframe, fallback):
    """Aylık mum takvim ayıyla, diğer mumlar kendi süreleriyle kapanır."""
    if timeframe == "1mo":
        return timestamps + pd.DateOffset(months=1)
    durations = {"1m": "1min", "5m": "5min", "15m": "15min", "1h": "1h",
                 "4h": "4h", "1d": "1d", "1w": "7d"}
    duration = pd.Timedelta(durations[timeframe]) if timeframe in durations else fallback
    return timestamps + duration if duration is not None else None


def _get_multi_tf_bar_index(
    df: pd.DataFrame, bar_index: int, target_df: pd.DataFrame,
    cache: dict | None = None, target_timeframe: str | None = None,
) -> int:
    """Yalnızca ana mum kapanışına kadar kapanmış hedef mumu seçer."""
    if bar_index < 0 or bar_index >= len(df) or target_df.empty:
        return -1
    if "timestamp" not in df or "timestamp" not in target_df:
        return -1
    current_ts = pd.Timestamp(df.iloc[bar_index]["timestamp"])
    evaluated_at = _close_times(current_ts, df.attrs.get("timeframe"),
                                _bar_duration(df, cache, bar_index))
    if evaluated_at is None:
        evaluated_at = current_ts
    # Gelecekteki zaman damgaları süre hesabına bile katılmaz.
    valid = target_df[pd.to_datetime(target_df["timestamp"]) <= current_ts]
    closes = _close_times(pd.to_datetime(valid["timestamp"]),
                          target_timeframe or target_df.attrs.get("timeframe"),
                          _bar_duration(valid))
    if closes is None:
        return len(valid) - 2 if len(valid) >= 2 else -1
    indices = (closes <= evaluated_at).to_numpy().nonzero()[0]
    return int(indices[-1]) if len(indices) else -1


_TF_DURATIONS = {"1m": "1min", "5m": "5min", "15m": "15min", "1h": "1h",
                 "4h": "4h", "1d": "1d", "1w": "7d"}


def _is_naive_datetime(series: pd.Series) -> bool:
    return pd.api.types.is_datetime64_dtype(series) and not series.isna().any()


def _close_times_index(ts: pd.DatetimeIndex, timeframe) -> pd.DatetimeIndex | None:
    """`_close_times`'ın sabit süreli (zaman dilimi bilinen) hâli; bilinmiyorsa None."""
    if timeframe == "1mo":
        return ts + pd.DateOffset(months=1)
    if timeframe in _TF_DURATIONS:
        return ts + pd.Timedelta(_TF_DURATIONS[timeframe])
    return None


def _prefix_min_positive_diff(values: np.ndarray) -> np.ndarray:
    """i. eleman: `values[0..i]` içindeki en küçük POZİTİF ardışık fark (ns).

    Yoksa (i < 1 ya da hiç pozitif fark yoksa) -1. `_bar_duration`'ın bütün
    önekler için tek seferde hesaplanmış hâlidir.
    """
    n = len(values)
    out = np.full(n, -1, dtype=np.int64)
    if n < 2:
        return out
    diffs = np.diff(values).astype(np.int64)
    big = np.iinfo(np.int64).max
    diffs = np.where(diffs > 0, diffs, big)
    running = np.minimum.accumulate(diffs)
    out[1:] = np.where(running == big, -1, running)
    return out


def _multi_tf_index_map_fast(
    df: pd.DataFrame, target_df: pd.DataFrame, target_timeframe: str | None
) -> np.ndarray | None:
    """`_get_multi_tf_bar_index`'i ana çerçevenin TÜM barları için tek seferde hesaplar.

    Bar başına çağrıldığında hedef çerçeve her barda baştan süzülüyor ve
    ana çerçevenin bütün öneki yeniden taranıyordu (O(n²)); 5.000 barlık
    bir 1h + 1d testi 19 sn sürüyordu. Burada `searchsorted` ile O(n log m).

    Sonuç bar başına sürümle BİREBİR aynıdır; yalnızca zaman damgaları
    eksiksiz, saat dilimsiz datetime sütunları ve hedef sıralıyken
    uygulanabilir — değilse None döner ve çağıran yavaş yola düşer.
    """
    main_ts_s = df["timestamp"]
    target_ts_s = target_df["timestamp"]
    if not (_is_naive_datetime(main_ts_s) and _is_naive_datetime(target_ts_s)):
        return None
    if not target_ts_s.is_monotonic_increasing:
        return None

    main_ts = pd.DatetimeIndex(main_ts_s)
    target_ts = pd.DatetimeIndex(target_ts_s)
    main_i8 = main_ts.asi8
    target_i8 = target_ts.asi8

    # Ana mumun değerlendirildiği an (kapanışı).
    evaluated = _close_times_index(main_ts, df.attrs.get("timeframe"))
    if evaluated is not None:
        evaluated_i8 = evaluated.asi8
    else:
        durations = _prefix_min_positive_diff(main_i8)
        evaluated_i8 = np.where(durations >= 0, main_i8 + durations, main_i8)

    # Ana barın zaman damgasına kadar AÇILMIŞ hedef mumlar (bkz. `valid`).
    n_valid = np.searchsorted(target_i8, main_i8, side="right")

    tf = target_timeframe or target_df.attrs.get("timeframe")
    closes = _close_times_index(target_ts, tf)
    if closes is not None:
        counts = np.searchsorted(closes.asi8, evaluated_i8, side="right")
        counts = np.minimum(counts, n_valid)
        return (counts - 1).astype(np.int64)

    # Süre bilinmiyor: geçerli önekten çıkarılır (bkz. `_bar_duration(valid)`).
    target_durations = _prefix_min_positive_diff(target_i8)
    dur = np.where(n_valid >= 1, target_durations[np.maximum(n_valid - 1, 0)], -1)
    counts = np.searchsorted(target_i8, evaluated_i8 - np.maximum(dur, 0), side="right")
    counts = np.minimum(counts, n_valid)
    result = counts - 1
    no_duration = dur < 0
    fallback = np.where(n_valid >= 2, n_valid - 2, -1)
    return np.where(no_duration, fallback, result).astype(np.int64)


def multi_tf_index_map(
    df: pd.DataFrame, target_df: pd.DataFrame, target_timeframe: str | None = None
) -> np.ndarray:
    """Her ana bar için `_get_multi_tf_bar_index` sonucunu veren dizi."""
    n = len(df)
    if n == 0:
        return np.empty(0, dtype=np.int64)
    if target_df.empty or "timestamp" not in df or "timestamp" not in target_df:
        return np.full(n, -1, dtype=np.int64)
    try:
        fast = _multi_tf_index_map_fast(df, target_df, target_timeframe)
    except Exception:
        fast = None
    if fast is not None:
        return fast
    return np.array(
        [_get_multi_tf_bar_index(df, i, target_df, None, target_timeframe) for i in range(n)],
        dtype=np.int64,
    )


# ─── Dizi modu ────────────────────────────────────────────────────────────
#
# Bar-bar döngüde (strateji testi, desen taraması) her operand her barda
# yeniden çözülüyordu: pandas `iloc` erişimi, çoklu zaman diliminde hedef
# çerçevenin yeniden süzülmesi... Oysa `pnl` dışındaki her operandın değeri
# YALNIZCA bar indeksine bağlıdır — pozisyon durumuna değil. Dizi modunda
# operand ilk kullanıldığında bütün barlar için bir kez diziye çevrilir
# ("derlenir"), sonraki her bar O(1) okunur.
#
# İleriye bakma (lookahead) yoktur: i. elemanın değeri, eski yolun bar i'de
# döndüreceği değerin aynısıdır (offset, ısınma, kapanmış üst-dilim mumu
# kuralları dahil) — dizinin tamamının önceden hesaplanması yalnızca bir
# önbellektir, i. bar i'den sonraki hiçbir veriyi okumaz; indikatörler
# zaten nedensel (causal) serilerdir.
#
# Derlenemeyen her durumda (pnl, hata veren operand, beklenmeyen veri tipi)
# eski yol AYNEN çalışır: hata mesajları ve kenar durumlar değişmez.
#
# Mod, önbellek sözlüğüne `enable_array_mode` ile açılır. Önbellek tek bir
# değerlendirme çağrısına ait olmalıdır (parametreler sabit, strateji
# sözlüğü canlı) — anahtarlar operand sözlüğünün `id`'sine dayanır.
ARRAY_MODE_KEY = "__dizi_modu__"
_NOT_COMPILABLE = object()

# Testler eski (bar bar) yolu referans olarak çalıştırabilsin diye kapatılabilir
# (bkz. tests/test_array_mode.py). Üretimde hep açıktır.
ARRAY_MODE_ENABLED = True


def enable_array_mode(cache: dict) -> dict:
    """Bir değerlendirme önbelleğinde dizi modunu açar ve sözlüğü döndürür."""
    if ARRAY_MODE_ENABLED:
        cache[ARRAY_MODE_KEY] = True
    return cache


def _contains_pnl(operand, depth: int = 0) -> bool:
    if not isinstance(operand, dict) or depth > MAX_EXPR_DEPTH + 1:
        return False
    op_type = operand.get("type", "value")
    if op_type in ("pnl", "pnl_percent"):
        return True
    if op_type == "expr":
        return _contains_pnl(operand.get("left"), depth + 1) or _contains_pnl(
            operand.get("right"), depth + 1
        )
    return False


class _CompiledOperand:
    """Bir operandın bütün barlar için önceden çözülmüş değerleri.

    İki biçim vardır:
    - Ana eksen: `values[i]` bar i'deki değerdir (operandın kendi offset'i dahil).
    - Üst zaman dilimi yaprağı: `mapping[i]` bar i'de kapanmış en son hedef
      mumun indeksi; değer `target[mapping[i] - offset]`. Ayrı tutulur çünkü
      `rising`/`falling`'in ek geriye bakışı HEDEF eksende uygulanır.
    """

    # Değerler numpy dizisi olarak tutulur (`*_arr`); bar bazında Python
    # okuması gerektiğinde liste hâli BİR KEZ, ilk erişimde kurulur. Eskiden
    # her derlemede dizi → liste → dizi dönüşümü yapılıyordu (koşul derleme
    # süresinin büyük kısmı).
    __slots__ = ("values_arr", "mapping_arr", "target_arr", "_values", "_mapping", "_target",
                 "offset", "warmup", "n")

    def __init__(self, values=None, mapping=None, target=None, offset=0, warmup=0, n=0):
        self.values_arr = _readonly(values, float)
        self.mapping_arr = _readonly(mapping, np.int64)
        self.target_arr = _readonly(target, float)
        self._values = None
        self._mapping = None
        self._target = None
        self.offset = offset
        self.warmup = warmup
        self.n = n

    @property
    def values(self):
        if self._values is None and self.values_arr is not None:
            self._values = self.values_arr.tolist()
        return self._values

    @property
    def mapping(self):
        if self._mapping is None and self.mapping_arr is not None:
            self._mapping = self.mapping_arr.tolist()
        return self._mapping

    @property
    def target(self):
        if self._target is None and self.target_arr is not None:
            self._target = self.target_arr.tolist()
        return self._target

    def at(self, i: int, extra: int = 0) -> float:
        if self.mapping is None:
            j = i - extra
            if j < 0 or i >= self.n:
                return math.nan
            return self.values[j]
        if i < 0 or i >= self.n:
            return math.nan
        idx = self.mapping[i] - self.offset - extra
        if idx < 0 or idx < self.warmup or idx >= len(self.target):
            return math.nan
        return self.target[idx]

    def full(self) -> np.ndarray:
        """Ek geriye bakışsız, bütün barlar için değer dizisi (salt okunur)."""
        if self.mapping_arr is None:
            return self.values_arr
        mapping = self.mapping_arr - self.offset
        target = self.target_arr
        ok = (mapping >= 0) & (mapping >= self.warmup) & (mapping < len(target))
        out = np.full(len(mapping), np.nan)
        if len(target):
            out[ok] = target[mapping[ok]]
        return out


def _readonly(values, dtype):
    """Diziyi (gerekirse dönüştürüp) salt okunur yapar; None geçer.

    Derlenmiş diziler önbellekte paylaşılır; yanlışlıkla yerinde yazılırsa
    başka bir koşulun sonucu sessizce bozulurdu — bunun yerine hata alınır.
    """
    if values is None:
        return None
    arr = np.asarray(values, dtype=dtype)
    if arr.flags.writeable:
        arr = arr.view()
        arr.flags.writeable = False
    return arr


def _to_float_array(values) -> np.ndarray:
    if isinstance(values, pd.Series):
        return values.to_numpy(dtype=float, na_value=np.nan)
    return np.asarray(values, dtype=float)


def _shift(arr: np.ndarray, offset: int) -> np.ndarray:
    """out[i] = arr[i - offset]; baştaki boşluk NaN."""
    if offset == 0:
        return arr
    out = np.full(len(arr), np.nan)
    if offset < len(arr):
        out[offset:] = arr[: len(arr) - offset]
    return out


def _indicator_array(name, df, period, field, cache) -> np.ndarray:
    """`IndicatorRegistry.get_value`'nun bütün barlar için hâli (ısınma maskeli)."""
    cache_key = (id(df), name, period)
    result = cache.get(cache_key)
    if result is None:
        result = IndicatorRegistry.calculate(name, df, period)
        cache[cache_key] = result
    if isinstance(result, dict):
        if field is None:
            info = IndicatorRegistry.get_info(name)
            field = info["fields"][0] if info["fields"] else name
        series = result.get(field)
        if series is None:
            raise ValueError(
                f"İndikatör {name} için geçersiz alan: {field}. "
                f"Mevcut alanlar: {list(result.keys())}"
            )
    else:
        series = result
    values = _to_float_array(series).copy()
    if len(values) != len(df):
        raise ValueError("İndikatör serisi çerçeveyle aynı uzunlukta değil")
    warmup = IndicatorRegistry.warmup_bars(name, period)
    values[: max(warmup, 0)] = np.nan
    return values


def _compile_operand(operand, df, params, multi_tf_data, cache, depth=0):
    """Operandı derler; derlenemiyorsa (value/pnl) None döndürür, hatada yükseltir."""
    op_type = operand.get("type", "value")
    n = len(df)

    if op_type in ("pnl", "pnl_percent", "value") and depth == 0:
        return None

    if op_type == "value":
        raw = operand.get("value")
        if raw is None:
            raise ValueError("Value operandında 'value' alanı zorunludur")
        return _CompiledOperand(values=np.full(n, float(resolve_parameter(raw, params))), n=n)

    if op_type == "expr":
        if _contains_pnl(operand):
            return None
        offset = int(resolve_parameter(operand.get("offset", 0) or 0, params))
        if offset < 0 or depth > MAX_EXPR_DEPTH:
            raise ValueError("eski yola bırak")
        func = ARITHMETIC_OPS.get(operand.get("op"))
        left_def = operand.get("left")
        right_def = operand.get("right")
        if func is None or not isinstance(left_def, dict) or not isinstance(right_def, dict):
            raise ValueError("eski yola bırak")
        left = _compile_operand(left_def, df, params, multi_tf_data, cache, depth + 1).full()
        right = _compile_operand(right_def, df, params, multi_tf_data, cache, depth + 1).full()
        with np.errstate(all="ignore"):
            op = operand.get("op")
            if op == "+":
                combined = left + right
            elif op == "-":
                combined = left - right
            elif op == "*":
                combined = left * right
            else:
                combined = np.where(right == 0, np.nan, left / np.where(right == 0, 1.0, right))
        combined = np.where(np.isnan(left) | np.isnan(right), np.nan, combined)
        return _CompiledOperand(values=_shift(combined, offset), n=n)

    if op_type not in ("price", "indicator"):
        raise ValueError("eski yola bırak")

    offset = int(resolve_parameter(operand.get("offset", 0) or 0, params))
    if offset < 0:
        raise ValueError("eski yola bırak")
    timeframe = operand.get("timeframe")

    if op_type == "price":
        field = operand.get("field", "close")
        if timeframe:
            target_df = (multi_tf_data or {}).get(timeframe)
            if target_df is None:
                return _CompiledOperand(values=np.full(n, math.nan), n=n)
            target = _to_float_array(target_df[field])
            mapping = _cached_index_map(df, target_df, timeframe, cache)
            return _CompiledOperand(mapping=mapping, target=target, offset=offset, n=n)
        values = _to_float_array(df[field])
        return _CompiledOperand(values=_shift(values, offset), n=n)

    name = operand.get("name")
    if name is None:
        raise ValueError("Indicator operandında 'name' alanı zorunludur")
    raw_period = operand.get("period", IndicatorRegistry.get_info(name)["default_period"])
    period = int(resolve_parameter(raw_period, params))
    field = operand.get("field")
    if timeframe:
        target_df = (multi_tf_data or {}).get(timeframe)
        if target_df is None:
            return _CompiledOperand(values=np.full(n, math.nan), n=n)
        # Isınma maskesi dizinin içinde; `warmup=0` yeterli.
        target = _indicator_array(name, target_df, period, field, cache)
        mapping = _cached_index_map(df, target_df, timeframe, cache)
        return _CompiledOperand(mapping=mapping, target=target, offset=offset, n=n)
    values = _indicator_array(name, df, period, field, cache)
    return _CompiledOperand(values=_shift(values, offset), n=n)


def _cached_index_map(df, target_df, timeframe, cache) -> np.ndarray:
    key = (ARRAY_MODE_KEY, "tf_map", id(df), id(target_df), timeframe)
    mapping = cache.get(key)
    if mapping is None:
        mapping = _readonly(multi_tf_index_map(df, target_df, timeframe), np.int64)
        cache[key] = mapping
    return mapping


def compiled_operand(operand, df, params, multi_tf_data, cache) -> _CompiledOperand | None:
    """Dizi modundaysa operandın derlenmiş hâlini (önbellekli) döndürür, değilse None."""
    if cache is None or not cache.get(ARRAY_MODE_KEY) or not isinstance(operand, dict):
        return None
    key = (ARRAY_MODE_KEY, id(operand), id(df))
    compiled = cache.get(key)
    if compiled is None:
        try:
            compiled = _compile_operand(operand, df, params, multi_tf_data, cache)
        except Exception:
            compiled = None
        if compiled is None:
            compiled = _NOT_COMPILABLE
        cache[key] = compiled
    return None if compiled is _NOT_COMPILABLE else compiled


def resolve_operand(
    operand: dict,
    df: pd.DataFrame,
    bar_index: int,
    params: dict[str, Union[int, float]],
    multi_tf_data: dict[str, pd.DataFrame] | None = None,
    current_pnl: float = 0.0,
    cache: dict | None = None,
    _depth: int = 0,
) -> float:
    """
    Bir operandın değerini çözümler.
    """
    if _depth == 0 and cache is not None and cache.get(ARRAY_MODE_KEY):
        compiled = compiled_operand(operand, df, params, multi_tf_data, cache)
        if compiled is not None:
            return compiled.at(bar_index)

    op_type = operand.get("type", "value")

    if op_type == "expr":
        offset = int(resolve_parameter(operand.get("offset", 0) or 0, params))
        if offset < 0:
            raise ValueError("Negatif offset yasaktır (lookahead bias)")
        bar_index -= offset
        if bar_index < 0:
            return float("nan")
        # Aritmetik operand: iki operandı bir işlemle birleştirir. Bunsuz
        # "close < giriş − 2×ATR" gibi en yaygın stop kuralı DSL'de hiç
        # yazılamıyordu; kullanıcı sabit yüzdeye mahkûmdu.
        if _depth > MAX_EXPR_DEPTH:
            raise ValueError(f"Aritmetik ifade en fazla {MAX_EXPR_DEPTH} seviye olabilir")

        op = operand.get("op")
        func = ARITHMETIC_OPS.get(op)
        if func is None:
            raise ValueError(
                f"Bilinmeyen aritmetik işlem: {op}. Desteklenen: {list(ARITHMETIC_OPS)}"
            )

        left_def = operand.get("left")
        right_def = operand.get("right")
        if not isinstance(left_def, dict) or not isinstance(right_def, dict):
            raise ValueError("Aritmetik operand 'left' ve 'right' alanlarını zorunlu kılar")

        left = resolve_operand(
            left_def, df, bar_index, params, multi_tf_data, current_pnl, cache, _depth + 1
        )
        right = resolve_operand(
            right_def, df, bar_index, params, multi_tf_data, current_pnl, cache, _depth + 1
        )
        if math.isnan(left) or math.isnan(right):
            return float("nan")
        return func(left, right)

    if op_type in ("pnl", "pnl_percent"):
        return float(current_pnl)

    if op_type == "value":
        raw = operand.get("value")
        if raw is None:
            raise ValueError("Value operandında 'value' alanı zorunludur")
        return float(resolve_parameter(raw, params))

    # Geriye kaydırma: "5 bar önceki değer". Yalnızca GEÇMİŞE bakar —
    # negatif offset RULES.md #20 gereği yasaktır (lookahead).
    offset = int(resolve_parameter(operand.get("offset", 0) or 0, params))
    if offset < 0:
        raise ValueError(
            f"Negatif offset yasaktır (lookahead bias, RULES.md #20): {offset}"
        )

    if op_type == "price":
        field = operand.get("field", "close")
        timeframe = operand.get("timeframe")

        if timeframe:
            # Farklı bir zaman dilimi istendiyse ana dilime DÜŞÜLMEZ: veri yoksa
            # değer bilinmiyordur (bkz. modül başlığı).
            target_df = (multi_tf_data or {}).get(timeframe)
            if target_df is None:
                return float("nan")
            idx = _get_multi_tf_bar_index(df, bar_index, target_df, cache, timeframe) - offset
            if idx < 0:
                return float("nan")
            return float(target_df[field].iloc[idx])

        idx = bar_index - offset
        if idx < 0 or idx >= len(df):
            return float("nan")
        return float(df[field].iloc[idx])

    if op_type == "indicator":
        name = operand.get("name")
        if name is None:
            raise ValueError("Indicator operandında 'name' alanı zorunludur")

        raw_period = operand.get("period", IndicatorRegistry.get_info(name)["default_period"])
        period = int(resolve_parameter(raw_period, params))
        field = operand.get("field")
        timeframe = operand.get("timeframe")

        if timeframe:
            # Ana dilime düşülmez (bkz. modül başlığı).
            target_df = (multi_tf_data or {}).get(timeframe)
            if target_df is None:
                return float("nan")
            idx = _get_multi_tf_bar_index(df, bar_index, target_df, cache, timeframe) - offset
            if idx < 0:
                return float("nan")
            return IndicatorRegistry.get_value(name, target_df, period, idx, field, cache=cache)

        return IndicatorRegistry.get_value(
            name, df, period, bar_index - offset, field, cache=cache
        )

    raise ValueError(f"Bilinmeyen operand tipi: {op_type}")


# ─── Dizi modu: koşul ve grup derleme ─────────────────────────────────────
#
# Operandlardan bir adım ileri: pnl içermeyen bir koşulun sonucu da yalnızca
# bar indeksine bağlıdır. Koşul ilk kullanıldığında bütün barlar için bir
# boolean diziye çevrilir; grup sonucu da alt öğelerin dizilerinin AND/OR'u
# olur. Bar döngüsünde kalan iş, pozisyon durum makinesi ve bir liste
# okumasıdır. 21 koşullu bir kuralda (ör. turtle_20_10) bar başına 21 Python
# çağrısı yerine tek bir indeks okuması.
#
# Her operatörün eleman bazındaki karşılığı `conditions.py`'deki tanımın
# BİREBİR aynısıdır; NaN kuralları `evaluate_condition` ile aynıdır (sol ya
# da sağ NaN → False, kesişimde önceki bar NaN → False, rising/falling'de
# geriye bakılan değer NaN → False, between'de ikinci sınır yok/NaN → False).
# Bunların dışında kalan her durumda (pnl, derlenemeyen operand, bilinmeyen
# operatör, aşırı geriye bakış değeri) koşul derlenmez ve bar bar eski yoldan
# değerlendirilir.

_MAX_VECTOR_LOOKBACK = 1_000_000_000


class _CompiledCondition:
    """Bir koşulun bütün barlar için sonucu ve doğru olduğundaki açıklaması."""

    __slots__ = ("arr", "_results", "desc")

    def __init__(self, results, desc: str):
        self.arr = _readonly(results, bool)
        self._results = None
        self.desc = desc

    @property
    def results(self) -> list[bool]:
        # Bar bazında okuma için liste hâli, ilk erişimde bir kez.
        if self._results is None:
            self._results = self.arr.tolist()
        return self._results


class _CompiledGroup:
    """Bir grubun bütün barlar için sonucu; açıklama yalnızca gerektiğinde kurulur."""

    __slots__ = ("arr", "_results", "items")

    def __init__(self, results, items: list):
        self.arr = _readonly(results, bool)
        self._results = None
        # (öğe türü, derlenmiş öğe, alt grup mantığı) — açıklama üretimi için.
        self.items = items

    @property
    def results(self) -> list[bool]:
        if self._results is None:
            self._results = self.arr.tolist()
        return self._results

    def met(self, bar_index: int) -> list[str]:
        """`evaluate_group`'un döndürdüğü karşılanan koşul listesi (grup DOĞRUYKEN)."""
        met: list[str] = []
        for kind, compiled, logic in self.items:
            if not compiled.results[bar_index]:
                continue
            if kind == "group":
                nested = compiled.met(bar_index)
                if nested:
                    met.append(f"({f' {logic} '.join(nested)})")
            else:
                met.append(compiled.desc)
        return met


def _condition_operand_array(operand, df, params, multi_tf_data, cache):
    """Koşul operandını tam diziye çevirir (value dahil); derlenemezse None."""
    if not isinstance(operand, dict) or _contains_pnl(operand):
        return None, None
    if operand.get("type", "value") == "value":
        compiled = _compile_operand(operand, df, params, multi_tf_data, cache, depth=1)
    else:
        compiled = compiled_operand(operand, df, params, multi_tf_data, cache)
    if compiled is None:
        return None, None
    return compiled, compiled.full()


def _compile_condition(condition, df, params, multi_tf_data, cache):
    if not isinstance(condition, dict):
        return None
    operator_name = condition.get("operator", ">")
    if operator_name not in OPERATOR_REGISTRY:
        return None
    left_def = condition.get("left", {})
    right_def = condition.get("right", {})
    left_c, left = _condition_operand_array(left_def, df, params, multi_tf_data, cache)
    right_c, right = _condition_operand_array(right_def, df, params, multi_tf_data, cache)
    if left is None or right is None:
        return None

    n = len(df)
    valid = ~(np.isnan(left) | np.isnan(right))

    with np.errstate(all="ignore"):
        if operator_name == ">":
            result = left > right
        elif operator_name == "<":
            result = left < right
        elif operator_name == ">=":
            result = left >= right
        elif operator_name == "<=":
            result = left <= right
        elif operator_name == "==":
            result = np.abs(left - right) < 1e-10
        elif operator_name == "!=":
            result = np.abs(left - right) >= 1e-10
        elif operator_name in ("cross_above", "cross_below"):
            prev_left = np.full(n, np.nan)
            prev_right = np.full(n, np.nan)
            if n > 1:
                prev_left[1:] = left[:-1]
                prev_right[1:] = right[:-1]
            has_prev = ~(np.isnan(prev_left) | np.isnan(prev_right))
            if operator_name == "cross_above":
                result = has_prev & (prev_left <= prev_right) & (left > right)
            else:
                result = has_prev & (prev_left >= prev_right) & (left < right)
        elif operator_name in LOOKBACK_OPERATORS:
            # Sağ operand eşik değil, geriye kaç bar bakılacağıdır:
            # `max(int(sağ), 1)`. Yalnızca geçerli barlardaki değerler önemli.
            rv = right[valid]
            if rv.size and (not np.all(np.isfinite(rv)) or np.any(np.abs(rv) >= _MAX_VECTOR_LOOKBACK)):
                return None
            lookback = np.ones(n, dtype=np.int64)
            lookback[valid] = np.maximum(np.trunc(right[valid]).astype(np.int64), 1)
            prev = _lookback_values(left_c, lookback)
            has_prev = ~np.isnan(prev)
            if operator_name == "rising":
                result = has_prev & (left > prev)
            else:
                result = has_prev & (left < prev)
        else:  # between
            right2_def = condition.get("right2")
            if not right2_def:
                result = np.zeros(n, dtype=bool)
            else:
                _, right2 = _condition_operand_array(right2_def, df, params, multi_tf_data, cache)
                if right2 is None:
                    return None
                lower = np.minimum(right, right2)
                upper = np.maximum(right, right2)
                result = ~np.isnan(right2) & (lower <= left) & (left <= upper)

    result = valid & result

    left_desc = _operand_description(left_def)
    right_desc = _operand_description(right_def)
    if operator_name == "between":
        desc = f"{left_desc} between {right_desc} - {_operand_description(condition.get('right2', {}))}"
    else:
        desc = f"{left_desc} {operator_name} {right_desc}"
    return _CompiledCondition(result, desc)


def _lookback_values(compiled: _CompiledOperand, lookback: np.ndarray) -> np.ndarray:
    """Her bar i için `compiled.at(i, lookback[i])` — vektörel."""
    n = compiled.n
    idx = np.arange(n, dtype=np.int64)
    out = np.full(n, np.nan)
    if compiled.mapping_arr is None:
        values = compiled.values_arr
        j = idx - lookback
        ok = j >= 0
        out[ok] = values[j[ok]]
        return out
    mapping = compiled.mapping_arr
    target = compiled.target_arr
    j = mapping - compiled.offset - lookback
    ok = (j >= 0) & (j >= compiled.warmup) & (j < len(target))
    out[ok] = target[j[ok]]
    return out


def _compile_group(group, df, params, multi_tf_data, cache, depth=0):
    if depth > MAX_GROUP_DEPTH or not isinstance(group, dict):
        return None
    conditions = group.get("conditions", [])
    n = len(df)
    if not conditions:
        return _CompiledGroup(np.zeros(n, dtype=bool), [])
    logic = group.get("logic", "AND")
    arrays = []
    items = []
    for item in conditions:
        if is_condition_group(item):
            compiled = _compile_group(item, df, params, multi_tf_data, cache, depth + 1)
            if compiled is None:
                return None
            items.append(("group", compiled, item.get("logic", "AND")))
        else:
            compiled = compiled_condition(item, df, params, multi_tf_data, cache)
            if compiled is None:
                return None
            items.append(("condition", compiled, None))
        arrays.append(compiled.arr)
    stacked = np.vstack(arrays)
    final = stacked.all(axis=0) if logic == "AND" else stacked.any(axis=0)
    return _CompiledGroup(final, items)


def compiled_condition(condition, df, params, multi_tf_data, cache) -> _CompiledCondition | None:
    """Dizi modundaysa koşulun derlenmiş hâli (önbellekli), değilse None."""
    if cache is None or not cache.get(ARRAY_MODE_KEY) or not isinstance(condition, dict):
        return None
    key = (ARRAY_MODE_KEY, "cond", id(condition), id(df))
    compiled = cache.get(key)
    if compiled is None:
        try:
            compiled = _compile_condition(condition, df, params, multi_tf_data, cache)
        except Exception:
            compiled = None
        cache[key] = compiled if compiled is not None else _NOT_COMPILABLE
    return None if compiled is _NOT_COMPILABLE else compiled


def compiled_group(group, df, params, multi_tf_data, cache) -> _CompiledGroup | None:
    """Dizi modundaysa grubun derlenmiş hâli (önbellekli), değilse None."""
    if cache is None or not cache.get(ARRAY_MODE_KEY) or not isinstance(group, dict):
        return None
    key = (ARRAY_MODE_KEY, "group", id(group), id(df))
    compiled = cache.get(key)
    if compiled is None:
        try:
            compiled = _compile_group(group, df, params, multi_tf_data, cache)
        except Exception:
            compiled = None
        cache[key] = compiled if compiled is not None else _NOT_COMPILABLE
    return None if compiled is _NOT_COMPILABLE else compiled


class RuleEvaluator:
    """
    Kural değerlendirici.

    Bir koşul grubunu (ConditionGroup) AND/OR mantığıyla değerlendirir.
    """

    @staticmethod
    def evaluate_condition(
        condition: dict,
        df: pd.DataFrame,
        bar_index: int,
        params: dict[str, Union[int, float]],
        multi_tf_data: dict[str, pd.DataFrame] | None = None,
        current_pnl: float = 0.0,
        cache: dict | None = None,
    ) -> tuple[bool, str]:
        """
        Tek bir koşulu değerlendirir.

        Returns:
            (sonuç, açıklama) tuple'ı.
        """
        left_def = condition.get("left", {})
        right_def = condition.get("right", {})
        operator_name = condition.get("operator", ">")

        # Mevcut bar değerlerini çözümle
        left_val = resolve_operand(left_def, df, bar_index, params, multi_tf_data, current_pnl, cache)
        right_val = resolve_operand(right_def, df, bar_index, params, multi_tf_data, current_pnl, cache)

        # NaN kontrolü — veri yetersizse koşul sağlanmaz
        if math.isnan(left_val) or math.isnan(right_val):
            return False, "Yetersiz veri (NaN)"

        # Operatör fonksiyonunu al
        operator_func = get_operator(operator_name)

        # Cross operatörleri için önceki bar değerleri gerekli
        kwargs: dict = {}

        if operator_name in LOOKBACK_OPERATORS:
            # `rising`/`falling`: sağ operand eşik değil, GERİYE KAÇ BAR
            # bakılacağıdır. Sol operand o kadar bar geriden bir kez daha
            # çözülür ve karşılaştırma iki değer arasında yapılır.
            lookback = max(int(right_val), 1)
            compiled_left = compiled_operand(left_def, df, params, multi_tf_data, cache)
            if compiled_left is not None:
                # Dizi modunda geçici bir operand sözlüğü kurulmaz: ek geriye
                # bakış derlenmiş operanda doğrudan uygulanır (üst zaman
                # diliminde HEDEF eksende, bkz. `_CompiledOperand.at`).
                prev = compiled_left.at(bar_index, lookback)
            else:
                prev = resolve_operand(
                    {**left_def, "offset": int(resolve_parameter(left_def.get("offset", 0) or 0, params)) + lookback},
                    df, bar_index, params, multi_tf_data, current_pnl, cache,
                )
            if math.isnan(prev):
                return False, "Yetersiz veri (NaN)"
            kwargs["prev_left"] = prev

        if operator_name in ("cross_above", "cross_below"):
            if bar_index > 0:
                prev_left = resolve_operand(left_def, df, bar_index - 1, params, multi_tf_data, current_pnl, cache)
                prev_right = resolve_operand(right_def, df, bar_index - 1, params, multi_tf_data, current_pnl, cache)
                if not math.isnan(prev_left) and not math.isnan(prev_right):
                    kwargs["prev_left"] = prev_left
                    kwargs["prev_right"] = prev_right

        # Between operatörü için ikinci sağ değer
        if operator_name == "between":
            right2_def = condition.get("right2")
            if right2_def:
                right2_val = resolve_operand(right2_def, df, bar_index, params, multi_tf_data, current_pnl, cache)
                if not math.isnan(right2_val):
                    kwargs["right2"] = right2_val

        result = operator_func(left_val, right_val, **kwargs)

        # Açıklama oluştur. Dizi modunda koşul başına bir kez kurulur: bar
        # döngüsünde her barda aynı metni yeniden üretmek boşa işti.
        if cache is not None and cache.get(ARRAY_MODE_KEY):
            desc_key = (ARRAY_MODE_KEY, "desc", id(condition))
            descs = cache.get(desc_key)
            if descs is None:
                descs = (
                    _operand_description(left_def),
                    _operand_description(right_def),
                    _operand_description(condition.get("right2", {})),
                )
                cache[desc_key] = descs
            left_desc, right_desc, right2_desc = descs
        else:
            left_desc = _operand_description(left_def)
            right_desc = _operand_description(right_def)
            right2_desc = None
        desc = f"{left_desc} {operator_name} {right_desc}"
        if operator_name == "between" and "right2" in kwargs:
            if right2_desc is None:
                right2_desc = _operand_description(condition.get("right2", {}))
            desc = f"{left_desc} between {right_desc} - {right2_desc}"

        return result, desc

    @staticmethod
    def evaluate_group(
        group: dict,
        df: pd.DataFrame,
        bar_index: int,
        params: dict[str, Union[int, float]],
        multi_tf_data: dict[str, pd.DataFrame] | None = None,
        current_pnl: float = 0.0,
        cache: dict | None = None,
        _depth: int = 0,
    ) -> tuple[bool, list[str]]:
        """
        Bir koşul grubunu AND/OR mantığıyla değerlendirir.

        `conditions` listesindeki her öğe ya bir KOŞUL ya da bir ALT GRUPtur.
        Alt grup, kendi `logic` alanını taşıyan bir sözlüktür — bu sayede
        `(A VE B) VEYA (C VE D)` yazılabilir. Eskiden liste yalnızca düz
        koşullardan oluşuyordu ve bu ifade DSL'de hiç yazılamıyordu; kullanıcı
        ya iki ayrı strateji kurmak ya da kuralı bozmak zorunda kalıyordu.

        Returns:
            (sonuç, karşılanan_koşullar) tuple'ı.
        """
        if _depth > MAX_GROUP_DEPTH:
            raise ValueError(
                f"Koşul grubu en fazla {MAX_GROUP_DEPTH} seviye iç içe olabilir "
                "(döngüsel/aşırı derin kural ağacı)"
            )

        # Dizi modu: grup bütün barlar için önceden derlenebildiyse sonuç
        # yalnızca okunur. Karşılanan koşul listesi grup DOĞRUYKEN kurulur —
        # motor ve desen taraması listeyi yalnızca o durumda kullanıyor.
        if _depth == 0 and cache is not None and cache.get(ARRAY_MODE_KEY):
            compiled = compiled_group(group, df, params, multi_tf_data, cache)
            if compiled is not None:
                if not (0 <= bar_index < len(compiled.arr)):
                    return False, []
                if compiled.results[bar_index]:
                    return True, compiled.met(bar_index)
                return False, []

        logic = group.get("logic", "AND")
        conditions = group.get("conditions", [])

        if not conditions:
            return False, []

        met_conditions: list[str] = []
        results: list[bool] = []

        for item in conditions:
            if is_condition_group(item):
                result, nested_met = RuleEvaluator.evaluate_group(
                    item, df, bar_index, params, multi_tf_data, current_pnl, cache, _depth + 1
                )
                # Alt grubun karşılanan koşulları parantezle gösterilir ki
                # açıklamada hangi grubun sağlandığı belli olsun.
                if result and nested_met:
                    inner_logic = f" {item.get('logic', 'AND')} "
                    met_conditions.append(f"({inner_logic.join(nested_met)})")
            else:
                result, desc = RuleEvaluator.evaluate_condition(
                    item, df, bar_index, params, multi_tf_data, current_pnl, cache
                )
                if result:
                    met_conditions.append(desc)

            results.append(result)

        if logic == "AND":
            final = all(results)
        else:  # OR
            final = any(results)

        return final, met_conditions


def _operand_description(operand: dict) -> str:
    """Operandın okunabilir açıklamasını üretir."""
    op_type = operand.get("type", "value")
    if op_type == "expr":
        left = _operand_description(operand.get("left", {}))
        right = _operand_description(operand.get("right", {}))
        return f"({left} {operand.get('op', '?')} {right})"
    if op_type in ("pnl", "pnl_percent"):
        return "Kar/Zarar (%)"
    if op_type == "indicator":
        name = operand.get("name", "?")
        period = operand.get("period", "?")
        field = operand.get("field", "")
        tf = operand.get("timeframe", "")
        base = f"{name}({period})"
        if field:
            base = f"{base}.{field}"
        if tf:
            base = f"{base}@{tf}"
        return base
    elif op_type == "price":
        field = operand.get("field", "close")
        tf = operand.get("timeframe", "")
        return f"{field}@{tf}" if tf else field
    elif op_type == "value":
        return str(operand.get("value", "?"))
    return "?"

