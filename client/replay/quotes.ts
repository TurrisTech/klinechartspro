import { BarCache, type BarSource, type ReplayBar } from '../bars/cache'
import type { Quote } from '../sim/engine'
import { toBidAsk } from '../sim/bidask'
import type { CandleGrid } from '../time/timeframes'
import { nominalMs } from '../time/intervals'
import { pairCurrencies } from '../trading/metrics'
import { instrumentKey, splitInstrumentKey } from '../instrumentkey'

// Where a replay's quotes come from, read off stored bars with nothing from after the instant they
// are for: the walked instrument's last closed bar (`lastClosedBar`, what a seek lands on), and the
// pair that converts its P&L into the account currency (`JoiningRate`).
//
// THE JOINING PAIR. The fill engine books P&L in the account currency at `Engine.rate`, which needs
// a quote joining the instrument's quote currency to the account's. An instrument quoted in the
// account currency, or with the account currency as its base, brings its own; a CROSS -- EURGBP in a
// USD account, EURJPY in one -- does not, and the replay walks one instrument. So for a cross the
// session puts the joining pair's quote into the engine wherever the engine can close a trade or
// work out equity: before each bar the walk hands it, where a seek lands, where any advance lands,
// and when a replay is opened. The quote is that pair's last bar to have CLOSED by the instant (its
// close as bid and ask, the mid on both where the store has no quotes), so a conversion never knows
// a price from after the trade it converts.
//
// It costs nothing for an instrument that is not a cross, and for a cross it reads the way the walk
// reads: lazily, a page at a time, at the interval of the bar the walk is handing over (`ClosedBars`)
// -- a skim's daily candle asks for the pair's daily candles, never a month of its minutes.

/** How far back `lastClosedBar` looks for the last closed bar, before widening. */
const QUOTE_PROBE_BARS = 50

/** How many probes `lastClosedBar` makes at most: within a session the span widens eightfold, and a
 * session with nothing in it hands over to the one before -- a day at a 5s base is four probes. */
const QUOTE_PROBE_ATTEMPTS = 12

/** How much a joining pair's run reads at once, in bars of its interval: the walk's page
 * (walk.ts WALK_CHUNK_BARS). An instant more than a page past the run starts a new one there
 * rather than reading everything between. */
const PAGE_BARS = 4000

/**
 * The last bar of `symbol` at `interval` that had closed at or before `at`. Looked for one session
 * at a time, on the instrument's own schedule: back from `at` (or the close of the session it falls
 * after, when the market is shut), widening, but never into the closed window before the session --
 * a session with no bar closed by then hands over to the close of the one before. Widened by time
 * alone, the probe walked back through the weekend a page at a time: a Step from Saturday stops on
 * Sunday's first 5s close, and at a 5s base the fifth probe read ~12 days of 5s bars to find
 * Friday's last one (prod EURGBP, 63 reads, 12-20 s before the cursor moved).
 */
export async function lastClosedBar(source: BarSource, symbol: string, interval: string, grid: CandleGrid, at: number): Promise<ReplayBar | null> {
  const first = QUOTE_PROBE_BARS * nominalMs(interval)
  // The close of the session in force just before `t` (the 1D candle containing it): `t` or later
  // while a session runs on through it, the last close before it when the market is shut.
  const sessionCloseBefore = (t: number): number => grid.end('1D', grid.start('1D', t - 1))
  let edge = Math.min(at, sessionCloseBefore(at))
  let span = first
  for (let attempt = 0; attempt < QUOTE_PROBE_ATTEMPTS; attempt++) {
    const open = grid.start('1D', edge - 1)
    const from = Math.max(edge - span, open)
    const probe = new BarCache(source, symbol, interval, grid, 'all')
    probe.seek(from)
    await probe.ensure(edge)
    const last = probe
      .slice(from, edge)
      .filter((b) => b.end <= at)
      .at(-1)
    if (last) return last
    if (from > open) span *= 8
    else {
      edge = sessionCloseBefore(open)
      span = first
    }
  }
  return null
}

