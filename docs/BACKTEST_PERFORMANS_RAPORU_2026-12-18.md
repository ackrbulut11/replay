# Backtest motoru performans raporu — 2026-12-18

Kapsam: `StrategyEngine.evaluate` → `RuleEngine.evaluate_range` → dizi modu
derleyicisi (`rules/evaluator.py`). Amaç: ölçmek, darboğazı bulmak, sonucu
**birebir aynı** bırakarak hızlandırmak.

## Sonuç (özet)

| Senaryo | Önce | Sonra | Hız | Tepe bellek önce → sonra |
|---|---|---|---|---|
| `tek` — BTCUSDT 1h, 20.000 bar × 21 şablon | 2,41 sn | 0,78 sn | **3,1x** | 49 → 15 MB |
| `uzun` — BTCUSDT 5m, 100.000 bar × 3 şablon | 1,72 sn | 0,60 sn | **2,9x** | 60 → 39 MB |
| `coklu` — 10 parite × 20.000 bar, `evaluate_batch` | 0,54 sn | 0,19 sn | **2,8x** | 33 → 22 MB |
| `yukle` — 10 parquet okuma | 0,035 sn | 0,031 sn | — | — |
| Tekli test (uç noktanın üst sınırı, 10.000 bar), medyan şablon | 54–63 ms | 18 ms | **3x** | |
| Tekli test, 10.000 bar, en yavaş şablon | 120–137 ms (`turtle_20_10`) | 30 ms | **4x** | |

Ölçüm yöntemi: makine gece boyunca başka işlerle yüklüydü (aynı kod iki koşu
arasında 2x oynayabiliyordu). Bu yüzden tablo, eski commit (`5e3d1b4`) ve yeni
HEAD ayrı git worktree'lerinde **dönüşümlü** 3 tur × 3 tekrar koşularak, her
birinin en iyi süresiyle verildi. Tek başına alınmış mutlak süreler bu
raporda karşılaştırma için kullanılmadı.

Doğruluk: işlem listesi + bütün metrikler, optimizasyon öncesi üretilmiş
referansla **birebir aynı** (gerçek BTC verisinde 25 senaryo SHA-256 özeti +
committed golden test).

## Ne yapıldı (commit sırasıyla)

1. **`scripts/bench_backtest.py`** — tekrarlanabilir benchmark. Ağa çıkmaz,
   yalnızca yerel parquet okur (`evaluate_batch` için parquet okuyan bir
   yükleyici kullanır). Süre (en iyi/medyan), `tracemalloc` tepe belleği,
   `--profil <senaryo>` ile cProfile, `--golden` ile sonuç özetleri.
   `BENCH_DATA_DIR` başka bir checkout'u aynı veriyle ölçmeye yarar.
   ```
   backend\.venv\Scripts\python.exe scripts/bench_backtest.py
   backend\.venv\Scripts\python.exe scripts/bench_backtest.py --profil tek
   ```
2. **Golden test** — `backend/tests/test_backtest_golden.py` +
   `backtest_golden.json`. 21 şablon × 2 sabit tohumlu sentetik veri (biri
   `allow_short`), işlem listesi ve metriklerin özetleri. Referans, motor
   değişikliğinden **önceki** kodla üretildi. Bilinçli bir semantik
   değişiklikte `python -m tests.test_backtest_golden --regen` (ve
   `EVALUATION_CACHE_VERSION` artırılır).
3. **Sinyal çıkamayacak barlarda kural değerlendirmesini atlama**
   (`RuleEngine._fire_flags`). Profil: sürenin ≈%75'i, koşullar zaten
   diziye derlenmiş olduğu hâlde **her bar için**
   `evaluate_bar_with_state` → `evaluate_group` → `compiled_group` Python
   çağrı zincirindeydi. Filtre/giriş/çıkış gruplarının derlenmiş dizilerinden
   pozisyon durumu başına "bu barda sinyal çıkabilir mi" bayrağı bir kez
   hesaplanıyor; bayrak yanlışsa çağrı atlanıyor. Herhangi bir grup
   derlenemiyorsa (örn. `pnl` operandı) bayrak yok, eski yol. Ölçülen etki:
   tek 1,25 → 0,64 sn, uzun 1,45 → 0,47 sn (≈2–3x).
