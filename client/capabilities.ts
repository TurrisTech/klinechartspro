import { apiGet } from './config'

// `GET /capabilities` — what this server supports, so the client degrades instead of
// probing for 400s. The `Capabilities` model in wdashboard-server's schemas.py.

// The features this client reads: each is one the server advertises only where it can serve
// it. A feature every server advertises unconditionally is not read -- the client assumes it
// (2026-11-28: getbars.columns, levels.intervals, stream.ping, stream.backfill,
// scopedIntervals, indicators.resolve, plugins.signals, asof, sim, notifications,
// notification_raise, notification_channels and watch stopped being checked).
export type Feature =
  // Server-computed indicators (wdashboard-server services/indicators). Unconditional on the
  // server, but the registry rows name it as the feature their entry needs, so it is read.
  | 'indicators'
  // WS /stream `subscribe {plugin, variant, vendor, symbol, interval}` -- a plugin's points
  // pushed as the research feed writes them (wdashboard-server services/framerelay.py). The
  // `live` flag in GET /plugins says which plugins have such a channel. Absent, a stored
  // indicator's points change only on a reload or a range change.
  | 'plugins.live'
  // GET /plugins/arev/values — AREV research predictions (wdashboard-server services/arev.py).
  // The client only registers its AREV templates and picker entries when advertised.
  | 'arev'
  // GET /plugins/arev21_outlier/values — arev21's p against adaptive lines, computed per read
  // (wdashboard-server services/arev21outlier.py). The registry rows gate on it by name; the
  // client's own outlier MTF overlays (client/mtf/overlays.ts) gate on it here.
  | 'arev21_outlier'
  // GET /mtf/graph — a signal family on several timeframes at once, its signal graph and entry
  // stars, built and cached on the server (wdashboard-server services/mtfgraph.py, 0.56.0). Every
  // multi-timeframe overlay (client/mtf/) and the alert manager's graph-entry operand read it and
  // nothing else; absent the overlays are not offered.
  | 'mtf_graph'
  // GET /plugins/krev/values — krev01 k-NN reversal votes (wdashboard-server services/krev.py).
  // The client only registers its KREV template and picker entry when advertised.
  | 'krev'
  // GET /plugins/mtf01/values — the mtf01 multi-timeframe cascade (wdashboard-server
  // services/mtf01.py): the arrows in `points`, the trades they produced in the `trades`
  // array. The client registers its MTF01 template only when advertised.
  | 'strategy'
  // GET /levels2 — support/resistance zones (wdashboard-server services/levels2.py),
  // served from the file store. The client only mounts the Zones layer when advertised.
  | 'levels2'
  // GET /plugins/books/values — OANDA order/position book snapshots read from the
  // Parquet book store (wdashboard-server services/books.py). The client registers its
  // BOOK templates and picker entries only when advertised.
  | 'books'
  // GET /plugins/books_dev/values — the same wire over the DEV (practice-account) book store,
  // advertised where the server sets BOOKS_DEV_S3_* (prod). Registers the "dev data" BOOKDEV
  // templates, so they never masquerade as this environment's own books.
  | 'books_dev'
  // POST /auth/login, /auth/logout, GET /auth/session: the dashboard login, on dev and prod.
  // Where advertised the server requires the session on every route but /capabilities and
  // the login's own two (a bearer on HTTP, an auth frame first on WS /stream), and the client
  // shows its sign-in form. A server that doesn't advertise it serves everyone and gets no
  // form, rather than one nothing could ever satisfy.
  | 'auth'
  // GET/PUT /preferences — wherever 'auth' is (it needs the session).
  | 'preferences'

export interface CapabilityLimits {
  maxBarsPerRequest: number
  maxBatchRequests: number
  maxBackfillBarCount: number
  // Distinct BAR keys one connection may hold.
  maxSubscriptionsPerConnection: number
  // Distinct indicator series and live plugin subscriptions one connection may hold. Stated
  // by servers from 0.67.0; read them through `indicatorSubscriptionLimit` and
  // `pluginSubscriptionLimit`, which know what an older server's silence means.
  maxIndicatorSubscriptionsPerConnection?: number
  maxPluginSubscriptionsPerConnection?: number
}

export interface LevelsCoverage {
  vendor: string
  symbol: string
  intervals: string[]
  computedThrough: number
}

export interface PluginInfo {
  id: string
  kind: 'points' | 'series' | 'entities'
  feature: string | null
  available: boolean
}

export interface Capabilities {
  version: string
  serverTime: number
  intervals: string[]
  /** Every feature the server advertises, including the ones this client no longer reads. */
  features: string[]
  limits: CapabilityLimits
  levels: LevelsCoverage[]
  /** The mounted indicator plugins; absent on a server without the host. */
  plugins?: PluginInfo[]
  /** Absent on servers older than the levels2 route — read through levels2CoverageFor,
   * which treats missing as empty. */
  levels2?: LevelsCoverage[]
  /** Per vendor, the intervals that are physically stored and therefore tiled. Absent on a
   * server that does not advertise `baseIntervals`; read through `baseIntervalsFor`, which
   * falls back to the shape every vendor had before the field existed. */
  baseIntervals?: Record<string, string[]>
  /** Interval code -> the `vendor:SYMBOL` instruments it is offered for. A code named here is
   * offered ONLY for those (an empty list: for none); a code not named, for every instrument.
   * Read through `offeredIntervalCodes`. */
  scopedIntervals?: Record<string, string[]>
}