/** The pairs that could join `symbol`'s quote currency to `account`, the order they are tried in:
 * QUOTE+ACCOUNT, then ACCOUNT+QUOTE -- GBPUSD for EURGBP in a USD account, USDJPY for EURJPY -- on
 * the same vendor and spelt as this client spells a currency pair (`oanda:GBPUSD`). Empty when the
 * instrument needs none: quoted in the account currency, with the account currency as its base, or
 * naming no currency at all (an equity, which the engine books as it is). */
export function joiningPairs(symbol: string, account: string): string[] {
  const pair = pairCurrencies(symbol)
  if (!pair || pair.quote === account || pair.base === account) return []
  const { vendor } = splitInstrumentKey(symbol)
  return [instrumentKey(vendor, `${pair.quote}${account}`), instrumentKey(vendor, `${account}${pair.quote}`)]
}

interface JoiningRateOptions {
  source: BarSource
  /** The instrument walked, `vendor:TICKER`. */
  symbol: string
  /** The account's currency. */
  currency: string
  /** Where a joining pair has no bar at the interval asked -- one the store does not keep for it
   * (5s) -- the interval asked instead: one a store holding the pair at all is sure to keep (the
   * coarsest the walked instrument has stored, a day at most). */
  probeInterval: string
  /** A joining pair's candle schedule; null when it has none, which leaves it out. */
  grid: (symbol: string) => Promise<CandleGrid | null>
}

/** The quote that converts a cross's P&L into the account currency, at any instant, read from the
 * joining pair's stored bars (see the top of this file). One per replay session. */
export class JoiningRate {
  /** The pairs tried, direct first; empty when the instrument is not a cross. */
  readonly candidates: readonly string[]
  /** The pair the store holds, and its schedule -- found at the first ask; null when it holds
   * neither, which leaves the rate absent for the session. */
  private picked: Promise<{ symbol: string; grid: CandleGrid } | null> | null = null
  /** One run of bars per interval asked at. */
  private readonly runs = new Map<string, ClosedBars>()
  /** Intervals the pair turned out to have no bars at: asked at the probe interval straight away. */
  private readonly missing = new Set<string>()
  /** A read failed: no more asking until `retry`, so a store that is down costs one failure per
   * advance rather than one per bar. */
  private failed = false

  constructor(private readonly opts: JoiningRateOptions) {
    this.candidates = joiningPairs(opts.symbol, opts.currency)
  }

  /** The joining pair's quote as of `at`: its last `interval` bar to have closed by then -- or, where
   * the store has none at that interval, its last at the probe interval. Null for an instrument that
   * is not a cross, a pair the store does not hold, and a read that failed (said once, on the
   * console). */
  async quoteAt(at: number, interval: string): Promise<Quote | null> {
    if (this.candidates.length === 0 || this.failed) return null
    try {
      const pair = await this.pick(at, interval)
      if (!pair) return null
      let bar: ReplayBar | null = null
      if (!this.missing.has(interval)) {
        const run = this.run(pair, interval)
        bar = await run.closedBy(at)
        if (!bar && run.empty) this.missing.add(interval)
      }
      if (!bar && interval !== this.opts.probeInterval) bar = await this.run(pair, this.opts.probeInterval).closedBy(at)
      if (!bar) return null
      const sides = toBidAsk(bar, pair.symbol)
      return { symbol: pair.symbol, time: bar.end, bid: sides.bidClose, ask: sides.askClose }
    } catch (err) {
      console.warn(`[replay] could not read the ${this.candidates.join(' or ')} rate; P&L stays unconverted until the next advance`, err)
      this.failed = true
      return null
    }
  }

  /** After a failed read, ask again: called as each advance starts. */
  retry(): void {
    this.failed = false
  }

