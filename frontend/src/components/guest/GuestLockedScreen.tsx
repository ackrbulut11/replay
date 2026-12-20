import type { ReactNode } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { ArrowLeft, Check, LogIn, Pause, SkipForward, StepForward } from 'lucide-react';
import { LOCKED_FEATURES, type LockedFeature } from './guestAccess';

/**
 * Misafirin giremediği bir sekmeyi açtığında gördüğü ekran.
 *
 * Sekmeler bilerek gizlenmiyor: misafir ürünün neler yapabildiğini görmeli.
 * Ekranın işi üç şey: bu bölüm ne işe yarıyor, nasıl görünüyor, nasıl açılır.
 * Sağdaki önizleme özelliğin gerçek yapısını çizer (kural ağacı, gizli sonraki
 * mum, günlük sütunları). Sayılar yerine iskelet kullanılır: uydurma bir
 * performans rakamı burada bir vaat gibi okunurdu.
 *
 * Google girişi hesap yoksa ilk girişte açtığı için ayrı bir "üye ol" akışı
 * yok; tek düğme ikisini birden karşılıyor ve alttaki not bunu söylüyor.
 */
export default function GuestLockedScreen({ feature }: { feature: LockedFeature }) {
  const navigate = useNavigate();
  const location = useLocation();
  const copy = LOCKED_FEATURES[feature];
  const headingId = `guest-locked-${feature}`;

  return (
    <section
      aria-labelledby={headingId}
      className="flex h-full w-full overflow-y-auto bg-canvas"
    >
      <div className="m-auto grid w-full max-w-[1040px] grid-cols-1 items-center gap-10 px-6 py-10 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1fr)] lg:gap-14 lg:px-10">
        <div className="animate-fadeIn">
          <p className="text-sm text-content-muted">{copy.name}</p>
          <h1
            id={headingId}
            className="mt-2 max-w-[22ch] text-[26px] font-medium leading-[1.2] tracking-[-0.015em] text-content-strong [text-wrap:balance] sm:text-[30px]"
          >
            {copy.title}
          </h1>
          <p className="mt-4 max-w-[52ch] text-base leading-[1.7] text-content-muted">{copy.body}</p>

          <ul className="mt-6 flex flex-col gap-2.5">
            {copy.points.map((point) => (
              <li key={point} className="flex items-start gap-2.5 text-sm leading-relaxed text-content">
                <Check className="mt-[3px] h-3.5 w-3.5 shrink-0 text-accent-400" strokeWidth={2} aria-hidden />
                {point}
              </li>
            ))}
          </ul>

          <div className="mt-8 flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => navigate('/login', { state: { from: location.pathname } })}
              className="inline-flex h-10 items-center gap-2 rounded-md bg-accent-600 px-4 text-sm font-medium text-ink-950 shadow-sm transition-colors ease-out hover:bg-accent-400 active:bg-accent-700"
            >
              <LogIn className="h-4 w-4" strokeWidth={1.75} aria-hidden />
              Google ile giriş yap
            </button>
            <button
              type="button"
              onClick={() => navigate('/app/chart')}
              className="inline-flex h-10 items-center gap-2 rounded-md px-3 text-sm text-content-muted transition-colors ease-out hover:bg-surface-hover hover:text-content-strong"
            >
              <ArrowLeft className="h-4 w-4" strokeWidth={1.75} aria-hidden />
              Grafiğe dön
            </button>
          </div>

          <p className="mt-5 max-w-[52ch] border-t border-line-subtle pt-4 text-xs leading-relaxed text-content-faint">
            Hesabın yoksa ilk girişte açılır, ayrıca kayıt formu yok. Misafirken eklediğin favoriler hesabına taşınır.
          </p>
        </div>

        <FeaturePreview feature={feature} />
      </div>
    </section>
  );
}

/**
 * Özelliğin silik bir kesiti. Etkileşimli değil (aria-hidden, pointer yok):
 * yalnızca "orada ne var" sorusunu cevaplar. Alt kenar sayfaya doğru söner,
 * bir ekran görüntüsü değil bir pencere gibi okunsun diye.
 */
