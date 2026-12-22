```
TradingResearchPlatform/

├── README.md
├── LICENSE
├── .gitignore
├── vercel.json                       # Kök kopya — Vercel'in okuduğu frontend/vercel.json (ikisi de güncel tutulur)
├── render.yaml                       # Render servis/ortam değişkeni tanımı (belgeleyici; blueprint bağlanmadıkça etkisiz)
├── docs/
│
├── frontend/                         # Modern Web Application (React + Vite + TypeScript)
│   │
│   ├── package.json
│   ├── vite.config.ts
│   ├── tsconfig.json
│   ├── tailwind.config.ts
│   │
│   ├── src/
│   │   │
│   │   ├── main.tsx
│   │   ├── Root.tsx                   # Üst seviye rotalar; kabuğu (App.tsx) tembel yükler
│   │   ├── App.tsx                    # /app/* uygulama kabuğu (ayrı parça)
│   │   │
│   │   ├── assets/
│   │   │   ├── logo.jpg              # Official REPLAY platform brand logo
│   │   │   └── fonts/                # Self-hosted IBM Plex Sans/Mono (latin + latin-ext)
│   │   │
│   │   ├── context/
│   │   │   └── AuthContext.tsx       # Google OAuth 2.0 & JWT Auth state management
│   │   │
│   │   ├── components/               # Ortak UI parçaları
│   │   │   ├── ui/                   # Modular UI components
│   │   │   │   └── StateViews.tsx    # Ortak boş / hata / uyarı / gecikmeli yükleniyor görünümleri
│   │   │   ├── watchlist/
│   │   │   │   ├── WatchlistPanel.tsx
│   │   │   │   ├── WatchlistContextMenu.tsx   # Sembol sağ tık menüsü
│   │   │   │   └── RightActionBar.tsx
│   │   │   ├── guest/                # Misafir oturumu: kilitli sekme ekranı, sınır şeridi
│   │   │   │   ├── guestAccess.ts    # Misafir sınırları ve kilitli bölüm metinleri
│   │   │   │   ├── GuestLockedScreen.tsx
│   │   │   │   └── GuestLimitBar.tsx
│   │   │   ├── Sidebar.tsx
│   │   │   ├── SymbolSearchModal.tsx
│   │   │   ├── ReplayPreview.tsx
│   │   │   ├── ErrorBoundary.tsx
│   │   │   ├── ProtectedRoute.tsx
│   │   │   └── PublicOnlyRoute.tsx
│   │   │
│   │   ├── layouts/
│   │   │   └── DashboardLayout.tsx
│   │   │
│   │   ├── pages/                    # NOT: grafik/replay/scanner ayrı sayfa DEĞİL;
│   │   │   │                         # App.tsx içinde sekme olarak render ediliyor.
│   │   │   ├── LandingPage.tsx
│   │   │   ├── LoginPage.tsx         # Google OAuth
│   │   │   ├── StrategyPage.tsx
│   │   │   ├── JournalPage.tsx
│   │   │   └── AdminPage.tsx
│   │   │
│   │   ├── charts/
│   │   │   ├── CandleChart.tsx       # Lightweight Charts integration
│   │   │   ├── IndicatorToolbar.tsx
│   │   │   ├── IndicatorSettingsModal.tsx
│   │   │   ├── CompareSettingsModal.tsx
│   │   │   └── drawings/
│   │   │
│   │   ├── replay/
│   │   │   ├── ReplayControls.tsx
│   │   │   ├── ReplayTradePanel.tsx   # replay sırasında pozisyon aç/kapat
│   │   │   └── ReplayHistoryPanel.tsx # işlem geçmişi + kalıcı kaydetme
│   │   │
│   │   ├── strategy/
│   │   │   ├── StrategyBuilder.tsx
│   │   │   ├── EvaluationResultView.tsx  # Tekli test sonucu + çalışıyor görünümü
│   │   │   ├── SeriesChart.tsx       # İşlem ekseninde tek çizgi + bant (bakiye eğrisi, yelpaze)
│   │   │   ├── EquityPanel.tsx       # Bakiye eğrisi + Monte Carlo
│   │   │   ├── OptimizerTab.tsx      # Optimizasyon formu, ilerleme (Faz 5)
│   │   │   ├── OptimizerResults.tsx  # Tarama ve yürüyen pencere sonuçları
│   │   │   ├── ConditionEditor.tsx
│   │   │   ├── PatternSearchPanel.tsx # Koşulun geçmişteki eşleşmeleri (Faz 3.5)
│   │   │   └── StrategyList.tsx
│   │   │
│   │   ├── journal/
│   │   │   └── SessionComparison.tsx  # Manuel oturum ↔ strateji karşılaştırma paneli
│   │   │
│   │   ├── services/
│   │   │   ├── api.ts
│   │   │   ├── strategyApi.ts
│   │   │   ├── patternApi.ts
│   │   │   ├── optimizerApi.ts
│   │   │   ├── adminApi.ts
│   │   │   ├── chartAnalytics.ts
│   │   │   ├── journalApi.ts
│   │   │   ├── marketApi.ts
│   │   │   ├── waitlistApi.ts
│   │   │   └── eventLog.ts
│   │   │
│   │   ├── store/
│   │   │   ├── replayStore.ts
│   │   │   ├── strategyStore.ts
│   │   │   ├── watchlistStore.ts
│   │   │   ├── compareStore.ts       # Grafiğe eklenen kıyaslama sembolleri
│   │   │   ├── optimizerStore.ts     # Süren optimizasyon işi ve sonucu
│   │   │   ├── alertStore.ts
│   │   │   ├── journalStore.ts
│   │   │   └── chartSettingsStore.ts
│   │   │
│   │   ├── hooks/
│   │   │   ├── usePanelResize.ts      # sağ yan panelin genişlik tutamacı
│   │   │   ├── useVisibleInterval.ts  # yalnızca sekme görünürken periyodik iş
│   │   │   └── useDelayedFlag.ts      # yükleme göstergesini gecikmeli göster, en az bir süre tut
│   │   │
│   │   ├── types/
│   │   │   ├── optimizer.ts          # Optimizasyon istek/sonuç tipleri
│   │   │   └── async.ts              # Ortak UI durum modeli: AsyncState, BacktestRun, assertNever
│   │   │
│   │   └── utils/
│   │       ├── candleCache.ts        # Tarayıcı mum önbelleği: saf mantık (anahtar, kuyruk birleştirme, LRU)
│   │       ├── candleCacheIdb.ts     # Önbelleğin IndexedDB deposu + uygulama genelindeki tek örnek
│   │       ├── delayedFlag.ts        # Spinner titreme önleme mantığı (React'ten bağımsız, test edilebilir)
│   │       ├── favoritePrefetch.ts   # Favorilerin hızlı penceresini boşta önbelleğe çeker
│   │       └── format.ts             # Türkçe sayı/yüzde/para/tarih biçimi; tanımsız → "—"
│   │
│   └── e2e/                          # Playwright test senaryoları
│
│
├── backend/                          # Python FastAPI (REST API & Auth Engine)
│   │
│   ├── requirements.txt
│   ├── pyproject.toml
│   ├── alembic.ini                   # Alembic yapılandırması (URL env.py'den okunur)
│   ├── .env.example                  # Ayar şablonu (.env git'e girmez)
│   ├── main.py
│   │
│   ├── app/
│   │   │
│   │   ├── auth/                     # Google OAuth 2.0 & JWT Authentication
│   │   │   ├── router.py             # Auth endpoints (/google, /refresh, /me, /logout)
│   │   │   ├── jwt.py                # Token creation & verification
│   │   │   └── dependencies.py       # FastAPI current_user dependency
│   │   │
│   │   ├── api/
│   │   │   ├── routes/
│   │   │   │   ├── market.py
│   │   │   │   ├── strategy.py
│   │   │   │   ├── alerts.py
│   │   │   │   ├── watchlist.py
│   │   │   │   ├── admin.py
│   │   │   │   ├── analytics.py
│   │   │   │   ├── optimizer.py       # Parametre taraması, yürüyen pencere, Monte Carlo (Faz 5)
│   │   │   │   ├── patterns.py        # Örüntü arama (Faz 3.5)
│   │   │   │   ├── replay.py          # STUB
│   │   │   │   ├── scanner.py         # STUB
│   │   │   │   ├── backtest.py        # STUB
│   │   │   │   └── journal.py
│   │   │   │
│   │   │   └── websocket.py          # STUB
│   │   │
│   │   ├── core/
│   │   │   ├── config.py
│   │   │   ├── security.py
│   │   │   ├── errors.py             # Standart hata gövdesi {code, message, source, retryable} + global işleyiciler
│   │   │   ├── responses.py          # NaN/Infinity → null yapan varsayılan JSON yanıtı
│   │   │   └── perf.py               # İstek başına süre ölçümü (dev aracı, üretimde kapalı)
│   │   │
│   │   ├── data/
│   │   │   ├── providers/
│   │   │   │   ├── base.py
│   │   │   │   ├── http.py           # Sağlayıcıların ortak HTTP GET'i (kalıcı bağlantı havuzu)
│   │   │   │   ├── binance.py
│   │   │   │   ├── bist.py
│   │   │   │   ├── nasdaq.py
│   │   │   │   └── forex.py          # Tick volume & Intraday Yahoo FX provider
│   │   │   │
│   │   │   ├── loader.py             # L1 RAM Cache, Parquet storage & thread safety
│   │   │   └── warmup.py             # Açılışta en popüler favorileri arkaplanda önbelleğe ısıtır
│   │   │
│   │   ├── database/                 # SQLite ORM Models (SQLAlchemy)
│   │   │   ├── sqlite.py             # Engine & Session (aktif — DATABASE_URL sqlite:///./storage/database/app.db)
│   │   │   ├── postgres.py           # Kullanılmıyor / gelecekteki Postgres desteği için
│   │   │   ├── models.py             # User, Strategy, StrategyScan, StrategyEvaluation, Alert, Watchlist, ReplaySession, JournalTrade, ChartLayout
│   │   │   ├── migrate.py            # run_migrations() — açılışta ve testlerde şemayı güncel tutar
│   │   │   ├── retention.py          # Olay tablolarının budanması (RULES.md §24 ile aynı gerekçe)
│   │   │   └── migrations/           # Alembic
│   │   │       ├── env.py
│   │   │       ├── script.py.mako
│   │   │       └── versions/
│   │   │
│   │   ├── indicators/
│   │   │   ├── base.py
│   │   │   ├── registry.py            # INDICATOR_INFO — indikatör eklemenin tek yeri
│   │   │   ├── trend.py
│   │   │   ├── momentum.py
│   │   │   ├── volatility.py
│   │   │   └── patterns.py            # Mum formasyonları (0/1 seri döndürür)
│   │   │
│   │   ├── rules/                    # Rule/Strategy Engine — JSON kural ağacı
│   │   │   ├── engine.py
│   │   │   ├── conditions.py
│   │   │   ├── evaluator.py
│   │   │   ├── validation.py         # Kaydetme anında kural ağacı doğrulaması
│   │   │   └── templates.py          # Hazır strateji şablonları
│   │   │
│   │   ├── engines/
│   │   │   ├── strategy_engine.py       # Değerlendirme (DB'ye dokunmaz)
│   │   │   ├── strategy_repository.py   # Strateji CRUD + tekli test geçmişi (DB)
│   │   │   ├── scanner_engine.py
│   │   │   ├── pattern_engine.py      # Koşulun doğru olduğu bar aralıkları (pozisyonsuz)
│   │   │   ├── replay_engine.py
│   │   │   ├── execution.py           # Komisyon/slipaj, pozisyon boyutlandırma, portföy simülasyonu
│   │   │   ├── comparison.py          # Manuel backtest ↔ strateji karşılaştırması
│   │   │   ├── evaluation_cache.py    # Aynı tekli testin kayıtlı sonucunu yeniden kullanma (parmak izi)
│   │   │   └── backtest_engine.py     # STUB
│   │   │
│   │   ├── journal/
│   │   │   ├── models.py
│   │   │   └── trade_journal.py
│   │   │
│   │   ├── reports/
│   │   │   └── performance_report.py
│   │   │
│   │   ├── optimizer/                 # Faz 5: parametre taraması ve sağlamlık testleri
│   │   │   ├── tunables.py           # Stratejideki ayarlanabilir sayıları bulur / uygular
│   │   │   ├── parameter_search.py   # Izgara taraması: seçim eğitim diliminde, doğrulama testte
│   │   │   ├── walk_forward.py       # Kayan pencerede seç → sonraki dilimde uygula
│   │   │   ├── monte_carlo.py        # İşlem sırası/bileşimi değişseydi: düşüş ve getiri dağılımı
│   │   │   └── jobs.py               # Arka plan işleri (bellekte): ilerleme, iptal, sahiplik
│   │   │
│   │   ├── alerts/
│   │   │   ├── telegram.py
│   │   │   └── notification.py
│   │   │
│   │   ├── ai/                        # STUB
│   │   │   ├── strategy_generator.py
│   │   │   └── analyzer.py
│   │   │
│   │   └── utils/
│   │       └── time.py               # utc_now() — piyasa verisi UTC, datetime.now() yerel saat verir
│   │
│   └── tests/                        # unittest tabanlı (pytest değil) — bkz. CLAUDE.md Commands
│       ├── test_rules.py
│       ├── test_strategy_api.py
│       ├── test_alerts.py
│       ├── test_optimizer_search.py   # Ayar bulma, ızgara, eğitim/test ayrımı
│       ├── test_optimizer_robustness.py # Yürüyen pencere, Monte Carlo
│       ├── test_optimizer_api.py      # Uçlar, iş kaydı, sahiplik
│       ├── test_candle_patterns.py
│       ├── test_pattern_engine.py
│       ├── test_auth_api.py
│       ├── test_indicator_parity.py  # Backend göstergeleri altın örnekle aynı mı
│       ├── test_backtest_golden.py   # Backtest motoru: şablon sonuçları referansla birebir aynı mı
│       ├── backtest_golden.json      # ALTIN ÖRNEK: optimizasyon öncesi işlem+metrik özetleri
│       └── indicator_parity.json     # ALTIN ÖRNEK: backend ile frontend
│                                     # (src/utils/indicators.ts) aynı seride aynı
│                                     # sayıyı üretmek zorunda. İki taraf da buna
│                                     # karşı test edilir; üreteci
│                                     # scripts/generate_indicator_parity.py
│
│
├── storage/
│   │
│   ├── market_data/                  # Parquet Caches
│   │   ├── binance/
│   │   │   └── windows/              # Replay pencereleri (bkz. loader `_write_window_store`)
│   │   │                             # Ana önbellekten AYRI: bitişik değil, aralık
│   │   │                             # manifesti (.json) hangi aralığın indirildiğini tutar.
│   │   ├── bist/
│   │   │   └── windows/
│   │   ├── nasdaq/
│   │   │   └── windows/
│   │   └── forex/
│   │       └── windows/
│   │
│   ├── strategies/                   # ESKİ: stratejiler artık veritabanında (bkz. RULES.md §4)
│   │                                 # Bu klasör yalnızca geçiş öncesi yedekleri barındırır.
│   │
│   ├── database/
│   │   └── app.db                    # Local SQLite Database
│   │
│   └── logs/
│       └── perf.jsonl                # İstek süreleri (git'e girmez; scripts/perf_log.py okur)
│
│
├── scripts/
│   ├── download_data.py
│   ├── update_market.py
│   ├── build_sidecar.py
│   ├── import_strategies_to_db.py    # Eski JSON stratejileri veritabanına aktarır (tek seferlik)
│   ├── import_alerts_to_db.py        # Eski JSON alarmları veritabanına aktarır (tek seferlik)
│   ├── generate_indicator_parity.py  # backend/tests/indicator_parity.json altın örneğini üretir
│   ├── backtest_templates.py         # Hazır şablonları 1h/4h azami geçmişte toplu test eder
│   ├── bench_backtest.py             # Backtest motoru benchmark'ı (süre, tepe bellek, cProfile)
│   └── perf_log.py                   # Canlı performans izleyici (ayrı terminalde çalışır)
│
└── .github/
    └── workflows/
        └── build.yml
```