  /** The first candidate the store holds a bar of, closed by `at`, at `interval` or the probe
   * interval -- asked once, at the first `quoteAt`. */
  private pick(at: number, interval: string): Promise<{ symbol: string; grid: CandleGrid } | null> {
    if (!this.picked) {
      const { source, probeInterval, grid } = this.opts
      const held = async (symbol: string, onGrid: CandleGrid): Promise<boolean> => {
        if (await lastClosedBar(source, symbol, interval, onGrid, at)) return true
        return interval !== probeInterval && (await lastClosedBar(source, symbol, probeInterval, onGrid, at)) !== null
      }
      const picking = (async () => {
        for (const symbol of this.candidates) {
          const onGrid = await grid(symbol)
          if (onGrid && (await held(symbol, onGrid))) return { symbol, grid: onGrid }
        }
        return null
      })()
      // A failed probe is no answer: the next ask (after `retry`) probes again.
      picking.catch(() => {
        if (this.picked === picking) this.picked = null
      })
      this.picked = picking
    }
    return this.picked
  }

  private run(pair: { symbol: string; grid: CandleGrid }, interval: string): ClosedBars {
    let run = this.runs.get(interval)
    if (!run) {
      run = new ClosedBars(this.opts.source, pair.symbol, interval, pair.grid)
      this.runs.set(interval, run)
    }
    return run
  }
}

/** The last bar of one instrument and interval to have closed by an instant, for instants that
 * move forward, as a walk's do: a page of bars is held from the last one closed and stepped
 * through; an instant before the last one asked about, or more than a page past what is held,
 * starts again there. */
class ClosedBars {
  /** Bars held, oldest first: every stored bar opening in `[last.end, reach)` (or from where the run
   * started), of which `bars[next..]` have not closed by any instant asked about yet. */
  private bars: ReplayBar[] = []
  private next = 0
  private reach: number | null = null
  /** The newest bar closed by the latest instant asked about. */
  private last: ReplayBar | null = null
  /** The latest instant asked about. */
  private asked = Number.NEGATIVE_INFINITY

  constructor(
    private readonly source: BarSource,
    private readonly symbol: string,
    private readonly interval: string,
    private readonly grid: CandleGrid
  ) {}

  /** Nothing found yet: no bar closed by any instant asked about, and none ahead. */
  get empty(): boolean {
    return this.last === null && this.bars.length === 0
  }

  async closedBy(at: number): Promise<ReplayBar | null> {
    const page = PAGE_BARS * nominalMs(this.interval)
    if (this.reach === null || at < this.asked || at - this.reach > page) await this.start(at, page)
    else if (at > this.reach) await this.extend(Math.max(at, this.reach + page))
    this.asked = at
    while (this.next < this.bars.length && this.bars[this.next].end <= at) this.last = this.bars[this.next++]
    // Let go of what has been stepped past, now and then, so a long walk does not hold it all.
    if (this.next > PAGE_BARS) {
      this.bars = this.bars.slice(this.next)
      this.next = 0
    }
    return this.last
  }

  /** A new run at `at`: the last bar closed by then (probed back across a weekend if need be), and
   * a page on from where it closed. */
  private async start(at: number, page: number): Promise<void> {
    this.last = await lastClosedBar(this.source, this.symbol, this.interval, this.grid, at)
    const from = this.last?.end ?? at
    this.bars = []
    this.next = 0
    this.reach = from
    await this.extend(Math.max(at, from + page))
  }

  /** Read on, contiguously, until `until`. */
  private async extend(until: number): Promise<void> {
    const from = this.reach as number
    const fetched = await this.source.fetch(this.symbol, this.interval, from, until, 'all', this.grid)
    const newest = this.bars.at(-1)?.open ?? this.last?.open ?? Number.NEGATIVE_INFINITY
    for (const bar of fetched) if (bar.open > newest) this.bars.push(bar)
    this.reach = until
  }
}
