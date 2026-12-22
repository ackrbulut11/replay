"""
Sağlayıcıların ortak HTTP GET yardımcısı: bağlantılar istekler arasında açık kalır.

`requests.get` her çağrıda yeni bir TCP + TLS bağlantısı kurar. Yahoo'ya yapılan
küçük bir kuyruk isteğinde ölçülen süre yeni bağlantıyla 1,4–1,8 sn, açık
bağlantıyla 0,05 sn: fiyat tablosunun bekleme süresinin neredeyse tamamı el
sıkışmaydı. Binance tarafında iş parçacığı başına oturum vardı ama `/quotes` her
istekte yeni bir havuz kurduğu için o oturumlar da hiçbir zaman ısınmıyordu.

`requests.Session` iş parçacıkları arasında paylaşmaya uygun değildir. Bu yüzden
oturumlar bir havuzda durur; her istek birini ÖDÜNÇ alır ve bitince geri koyar.
Aynı oturumu aynı anda iki iş parçacığı kullanmaz, ama bağlantı onu açan iş
parçacığı öldükten sonra da yaşar.
"""

from __future__ import annotations

import queue
import threading
from http.cookiejar import DefaultCookiePolicy
from typing import Any
from urllib.parse import urlsplit

import requests
from urllib3.exceptions import ProtocolError

# Sunucu başına boşta bekletilecek azami oturum. `/quotes` 16, Binance sayfalaması
# 12 iş parçacığı kullanıyor; fazlası kapatılır.
MAX_IDLE_SESSIONS = 16

# Oturumlar SUNUCU başına ayrı tutulur: tek havuzda Binance'e bağlı bir oturum
# Yahoo isteğine verilebiliyor ve o istek yine el sıkışma bedelini ödüyordu.
# Anahtar kümesi sınırlıdır (sağlayıcı adresleri sabit).
#
# LIFO: en son kullanılan (yani bağlantısı büyük olasılıkla hâlâ açık olan)
# oturum önce verilir.
_idle: dict[str, queue.LifoQueue[requests.Session]] = {}
_idle_lock = threading.Lock()


def _idle_sessions(url: str) -> queue.LifoQueue[requests.Session]:
    host = urlsplit(url).netloc
    with _idle_lock:
        if host not in _idle:
            _idle[host] = queue.LifoQueue(maxsize=MAX_IDLE_SESSIONS)
        return _idle[host]


def _new_session() -> requests.Session:
    session = requests.Session()
    # `requests.get` çerez taşımıyordu; davranış aynı kalsın.
    session.cookies.set_policy(DefaultCookiePolicy(allowed_domains=[]))
    return session


def _is_dropped_connection(exc: requests.exceptions.ConnectionError) -> bool:
    """Karşı taraf boşta duran bağlantıyı tam istek giderken mi kapattı?

    DNS hatası, bağlantı reddi ve zaman aşımı buraya girmez: onları tekrarlamak
    yalnızca bekleme süresini uzatırdı.
    """
    return bool(exc.args) and isinstance(exc.args[0], ProtocolError)


def get(url: str, **kwargs: Any) -> requests.Response:
    """`requests.get` ile aynı sözleşme, kalıcı bağlantıyla."""
    idle = _idle_sessions(url)
    try:
        session = idle.get_nowait()
        reused = True
    except queue.Empty:
        session = _new_session()
        reused = False

    try:
        response = session.get(url, **kwargs)
    except requests.exceptions.ConnectionError as exc:
        session.close()
        if not (reused and _is_dropped_connection(exc)):
            raise
        # Bayat bağlantı bizim yüzümüzden: bir kez temiz bağlantıyla denenir.
        session = _new_session()
        try:
            response = session.get(url, **kwargs)
        except BaseException:
            session.close()
            raise
    except BaseException:
        session.close()
        raise

    try:
        idle.put_nowait(session)
    except queue.Full:
        session.close()
    return response
