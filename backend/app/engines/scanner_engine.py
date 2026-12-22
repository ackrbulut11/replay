"""
Tarayıcı ve Tarama Geçmişi Motoru.

Strateji toplu tarama (batch evaluate) sonuçlarını `strategy_scans` tablosunda,
kullanıcıya bağlı olarak saklar ve listeler. Bir kullanıcı yalnızca kendi
taramalarını görebilir.
"""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import List, Optional

from sqlalchemy.orm import Session

from app.database.models import StrategyScan
from app.rules.strategy_models import BatchEvaluateResultItem, ScanHistoryItem

# Strateji başına saklanacak azami tarama sayısı; aşan en eski kayıtlar silinir.
MAX_SCANS_PER_STRATEGY = 20

# Arka plan tarama işini yürüten process (dev server reload, Render restart/deploy)
# iş bitmeden ölürse `finally` bloğu hiç çalışmaz ve kayıt sonsuza dek status="running"
# kalır — frontend de sayfa her açıldığında bunu "hâlâ sürüyor" sanıp süresiz "Taranıyor..."
# gösterir. Bu eşikten uzun süre ilerlemeyen (updated_at bayatlamış) "running" kayıtlar
# okuma anında takılı kabul edilip hataya çevrilir; `_run_batch_scan_job` içindeki
# ROUND_TIMEOUT_SECONDS (30sn) normal bir sembol turunun bu eşiği aşmayacağını garanti eder.
STALE_SCAN_SECONDS = 120


