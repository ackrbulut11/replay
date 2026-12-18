"""
Strateji Deposu — stratejilerin ve tekli test geçmişinin veritabanı işlemleri.

Stratejiler kod değil veridir (RULES.md #4): kural ağacı `strategies.rules`
JSON kolonunda tutulur, `.py` dosyası açılmaz. Saklama yeri dosya değil
veritabanıdır; böylece sahiplik `user_id` yabancı anahtarıyla garanti altındadır
ve bir kullanıcı başkasının stratejisine erişemez. Her metot `(db, ..., user_id)`
alır ve kullanıcı filtresini sorgunun kendisine koyar.

Değerlendirme (rule engine koordinasyonu, nakit simülasyonu, toplu tarama)
`strategy_engine.py`'dadır ve veritabanına hiç dokunmaz; iki taraf eskiden tek
sınıftaydı. Ayrım, değerlendirmenin thread havuzunda güvenle çalışabilmesinin
(SQLAlchemy oturumu thread'ler arasında paylaşılmaz) koddaki karşılığıdır.

İş mantığı burada, route dosyasına yazılmaz (RULES.md #9).
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy.orm import Session

from app.database.models import Strategy, StrategyEvaluation
from app.rules.engine import DEFAULT_BAR_DELAY
from app.rules.validation import raise_if_invalid
from app.rules.strategy_models import (
    StrategyCreateRequest,
    StrategyModel,
    StrategyUpdateRequest,
)


# Kullanıcı başına saklanacak azami tekli test sayısı; aşan en eski kayıtlar silinir.
MAX_EVALUATIONS_PER_USER = 30


def _iso(value: datetime | None) -> str:
    """datetime'ı arayüzün beklediği ISO 8601 + Z biçimine çevirir."""
    return (value or datetime.utcnow()).isoformat() + "Z"