function FeaturePreview({ feature }: { feature: LockedFeature }) {
  return (
    <div
      aria-hidden
      className="pointer-events-none relative select-none [mask-image:linear-gradient(to_bottom,black_82%,transparent)]"
    >
      <div className="overflow-hidden rounded-xl border border-line bg-surface-raised shadow-lg">
        {feature === 'strategy' && <StrategyPreview />}
        {feature === 'replay' && <ReplayPreviewStrip />}
        {feature === 'journal' && <JournalPreview />}
        {feature === 'scanner' && <ScannerPreview />}
        {feature === 'backtest' && <BacktestPreview />}
      </div>
    </div>
  );
}

function PreviewHeader({ title, meta }: { title: string; meta?: string }) {
  return (
    <div className="flex items-center justify-between border-b border-line-subtle px-4 py-2.5">
      <span className="text-xs text-content">{title}</span>
      {meta && <span className="font-mono text-2xs text-content-faint">{meta}</span>}
    </div>
  );
}

/** Uzunluğu verilen gri bir çubuk: sayının yerini tutar, sayı uydurmaz. */
function Skeleton({ w, tone = 'bg-surface-hover' }: { w: string; tone?: string }) {
  return <span className={`inline-block h-2 rounded-sm ${tone}`} style={{ width: w }} />;
}

function Operand({ children, kind = 'ind' }: { children: ReactNode; kind?: 'ind' | 'price' | 'val' }) {
  const tone =
    kind === 'ind'
      ? 'border-accent-500/25 bg-accent-950 text-accent-200'
      : kind === 'price'
        ? 'border-line-strong bg-surface text-content'
        : 'border-line bg-surface text-content-muted';
  return <span className={`rounded-sm border px-1.5 py-0.5 font-mono text-2xs ${tone}`}>{children}</span>;
}

function RuleRow({ left, op, right, rightKind }: { left: ReactNode; op: string; right: ReactNode; rightKind?: 'ind' | 'price' | 'val' }) {
  return (
    <div className="flex items-center gap-2 py-1">
      {left}
      <span className="w-5 text-center font-mono text-xs text-content-faint">{op}</span>
      <Operand kind={rightKind}>{right}</Operand>
    </div>
  );
}

function GroupLabel({ name, logic }: { name: string; logic: string }) {
  return (
    <div className="mb-1 flex items-center gap-2">
      <span className="text-xs text-content-muted">{name}</span>
      <span className="rounded-sm border border-line px-1 font-mono text-2xs text-content-faint">{logic}</span>
    </div>
  );
}

function StrategyPreview() {
  return (
    <>
      <PreviewHeader title="RSI dönüş + trend filtresi" meta="1d · BTCUSDT" />
      <div className="flex flex-col gap-4 px-4 py-4">
        <div>
          <GroupLabel name="Giriş" logic="AND" />
          <div className="border-l border-line pl-3">
            <RuleRow left={<Operand>RSI(14)</Operand>} op="<" right="30" rightKind="val" />
            <RuleRow left={<Operand kind="price">close</Operand>} op=">" right="EMA(200)" />
          </div>
        </div>
        <div>
          <GroupLabel name="Çıkış" logic="OR" />
          <div className="border-l border-line pl-3">
            <RuleRow left={<Operand>RSI(14)</Operand>} op=">" right="70" rightKind="val" />
            <RuleRow left={<Operand kind="price">close</Operand>} op="<" right="entry − 2×ATR(14)" />
          </div>
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 border-t border-line-subtle pt-3 font-mono text-2xs text-content-faint">
          <span>bar_delay 1</span>
          <span>komisyon 10 bps</span>
          <span>kayma 5 bps</span>
        </div>
      </div>
      <div className="grid grid-cols-4 gap-px border-t border-line-subtle bg-line-subtle">
        {['Getiri', 'Kazanma', 'Maks. düşüş', 'İşlem'].map((label) => (
          <div key={label} className="flex flex-col gap-2 bg-surface-raised px-3 py-3">
            <span className="text-2xs text-content-faint">{label}</span>
            <Skeleton w="60%" />
          </div>
        ))}
      </div>
    </>
  );
}

