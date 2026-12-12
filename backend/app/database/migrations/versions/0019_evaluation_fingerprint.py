"""strategy_evaluations tablosuna fingerprint kolonu ekler.

Ayni tekli test ayni veriyle tekrar calistirildiginda kayitli sonuc yeniden
hesaplanmadan dondurulur; hangi girdilerden uretildigini bu ozet soyler
(bkz. app/engines/evaluation_cache.py).

Mevcut satirlar NULL ile baslar: bir sonraki calistirmada bir kez yeniden
hesaplanir ve izleri yazilir.

Revision ID: 0019
Revises: 0018
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "0019"
down_revision: Union[str, None] = "0018"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # SQLite kolon ekleme/silme icin batch modu gerektirir (bkz. CLAUDE.md).
    with op.batch_alter_table("strategy_evaluations") as batch_op:
        batch_op.add_column(sa.Column("fingerprint", sa.String(length=64), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("strategy_evaluations") as batch_op:
        batch_op.drop_column("fingerprint")