/** The stored (tiled) intervals for one vendor, from the server.
 *
 * The client does NOT keep this list. It differs per vendor -- schwab stores 30m and no 1h
 * where oanda stores 1h and no 30m -- so a hardcoded set folds one vendor from a tile tree
 * the other does not have, which is exactly what made schwab's 1h and 4h fall back to the
 * API: the client concluded 1h was tiled itself and asked for a tree that does not exist.
 *
 * The fallback is oanda's shape, which is what every vendor was assumed to be before the
 * server advertised anything, so an older server behaves exactly as it did. */
export function baseIntervalsFor(vendor: string): string[] {
  return advertisedBaseIntervals(vendor) ?? ['5s', '1m', '1h', '1D', '1M']
}

/** The tiled intervals for one vendor exactly as the server states them, or null where it
 * states none (a server older than `baseIntervals`, or discovery failed). No fallback, unlike
 * `baseIntervalsFor`: this answers "can this interval have tiles of its own?", and only the
 * server may answer no -- a guessed list would skip a tree that exists. */
export function advertisedBaseIntervals(vendor: string): string[] | null {
  const advertised = capabilities().baseIntervals?.[vendor]
  return advertised && advertised.length > 0 ? advertised : null
}

/** The live plugin subscriptions a server before 0.67.0 holds a connection to without saying
 * so (its `framerelay.MAX_LIVE_SUBSCRIPTIONS`). */
const UNSTATED_PLUGIN_SUBSCRIPTION_LIMIT = 64

/** How many distinct indicator series the server lets one connection hold. Unbounded from a
 * server before 0.67.0: it states no number because it enforces none, and a client-only limit
 * there refuses a wall's last indicators for nothing. */
export function indicatorSubscriptionLimit(limits: CapabilityLimits = capabilities().limits): number {
  return limits.maxIndicatorSubscriptionsPerConnection ?? Number.POSITIVE_INFINITY
}

/** How many live plugin subscriptions the server lets one connection hold. */
export function pluginSubscriptionLimit(limits: CapabilityLimits = capabilities().limits): number {
  return limits.maxPluginSubscriptionsPerConnection ?? UNSTATED_PLUGIN_SUBSCRIPTION_LIMIT
}

// Used when /capabilities is unreachable. Deliberately the conservative reading of the
// contract rather than a guess at a richer server: the documented defaults, and the
// interval set the OHLCV app assigns colors to. A client that renders a degraded-but-
// working chart beats one that refuses to start because discovery failed.
const FALLBACK: Capabilities = {
  version: 'unknown',
  serverTime: 0,
  intervals: [
    '1m',
    '3m',
    '5m',
    '15m',
    '20m',
    '30m',
    '1h',
    '2h',
    '4h',
    '8h',
    '1D',
    '3D',
    '1W',
    '2W',
    '1M',
    '3M',
    '12M',
    '1Y'
  ],
  features: [],
  limits: {
    maxBarsPerRequest: 5000,
    maxBatchRequests: 12,
    maxBackfillBarCount: 500,
    maxSubscriptionsPerConnection: 32,
    maxIndicatorSubscriptionsPerConnection: 256,
    maxPluginSubscriptionsPerConnection: 64
  },
  levels: [],
  plugins: [],
  levels2: []
}

let cached: Capabilities = FALLBACK
let inflight: Promise<Capabilities> | null = null

// Resolved once at boot and then read synchronously off `capabilities()`. Never rejects —
// discovery failing must not take the chart down with it.
export function loadCapabilities(): Promise<Capabilities> {
  if (inflight) return inflight
  inflight = apiGet<Capabilities>('/capabilities')
    .then((value) => {
      // An empty 200 decodes to null: no document, so the defaults below.
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('/capabilities answered no capabilities document')
      }
      cached = value
      return value
    })
    .catch((err: unknown) => {
      console.warn('[capabilities] discovery failed, using conservative defaults', err)
      return FALLBACK
    })
  return inflight
}

export function capabilities(): Capabilities {
  return cached
}

export function hasFeature(feature: Feature): boolean {
  return cached.features.includes(feature)
}

// Whether the server advertises computed price levels for this instrument.
export function levelsCoverageFor(vendor: string, symbol: string): LevelsCoverage | undefined {
  return cached.levels.find(
    (entry) =>
      entry.vendor.toLowerCase() === vendor.toLowerCase() &&
      entry.symbol.toUpperCase() === symbol.toUpperCase()
  )
}

// Whether the server advertises stored levels2 zone documents for this instrument.
export function levels2CoverageFor(vendor: string, symbol: string): LevelsCoverage | undefined {
  return (cached.levels2 ?? []).find(
    (entry) =>
      entry.vendor.toLowerCase() === vendor.toLowerCase() &&
      entry.symbol.toUpperCase() === symbol.toUpperCase()
  )
}