/**
 * Replay'in özü: imlecin sağı karanlık. Mumlar sabit bir diziden çizilir,
 * gerçek bir fiyat serisi değildir.
 */
const REPLAY_CANDLES: Array<[number, number, number, number]> = [
  // [açılış, kapanış, yüksek, düşük] — 0..100 ölçeğinde, yukarı = yüksek
  [40, 46, 49, 37], [46, 43, 48, 40], [43, 51, 53, 42], [51, 55, 58, 49],
  [55, 50, 57, 47], [50, 47, 52, 44], [47, 54, 56, 46], [54, 60, 63, 52],
  [60, 57, 62, 54], [57, 63, 66, 56], [63, 61, 65, 58], [61, 66, 69, 60],
];
const REPLAY_HIDDEN = 6;

function ReplayPreviewStrip() {
  const w = 18;
  const gap = 8;
  const h = 150;
  const pad = 14;
  // Dikey ölçek mumların kendi aralığına göre: 0..100'e göre çizilince
  // hepsi şeridin ortasında basık bir çizgi gibi kalıyordu.
  const lo = Math.min(...REPLAY_CANDLES.map((c) => c[3]));
  const hi = Math.max(...REPLAY_CANDLES.map((c) => c[2]));
  const y = (v: number) => pad + ((hi - v) / (hi - lo)) * (h - pad * 2);
  const cursorX = REPLAY_CANDLES.length * (w + gap) - gap / 2;
  const total = (REPLAY_CANDLES.length + REPLAY_HIDDEN) * (w + gap);

  return (
    <>
      <PreviewHeader title="Replay · 14 Mart 2023, 09:00" meta="4h · THYAO" />
      <div className="px-4 pt-4">
        <svg viewBox={`0 0 ${total} ${h}`} className="h-auto w-full" fill="none">
          {REPLAY_CANDLES.map(([o, c, hi, lo], i) => {
            const x = i * (w + gap);
            const up = c >= o;
            return (
              <g key={i} className={up ? 'text-profit-500' : 'text-loss-500'}>
                <line x1={x + w / 2} x2={x + w / 2} y1={y(hi)} y2={y(lo)} stroke="currentColor" strokeWidth={1.5} />
                <rect
                  x={x}
                  y={y(Math.max(o, c))}
                  width={w}
                  height={Math.max(2, Math.abs(y(o) - y(c)))}
                  rx={2}
                  fill="currentColor"
                />
              </g>
            );
          })}
          {Array.from({ length: REPLAY_HIDDEN }).map((_, i) => {
            const x = (REPLAY_CANDLES.length + i) * (w + gap);
            return (
              <rect
                key={i}
                x={x}
                y={28}
                width={w}
                height={h - 56}
                rx={2}
                className="text-line"
                stroke="currentColor"
                strokeDasharray="3 4"
              />
            );
          })}
          <line x1={cursorX} x2={cursorX} y1={4} y2={h - 4} className="text-accent-400" stroke="currentColor" strokeWidth={1.5} />
        </svg>
      </div>
      <div className="flex items-center justify-between gap-3 border-t border-line-subtle px-4 py-3">
        <div className="flex items-center gap-1.5 text-content-muted">
          <span className="flex h-7 w-7 items-center justify-center rounded-md bg-surface-hover">
            <Pause className="h-3.5 w-3.5" strokeWidth={1.75} />
          </span>
          <span className="flex h-7 w-7 items-center justify-center rounded-md border border-line">
            <StepForward className="h-3.5 w-3.5" strokeWidth={1.75} />
          </span>
          <span className="flex h-7 w-7 items-center justify-center rounded-md border border-line">
            <SkipForward className="h-3.5 w-3.5" strokeWidth={1.75} />
          </span>
          <span className="ml-1 font-mono text-2xs text-content-faint">1×</span>
        </div>
        <span className="text-2xs text-content-faint">Sonraki mumlar sen ilerletene kadar kapalı</span>
      </div>
    </>
  );
}