4. **Derlenmiş sonuçları numpy dizisi olarak tutma** (`_CompiledOperand`,
   `_CompiledCondition`, `_CompiledGroup`). Eskiden her derleme adımında
   dizi → `tolist()` → `np.asarray()` gidip geliyordu; 20.000 barlık
   koşul başına iki tam dönüşüm. Artık dizi saklanıyor, Python listesi
   yalnızca bar bazında okuma gerektiğinde, ilk erişimde bir kez kuruluyor.
   Diziler salt okunur: önbellekte paylaşıldıkları için yanlışlıkla yerinde
   yazılırsa sessizce başka koşulu bozmak yerine hata verir. Etki (aynı yük
   altında A/B): tek 1,17 → 0,77 sn, **tepe bellek 49 → 15 MB (3,2x)**.
   Hız tek başına ≈1,5x; uygulanma sebebi bellek. Toplu tarama 10 thread
   ile paralel koşuyor ve Render free'nin RAM'i 512 MB.
5. **Eşdeğerlik testi** — `tests/test_array_mode.py::TestBarSkipEquivalence`:
   bütün şablonlar rastgele TP/SL, short, `bar_delay` 0/1/2 ve high/low'unda
   NaN olan barlarla, bayraklı yol vs. bar bar referans yol. Mutasyon
   denemesiyle doğrulandı: bayraklar bozulunca 63 alt test kırılıyor.

## Ne uygulanmadı ve neden

| Deneme | Ölçüm | Karar |
|---|---|---|
| Pozisyonsuz aralıkları tek adımda atlama + sayısal sütunları numpy'den listeye çevirme | A/B: tek 0,69 → 0,53 sn (≈1,3x), değerlendirme başına ≈8 ms | **Geri alındı** (`31ceeb1`). Eşiğin (≥2x ya da hissedilir) altında. |
| Pozisyondayken bir sonraki olaya (çıkış bayrağı / TP-SL dokunuşu) numpy ile atlama | A/B: 0,529 → 0,536 sn (fark yok), bellek 43 → 53 MB | **Commit edilmedi.** Kazanç yok, bellek ve karmaşıklık arttı. |
| **Numba** (durum makinesi çekirdeği) | Ayrı venv'de prototip: 20.000 bar çekirdeği 0,11 ms (Python döngüsü ≈29 ms). Ama `import numba` ≈1,1 sn, ilk çağrıda JIT derleme 2,2–3,1 sn, bağımlılık ≈104 MB (numba 29 + llvmlite 75) | **Uygulanmadı.** Aşağıya bkz. |
| **Cython** | Denenmedi. Tavanı Numba ile aynı (yalnızca döngü). | **Uygulanmadı.** Aşağıya bkz. |

**Numba/Cython gerekçesi.** Kalan sürenin büyük kısmı gerçekten Python bar
döngüsü (20.000 barda değerlendirme başına ≈41 ms'nin ≈29 ms'i). Numba bunu
neredeyse sıfıra indirip değerlendirmeyi ≈3x daha hızlandırabilirdi. Ama:

- **Kullanıcıya etkisi negatif.** Tekli test 10.000 bar ile sınırlı
  (`MAX_LIMIT_BARS`). Kazanç istek başına ≈12 ms. Render free uykudan her
  uyanışta süreci ve diski sıfırladığı için JIT önbelleği (`cache=True`)
  kalıcı değil: uyanıştan sonraki ilk test ≈3–4 sn gecikir. Kullanıcının
  hissettiği tek fark bu gecikme olur.