class ScannerEngine:
    """Tarama sonuçlarını kaydeden ve listeleyen motor (veritabanı destekli)."""

    @staticmethod
    def _normalize_results(results: List[dict | BatchEvaluateResultItem]) -> list[dict]:
        """Karışık gelen sonuç listesini düz sözlük listesine çevirir."""
        normalized: list[dict] = []
        for r in results:
            if isinstance(r, dict):
                normalized.append(BatchEvaluateResultItem(**r).model_dump())
            elif isinstance(r, BatchEvaluateResultItem):
                normalized.append(r.model_dump())
            elif hasattr(r, "model_dump"):
                normalized.append(r.model_dump())
            else:
                normalized.append(dict(r))
        return normalized

    @staticmethod
    def _row_to_item(row: StrategyScan) -> dict:
        """Veritabanı satırını arayüzün beklediği ScanHistoryItem sözlüğüne çevirir."""
        return ScanHistoryItem(
            scan_id=row.id,
            strategy_id=row.strategy_id,
            strategy_name=row.strategy_name or "",
            provider=row.provider,
            timeframe=row.timeframe,
            created_at=(row.created_at or datetime.utcnow()).isoformat() + "Z",
            scanned_count=row.scanned_count or 0,
            total_symbols=row.total_symbols,
            status=row.status or "done",
            error=row.error,
            results=[BatchEvaluateResultItem(**r) for r in (row.results or [])],
            portfolio=row.portfolio,
        ).model_dump()

    def save_scan(
        self,
        db: Session,
        strategy_id: str,
        strategy_name: str,
        provider: str,
        timeframe: str,
        results: List[dict | BatchEvaluateResultItem],
        user_id: str,
    ) -> dict:
        """Tarama sonucunu kaydeder ve en yeni kaydı döndürür."""
        normalized = self._normalize_results(results)

        row = StrategyScan(
            user_id=user_id,
            strategy_id=strategy_id,
            strategy_name=strategy_name,
            provider=provider,
            timeframe=timeframe,
            scanned_count=len(normalized),
            total_symbols=len(normalized),
            status="done",
            results=normalized,
        )
        db.add(row)
        db.commit()
        db.refresh(row)

        self._prune(db, strategy_id, user_id)
        return self._row_to_item(row)

    def _prune(self, db: Session, strategy_id: str, user_id: str) -> None:
        """Strateji başına saklanan tarama sayısını sınırlar (sınırsız birikmesin)."""
        stale = (
            db.query(StrategyScan)
            .filter(StrategyScan.strategy_id == strategy_id, StrategyScan.user_id == user_id)
            .order_by(StrategyScan.created_at.desc())
            .offset(MAX_SCANS_PER_STRATEGY)
            .all()
        )
        if not stale:
            return
        for row in stale:
            db.delete(row)
        db.commit()

    def _heal_if_stale(self, db: Session, row: StrategyScan) -> StrategyScan:
        """Süresi geçmiş (process ölmüş) "running" kaydı hataya çevirip kalıcı hâle getirir."""
        if row.status != "running":
            return row
        last_update = row.updated_at or row.created_at or datetime.utcnow()
        if datetime.utcnow() - last_update > timedelta(seconds=STALE_SCAN_SECONDS):
            row.status = "error"
            row.error = "Tarama yarıda kesildi (sunucu yeniden başlatılmış olabilir)"
            db.commit()
            db.refresh(row)
        return row

    def get_scans(self, db: Session, strategy_id: str, user_id: str) -> list[dict]:
        """Bir stratejiye ait tarama geçmişini döndürür (en yeni en başta)."""
        rows = (
            db.query(StrategyScan)
            .filter(StrategyScan.strategy_id == strategy_id, StrategyScan.user_id == user_id)
            .order_by(StrategyScan.created_at.desc())
            .limit(MAX_SCANS_PER_STRATEGY)
            .all()
        )
        rows = [self._heal_if_stale(db, r) for r in rows]
        return [self._row_to_item(r) for r in rows]

    def get_latest_scan(self, db: Session, strategy_id: str, user_id: str) -> Optional[dict]:
        """Bir stratejiye ait en son taramayı döndürür."""
        row = (
            db.query(StrategyScan)
            .filter(StrategyScan.strategy_id == strategy_id, StrategyScan.user_id == user_id)
            .order_by(StrategyScan.created_at.desc())
            .first()
        )
        if not row:
            return None
        row = self._heal_if_stale(db, row)
        return self._row_to_item(row)

    def get_scan(self, db: Session, strategy_id: str, scan_id: str, user_id: str) -> Optional[dict]:
        """Tek bir taramanın (devam eden veya biten) güncel durumunu döndürür (yalnızca sahibi)."""
        row = (
            db.query(StrategyScan)
            .filter(
                StrategyScan.id == scan_id,
                StrategyScan.strategy_id == strategy_id,
                StrategyScan.user_id == user_id,
            )
            .first()
        )
        if not row:
            return None
        row = self._heal_if_stale(db, row)
        return self._row_to_item(row)

    def create_running_scan(
        self,
        db: Session,
        strategy_id: str,
        strategy_name: str,
        provider: str,
        timeframe: str,
        total_symbols: int,
        user_id: str,
    ) -> dict:
        """Arka planda çalışacak taramayı temsil eden boş bir kayıt oluşturur."""
        row = StrategyScan(
            user_id=user_id,
            strategy_id=strategy_id,
            strategy_name=strategy_name,
            provider=provider,
            timeframe=timeframe,
            scanned_count=0,
            total_symbols=total_symbols,
            status="running",
            results=[],
        )
        db.add(row)
        db.commit()
        db.refresh(row)
        return self._row_to_item(row)

    def write_scan_progress(self, db: Session, scan_id: str, results: list[dict]) -> None:
        """Arka plandaki taramanın o ana kadarki TÜM sonuçlarını kayda yazar.

        Satır önce okunmaz: sonuç listesinin sahibi taramayı yürüten iştir.
        Eskiden her sembolde JSON kolonu veritabanından geri okunup bir öğe
        eklenerek baştan yazılıyordu; trafik sembol sayısının karesiyle büyüyordu.
        """
        db.query(StrategyScan).filter(StrategyScan.id == scan_id).update(
            {
                StrategyScan.results: self._normalize_results(results),
                StrategyScan.scanned_count: len(results),
            },
            synchronize_session=False,
        )
        db.commit()

    def finish_scan(self, db: Session, scan_id: str, portfolio: dict | None = None) -> None:
        """Taramayı tamamlandı olarak işaretler ve eski kayıtları budar.

        `portfolio`, sermaye paylaştırmalı tek hesaplı sonuçtur; bağımsız
        tekli sonuçların toplamından farklı olduğu için ayrı saklanır.
        """
        row = db.query(StrategyScan).filter(StrategyScan.id == scan_id).first()
        if not row:
            return
        # İptal edilmiş tarama "done"a çevrilmez; yarım sonuçların portföyü
        # yine de saklanır.
        if row.status != "cancelled":
            row.status = "done"
        if portfolio is not None:
            row.portfolio = portfolio
        db.commit()
        self._prune(db, row.strategy_id, row.user_id)

    def fail_scan(self, db: Session, scan_id: str, error: str) -> None:
        """Taramayı hata ile sonlanmış olarak işaretler."""
        row = db.query(StrategyScan).filter(StrategyScan.id == scan_id).first()
        if not row or row.status == "cancelled":
            return
        row.status = "error"
        row.error = error
        db.commit()

    def cancel_scan(self, db: Session, strategy_id: str, scan_id: str, user_id: str) -> Optional[dict]:
        """Çalışan taramayı iptal olarak işaretler (yalnızca sahibi).

        Idempotent: bitmiş/hatalı/zaten iptal edilmiş taramaya dokunmaz, güncel
        durumunu döndürür — aynı isteğin tekrarı (çift tık, ağ yeniden denemesi)
        güvenlidir. Çalışan sembol yarıda kesilmez (Python thread'i
        durdurulamaz); arka plan işi bir sonraki sembolden önce bu durumu
        görüp durur.
        """
        row = (
            db.query(StrategyScan)
            .filter(
                StrategyScan.id == scan_id,
                StrategyScan.strategy_id == strategy_id,
                StrategyScan.user_id == user_id,
            )
            .first()
        )
        if not row:
            return None
        if row.status == "running":
            row.status = "cancelled"
            row.error = None
            db.commit()
            db.refresh(row)
        return self._row_to_item(row)

    def is_cancelled(self, db: Session, scan_id: str) -> bool:
        """Arka plan işi için: tarama başka bir istekte iptal edildi mi?

        Varlık değil yalnızca kolon sorgulanır: oturumun kimlik haritasındaki
        eski ``status`` değeri değil, veritabanındaki güncel değer okunur.
        """
        status = db.query(StrategyScan.status).filter(StrategyScan.id == scan_id).scalar()
        return status == "cancelled"