function SideTag({ side }: { side: 'LONG' | 'SHORT' }) {
  return (
    <span
      className={`rounded-sm px-1.5 py-0.5 font-mono text-2xs ${
        side === 'LONG' ? 'bg-profit-950 text-profit-300' : 'bg-loss-950 text-loss-300'
      }`}
    >
      {side}
    </span>
  );
}

function JournalPreview() {
  const rows: Array<{ sym: string; side: 'LONG' | 'SHORT' }> = [
    { sym: 'AAPL', side: 'LONG' },
    { sym: 'BTCUSDT', side: 'SHORT' },
    { sym: 'THYAO', side: 'LONG' },
    { sym: 'EUR/USD', side: 'LONG' },
  ];
  return (
    <>
      <PreviewHeader title="Oturum · manuel ↔ strateji" meta="aynı rapor" />
      <table className="w-full text-left">
        <thead>
          <tr className="border-b border-line-subtle text-2xs text-content-faint">
            <th className="px-4 py-2 font-normal">Sembol</th>
            <th className="px-2 py-2 font-normal">Yön</th>
            <th className="px-2 py-2 font-normal">Giriş</th>
            <th className="px-2 py-2 font-normal">Çıkış</th>
            <th className="px-4 py-2 text-right font-normal">PnL</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.sym} className="border-b border-line-subtle last:border-0">
              <td className="px-4 py-2.5 font-mono text-xs text-content">{r.sym}</td>
              <td className="px-2 py-2.5"><SideTag side={r.side} /></td>
              <td className="px-2 py-2.5"><Skeleton w="44px" /></td>
              <td className="px-2 py-2.5"><Skeleton w="44px" /></td>
              <td className="px-4 py-2.5 text-right"><Skeleton w="36px" /></td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="grid grid-cols-2 gap-px border-t border-line-subtle bg-line-subtle">
        {['Manuel', 'Strateji'].map((label) => (
          <div key={label} className="flex flex-col gap-2 bg-surface-raised px-4 py-3">
            <span className="text-2xs text-content-faint">{label}</span>
            <Skeleton w="50%" />
          </div>
        ))}
      </div>
    </>
  );
}

function ScannerPreview() {
  const rows = ['BTCUSDT', 'AAPL', 'NVDA', 'THYAO', 'GARAN', 'EUR/USD'];
  return (
    <>
      <PreviewHeader title="Toplu tarama · Favoriler" meta="6 sembol" />
      <ul>
        {rows.map((sym, i) => (
          <li key={sym} className="flex items-center justify-between border-b border-line-subtle px-4 py-2.5 last:border-0">
            <span className="font-mono text-xs text-content">{sym}</span>
            <span className="flex items-center gap-3">
              <Skeleton w="40px" />
              {i % 3 === 0 ? <SideTag side="LONG" /> : <span className="w-[42px] text-center text-2xs text-content-faint">—</span>}
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}

function BacktestPreview() {
  return (
    <>
      <PreviewHeader title="Özkaynak eğrisi" meta="al-tut ile" />
      <div className="px-4 py-4">
        <svg viewBox="0 0 320 140" className="h-auto w-full" fill="none">
          {[35, 70, 105].map((gy) => (
            <line key={gy} x1={0} x2={320} y1={gy} y2={gy} className="text-line-subtle" stroke="currentColor" />
          ))}
          <path
            d="M0 110 C30 104 48 112 70 96 S110 88 130 92 S170 70 196 74 S238 52 262 58 S300 36 320 30"
            className="text-accent-400"
            stroke="currentColor"
            strokeWidth={2}
          />
          <path
            d="M0 110 C40 108 70 100 100 102 S160 92 190 96 S250 84 320 78"
            className="text-content-faint"
            stroke="currentColor"
            strokeWidth={1.25}
            strokeDasharray="4 4"
          />
        </svg>
      </div>
      <div className="grid grid-cols-3 gap-px border-t border-line-subtle bg-line-subtle">
        {['Getiri', 'Maks. düşüş', 'İşlem'].map((label) => (
          <div key={label} className="flex flex-col gap-2 bg-surface-raised px-3 py-3">
            <span className="text-2xs text-content-faint">{label}</span>
            <Skeleton w="55%" />
          </div>
        ))}
      </div>
    </>
  );
}
