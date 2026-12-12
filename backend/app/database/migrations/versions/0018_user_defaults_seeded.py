"""users tablosuna defaults_seeded kolonu ekler (varsayilan stratejiler).

Onerilen stratejiler kullanicinin hesabina YALNIZCA BIR KEZ eklenir. Bayrak
olmadan iki kotu secenek vardi: yalnizca hesap olusurken eklemek (bu ozellikten
once acilmis hesaplar hic almazdi) ya da "stratejisi yoksa ekle" demek
(kullanici hepsini silince bir sonraki giriste geri gelirdi).

Mevcut satirlar False ile baslar: bir sonraki giriste bir kez eklenir.

Revision ID: 0018
Revises: 0017
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "0018"
down_revision: Union[str, None] = "0017"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # SQLite kolon ekleme/silme icin batch modu gerektirir (bkz. CLAUDE.md).
    with op.batch_alter_table("users") as batch_op:
        batch_op.add_column(
            sa.Column("defaults_seeded", sa.Boolean(), nullable=False, server_default=sa.false())
        )


def downgrade() -> None:
    with op.batch_alter_table("users") as batch_op:
        batch_op.drop_column("defaults_seeded")