class StrategyRepository:
    """Strateji CRUD'u ve tekli test geçmişi (veritabanı destekli, kullanıcıya bağlı)."""

    # ─── Satır ↔ Sözlük Dönüşümü ──────────────────────────────────────────

    @staticmethod
    def _row_to_dict(row: Strategy) -> dict:
        """
        Veritabanı satırını API/rule engine'in beklediği strateji sözlüğüne çevirir.

        Kural ağacı `rules` kolonunda saklanır; kimlik ve sürüm bilgisi
        kolonlardan alınır (kolonlar tek doğruluk kaynağıdır).
        """
        data = dict(row.rules or {})
        data.update(
            {
                "id": row.id,
                "user_id": row.user_id,
                "name": row.name,
                "description": row.description or "",
                "version": row.version,
                "created_at": _iso(row.created_at),
                "updated_at": _iso(row.updated_at),
            }
        )
        data.setdefault("parameters", [])
        data.setdefault("entry_rules", {"logic": "AND", "conditions": []})
        data.setdefault("exit_rules", {"logic": "AND", "conditions": []})
        data.setdefault("timeframe_filters", [])
        data.setdefault("allow_short", False)
        data.setdefault("take_profit_pct", None)
        data.setdefault("stop_loss_pct", None)
        # Alan öncesinde kaydedilmiş stratejiler kural uyumlu varsayılana düşer
        # (RULES.md #22): 1 bar gecikme.
        data.setdefault("bar_delay", DEFAULT_BAR_DELAY)
        # Maliyet alanlari alan oncesi stratejilerde yok; sifir = maliyetsiz
        # (eski davranis), boylece kayitli sonuclarin anlami degismez.
        data.setdefault("commission_bps", 0.0)
        data.setdefault("slippage_bps", 0.0)
        return data

    @staticmethod
    def _rules_payload(data: dict) -> dict:
        """`rules` kolonuna yazılacak kural ağacını ayıklar (kimlik alanları hariç)."""
        return {
            "parameters": data.get("parameters", []),
            "entry_rules": data.get("entry_rules", {"logic": "AND", "conditions": []}),
            "exit_rules": data.get("exit_rules", {"logic": "AND", "conditions": []}),
            "timeframe_filters": data.get("timeframe_filters", []),
            "allow_short": data.get("allow_short", False),
            "take_profit_pct": data.get("take_profit_pct"),
            "stop_loss_pct": data.get("stop_loss_pct"),
            "bar_delay": data.get("bar_delay", DEFAULT_BAR_DELAY),
            "commission_bps": data.get("commission_bps", 0.0),
            "slippage_bps": data.get("slippage_bps", 0.0),
        }

    # ─── CRUD İşlemleri ────────────────────────────────────────────────────

    def list_strategies(self, db: Session, user_id: str) -> list[dict]:
        """Yalnızca ilgili kullanıcının stratejilerini listeler."""
        rows = (
            db.query(Strategy)
            .filter(Strategy.user_id == user_id)
            .order_by(Strategy.created_at.desc())
            .all()
        )
        return [self._row_to_dict(r) for r in rows]

    def seed_default_strategies(self, db: Session, user_id: str) -> int:
        """
        Önerilen şablonları kullanıcının hesabına normal stratejiler olarak ekler.

        Yalnızca YENİ kullanıcı için çağrılır (bkz. auth/router.py): boş bir
        strateji listesiyle karşılaşan kullanıcı neyi deneyeceğini bilemiyordu.
        Aynı adlı bir strateji zaten varsa atlanır; böylece iki kez çağrılsa
        bile kopya oluşmaz. Eklenen strateji sayısını döndürür.
        """
        from app.rules.templates import default_templates

        existing = {
            name for (name,) in db.query(Strategy.name).filter(Strategy.user_id == user_id).all()
        }
        added = 0
        for template in default_templates():
            if template["name"] in existing:
                continue
            request = StrategyCreateRequest(
                **template["strategy"],
                name=template["name"],
                description=template["description"],
            )
            self.create_strategy(db, request, user_id)
            added += 1
        return added

    def get_strategy(self, db: Session, strategy_id: str, user_id: str) -> dict | None:
        """
        Stratejiyi döndürür — yalnızca sahibi ise.

        Sahibi değilse None döner; çağıran taraf bunu 404'e çevirir, böylece
        başkasına ait bir stratejinin varlığı sızdırılmaz.
        """
        row = (
            db.query(Strategy)
            .filter(Strategy.id == strategy_id, Strategy.user_id == user_id)
            .first()
        )
        return self._row_to_dict(row) if row else None

    def create_strategy(self, db: Session, request: StrategyCreateRequest, user_id: str) -> dict:
        """
        Yeni strateji oluşturur.

        Sahiplik yalnızca `user_id` argümanından alınır; istek gövdesindeki
        `user_id` alanı bilinçli olarak yok sayılır (taklit edilememesi için).
        """
        strategy = StrategyModel(
            name=request.name,
            description=request.description,
            user_id=user_id,
            parameters=request.parameters,
            entry_rules=request.entry_rules,
            exit_rules=request.exit_rules,
            timeframe_filters=request.timeframe_filters,
            allow_short=request.allow_short,
            take_profit_pct=request.take_profit_pct,
            stop_loss_pct=request.stop_loss_pct,
            # Bunlar geçirilmezse istek gövdesindeki değerler sessizce düşer ve
            # her yeni strateji model varsayılanıyla kaydedilirdi.
            bar_delay=request.bar_delay,
            commission_bps=request.commission_bps,
            slippage_bps=request.slippage_bps,
        )
        data = strategy.model_dump()
        # Kaydetmeden ONCE dogrula: tanimsiz parametre/gosterge/alan hatasi
        # eskiden ancak test calistirilinca, ustelik 500 olarak ortaya cikiyordu.
        raise_if_invalid(data)

        row = Strategy(
            id=strategy.id,
            user_id=user_id,
            name=strategy.name,
            description=strategy.description,
            rules=self._rules_payload(data),
            version=1,
        )
        db.add(row)
        db.commit()
        db.refresh(row)
        return self._row_to_dict(row)

    def update_strategy(
        self,
        db: Session,
        strategy_id: str,
        request: StrategyUpdateRequest,
        user_id: str,
    ) -> dict | None:
        """Mevcut stratejiyi günceller — yalnızca sahibi ise."""
        row = (
            db.query(Strategy)
            .filter(Strategy.id == strategy_id, Strategy.user_id == user_id)
            .first()
        )
        if row is None:
            return None

        rules = dict(row.rules or {})

        # Yalnızca İSTEK GÖVDESİNDE GEÇEN alanlar güncellenir. Ayrım
        # `model_fields_set` üzerinden yapılır, `is not None` ile DEĞİL: eski
        # kontrol `null` ile bir alanı TEMİZLEMEYİ imkânsız kılıyordu.
        # Kullanıcı kâr al hedefini kaldırmak isteyip `take_profit_pct: null`
        # gönderdiğinde istek sessizce yok sayılıyor, eski hedef yerinde
        # kalıyor ve strateji beklenmedik yerde pozisyon kapatmaya devam
        # ediyordu.
        sent = request.model_fields_set

        if "name" in sent and request.name is not None:
            row.name = request.name
        if "description" in sent:
            row.description = request.description
        if "parameters" in sent:
            rules["parameters"] = [p.model_dump() for p in (request.parameters or [])]
        if "entry_rules" in sent and request.entry_rules is not None:
            rules["entry_rules"] = request.entry_rules.model_dump()
        if "exit_rules" in sent and request.exit_rules is not None:
            rules["exit_rules"] = request.exit_rules.model_dump()
        if "timeframe_filters" in sent:
            rules["timeframe_filters"] = [
                tf.model_dump() for tf in (request.timeframe_filters or [])
            ]
        if "allow_short" in sent:
            rules["allow_short"] = bool(request.allow_short)
        # Bu üçü açıkça `null` ile temizlenebilir olmalı (hedef/stop kaldırma).
        if "take_profit_pct" in sent:
            rules["take_profit_pct"] = request.take_profit_pct
        if "stop_loss_pct" in sent:
            rules["stop_loss_pct"] = request.stop_loss_pct
        if "bar_delay" in sent and request.bar_delay is not None:
            rules["bar_delay"] = request.bar_delay
        if "commission_bps" in sent and request.commission_bps is not None:
            rules["commission_bps"] = request.commission_bps
        if "slippage_bps" in sent and request.slippage_bps is not None:
            rules["slippage_bps"] = request.slippage_bps

        # Guncellenen agac da dogrulanir: kismi bir guncelleme gecerli bir
        # stratejiyi gecersiz hale getirebilir (ornegin kullanilan parametreyi silmek).
        raise_if_invalid({**rules, "id": row.id, "name": row.name})

        row.rules = rules
        row.version = (row.version or 1) + 1
        db.commit()
        db.refresh(row)
        return self._row_to_dict(row)

    def delete_strategy(self, db: Session, strategy_id: str, user_id: str) -> bool:
        """Stratejiyi siler — yalnızca sahibi ise. Tarama geçmişi cascade ile gider."""
        row = (
            db.query(Strategy)
            .filter(Strategy.id == strategy_id, Strategy.user_id == user_id)
            .first()
        )
        if row is None:
            return False
        db.delete(row)
        db.commit()
        return True

    # ─── Tekli Test Geçmişi ───────────────────────────────────────────────

    @staticmethod
    def _evaluation_to_dict(row: StrategyEvaluation) -> dict:
        """Satırı arayüzün SingleEvaluationLogItem yapısına çevirir."""
        created = row.created_at or datetime.utcnow()
        return {
            "id": row.id,
            "strategy_id": row.strategy_id,
            "strategy_name": row.strategy_name or "",
            "symbol": row.symbol,
            "provider": row.provider,
            "timeframe": row.timeframe,
            # Arayüz bunu olduğu gibi gösteriyor (saat:dakika).
            "executed_at": created.strftime("%H:%M"),
            "created_at": created.isoformat() + "Z",
            "total_bars": row.total_bars or 0,
            "total_trades": row.total_trades or 0,
            "win_rate": row.win_rate or 0.0,
            "total_pnl_percent": row.total_pnl_percent or 0.0,
            "request": row.request,
            "result": row.result,
        }

    def save_evaluation(
        self,
        db: Session,
        user_id: str,
        strategy_id: str,
        strategy_name: str,
        request: dict,
        result: dict,
        created_at: datetime | None = None,
        fingerprint: str | None = None,
    ) -> dict:
        """
        Tekli test sonucunu kaydeder.

        Aynı strateji/sağlayıcı/parite/zaman dilimi için kayıt varsa üzerine
        yazılır — geçmişte her kombinasyondan yalnızca en güncel test durur.

        `fingerprint` sonucu üreten girdilerin özetidir (bkz.
        engines/evaluation_cache.py); verilmezse (ör. geçmiş içe aktarımı)
        kayıt hiçbir zaman yeniden kullanılmaz.
        """
        symbol = str(request.get("symbol", "")).upper()
        provider = str(request.get("provider", "")).lower()
        timeframe = str(request.get("timeframe", ""))

        row = (
            db.query(StrategyEvaluation)
            .filter(
                StrategyEvaluation.user_id == user_id,
                StrategyEvaluation.strategy_id == strategy_id,
                StrategyEvaluation.provider == provider,
                StrategyEvaluation.symbol == symbol,
                StrategyEvaluation.timeframe == timeframe,
            )
            .first()
        )

        if row is None:
            row = StrategyEvaluation(
                user_id=user_id,
                strategy_id=strategy_id,
                symbol=symbol,
                provider=provider,
                timeframe=timeframe,
            )
            db.add(row)

        row.strategy_name = strategy_name
        row.total_bars = result.get("total_bars", 0)
        row.total_trades = result.get("total_trades", 0)
        row.win_rate = result.get("win_rate", 0.0)
        row.total_pnl_percent = result.get("total_pnl_percent", 0.0)
        row.request = request
        row.result = result
        row.fingerprint = fingerprint
        row.created_at = created_at or datetime.utcnow()

        db.commit()
        db.refresh(row)

        self._prune_evaluations(db, user_id)
        return self._evaluation_to_dict(row)

    def find_reusable_evaluation(
        self,
        db: Session,
        user_id: str,
        strategy_id: str,
        provider: str,
        symbol: str,
        timeframe: str,
        fingerprint: str,
    ) -> dict | None:
        """
        Aynı girdilerle üretilmiş kayıtlı sonucu döndürür, yoksa None.

        Sahiplik sorgunun içinde: yalnızca bu kullanıcının kaydına bakılır.
        Anahtar alanlar `save_evaluation` ile AYNI biçimde normalize edilir;
        aksi halde (ör. küçük harfli sembol) kayıt hiç bulunamazdı.
        """
        if not fingerprint:
            return None
        row = (
            db.query(StrategyEvaluation)
            .filter(
                StrategyEvaluation.user_id == user_id,
                StrategyEvaluation.strategy_id == strategy_id,
                StrategyEvaluation.provider == str(provider).lower(),
                StrategyEvaluation.symbol == str(symbol).upper(),
                StrategyEvaluation.timeframe == str(timeframe),
                StrategyEvaluation.fingerprint == fingerprint,
            )
            .first()
        )
        if row is None or not isinstance(row.result, dict):
            return None
        return row.result

    def _prune_evaluations(self, db: Session, user_id: str) -> None:
        """Kullanıcı başına saklanan test sayısını sınırlar (sınırsız birikmesin)."""
        stale = (
            db.query(StrategyEvaluation)
            .filter(StrategyEvaluation.user_id == user_id)
            .order_by(StrategyEvaluation.created_at.desc())
            .offset(MAX_EVALUATIONS_PER_USER)
            .all()
        )
        if not stale:
            return
        for row in stale:
            db.delete(row)
        db.commit()

    def list_evaluations(self, db: Session, user_id: str, strategy_id: str | None = None) -> list[dict]:
        """Kullanıcının tekli test geçmişini döndürür (en yeni en başta).

        ``strategy_id`` verilirse yalnızca o stratejinin kayıtları döner.
        """
        query = db.query(StrategyEvaluation).filter(StrategyEvaluation.user_id == user_id)
        if strategy_id:
            query = query.filter(StrategyEvaluation.strategy_id == strategy_id)
        rows = (
            query
            .order_by(StrategyEvaluation.created_at.desc())
            .limit(MAX_EVALUATIONS_PER_USER)
            .all()
        )
        return [self._evaluation_to_dict(r) for r in rows]

    def delete_evaluation(self, db: Session, evaluation_id: str, user_id: str) -> bool:
        """Tek bir test kaydını siler — yalnızca sahibi ise."""
        row = (
            db.query(StrategyEvaluation)
            .filter(
                StrategyEvaluation.id == evaluation_id,
                StrategyEvaluation.user_id == user_id,
            )
            .first()
        )
        if row is None:
            return False
        db.delete(row)
        db.commit()
        return True

    def clear_evaluations(self, db: Session, user_id: str, strategy_id: str | None = None) -> int:
        """Test geçmişini temizler; strategy_id verilirse yalnızca o stratejiyi."""
        query = db.query(StrategyEvaluation).filter(StrategyEvaluation.user_id == user_id)
        if strategy_id:
            query = query.filter(StrategyEvaluation.strategy_id == strategy_id)

        rows = query.all()
        for row in rows:
            db.delete(row)
        db.commit()
        return len(rows)