- **İki kopya mantık.** Durum makinesi (gap-duyarlı TP/SL, gecikme, short,
  maliyetler, `conditions_met` metinleri, işlem kayıtları) Numba'nın kabul
  ettiği tiplere yeniden yazılmalı. Saf Python fallback zorunlu. RULES.md'nin
  "aynı motor canlıda ve replay'de" ilkesi iki uygulamanın sürekli aynı
  tutulmasına dayanırdı.
- **Cython** aynı tavana ek olarak Render build'ine ve Windows geliştirme
  ortamına C derleyicisi (MSVC) şartı getirir.

Uygulama ancak toplu taramada `limit_bars` büyük ölçüde artırılırsa (örn.
100 sembol × 100.000 bar) yeniden değerlendirilmeli. O durumda ilk aday
JIT değil, `evaluate_batch`'in işlem havuzuna (process pool) taşınması
(GIL) ve sonra Numba olur.

## Diğer katmanlar (ölçüldü, sorun yok)

10.000 barlık tekli test (`rsi_reversal` / `turtle_20_10`, optimizasyon
öncesi motorla):

| Adım | Süre |
|---|---|
| Fingerprint (`hash_pandas_object` + SHA-256) | 2 ms |
| Motor (`evaluate`) | 21 / 82 ms → şimdi ≈18 / ≈30 ms |
| Sonucun JSON serileştirmesi | 1–2 ms |
| `save_evaluation` (SQLite) | 10–12 ms |
| `find_reusable_evaluation` | 2 ms |
| Parquet okuma (20.000 satır) | 3–5 ms |

İstek süresinde baskın kalem artık **sağlayıcıdan veri çekme**:
`perf_log` zaten bunu "ilk pencere / derinleştirme" olarak ayırıyor.

## Hızlı tarama: sızıntı, gereksiz hesaplama, timeout

- **Bellek sızıntısı yok.** 21 şablon × 30 tur (630 değerlendirme) sonrası
  kalıcı artış ≈17 KB. Kaynağı pandas Copy-on-Write'ın zayıf referans
  listesi (`pd.DatetimeIndex(series)`, `_bar_timestamps`). Pandas bu listeyi
  kendisi budadığı için sınırlı kalıyor.
- **RAM önbellekleri sınırlı.** `_mem_cache` (`MEM_CACHE_MAX_ROWS`),
  `_window_cache` (`WINDOW_CACHE_MAX=40`). `_end_checks`, `_start_floors`,
  `_locks` ve `_fetch_locks` sembol başına birer kayıt tutuyor ve hiç
  silinmiyor. Sembol evreni sınırlı olduğu için pratikte sorun değil, ama
  teorik olarak sınırsız.
- **Gereksiz yeniden hesaplama:** aynı test fingerprint ile önbellekten
  dönüyor. Değerlendirme içinde göstergeler `(df, ad, periyot)` başına bir kez
  hesaplanıyor. Ek iş bulunmadı.
- **Timeout riski — sağlayıcı sayfalaması.** İstek başına `timeout=15`
  (Twelve Data 20) var. Binance 1000 mum/istek döndüğü için soğuk önbellekte
  10.000 barlık bir test 10 sıralı istek demek. En kötü durumda
  10 × 15 sn, `requests` timeout'u DNS çözümlemesini de kapsamıyor.
  Tekli test uç noktasının (`evaluate_strategy`, senkron) toplam bir süre
  bütçesi yok. Toplu taramada tur başına `ROUND_TIMEOUT_SECONDS` var. Öneri:
  tekli test için de toplam bir yükleme bütçesi. Bu bir performans değil
  davranış değişikliği olduğu için bu çalışmada yapılmadı.

## Kalan darboğazlar

1. Python bar döngüsü (değerlendirme başına ≈%70). Yalnızca derlenmiş bir
   çekirdekle (Numba) kırılır. Yukarıdaki nedenlerle şimdilik değmez.
2. Gösterge + koşul derlemesi (≈%20). Pandas `rolling` ve numpy zaten C'de.
3. Uç noktada SQLite yazımı (≈10 ms) ve soğuk önbellekte sağlayıcı ağı.
