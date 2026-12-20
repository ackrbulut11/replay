from datetime import datetime, timedelta
from typing import Optional

import jwt
from jwt import InvalidTokenError

from app.core.config import settings

def create_access_token(data: dict, expires_delta: Optional[timedelta] = None) -> str:
    to_encode = data.copy()
    if expires_delta:
        expire = datetime.utcnow() + expires_delta
    else:
        expire = datetime.utcnow() + timedelta(minutes=settings.ACCESS_TOKEN_EXPIRE_MINUTES)
    to_encode.update({"exp": expire, "type": "access"})
    encoded_jwt = jwt.encode(to_encode, settings.JWT_SECRET_KEY, algorithm=settings.JWT_ALGORITHM)
    return encoded_jwt

def create_refresh_token(data: dict, expires_delta: Optional[timedelta] = None) -> str:
    to_encode = data.copy()
    if expires_delta:
        expire = datetime.utcnow() + expires_delta
    else:
        expire = datetime.utcnow() + timedelta(days=settings.REFRESH_TOKEN_EXPIRE_DAYS)
    to_encode.update({"exp": expire, "type": "refresh"})
    encoded_jwt = jwt.encode(to_encode, settings.JWT_SECRET_KEY, algorithm=settings.JWT_ALGORITHM)
    return encoded_jwt

GUEST_TOKEN_TYPE = "guest"
GUEST_SUB_PREFIX = "guest:"


def create_guest_token(guest_id: str) -> str:
    """Misafir için imzalı, kısa ömürlü token (DB satırı yok, refresh yok).

    Tipi "access" DEĞİL "guest" olduğundan `get_current_user` bunu reddeder:
    strateji, journal, alarm vb. tüm kullanıcıya bağlı uçlar misafire kapalı
    kalır. Yalnızca `get_market_principal` bu tipi kabul eder.
    """
    expire = datetime.utcnow() + timedelta(hours=settings.GUEST_TOKEN_EXPIRE_HOURS)
    payload = {"sub": f"{GUEST_SUB_PREFIX}{guest_id}", "type": GUEST_TOKEN_TYPE, "exp": expire}
    return jwt.encode(payload, settings.JWT_SECRET_KEY, algorithm=settings.JWT_ALGORITHM)


def decode_token(token: str) -> Optional[dict]:
    try:
        payload = jwt.decode(token, settings.JWT_SECRET_KEY, algorithms=[settings.JWT_ALGORITHM])
        return payload
    except InvalidTokenError:
        return None
