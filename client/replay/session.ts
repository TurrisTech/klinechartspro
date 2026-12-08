import { OhlcvApiError } from '../config'
import type { LocalWatchState } from '../watch/local'
import type { OrderPatch, OrderRequest, SimEvent, SimSnapshot, TradePatch } from '../trading/api'
import type { SessionListener, TradingSession } from '../trading/session'
import { BarCache, type BarSource, type ReplayBar } from '../bars/cache'
import type { ReplayAlertBook } from './alerts'
import { type AdvanceRequest, type AlertOccurrence, type StopReason, canFill, onBaseBoundary, planAdvance, targetOf } from './clock'
import { type Engine, SimError } from '../sim/engine'
import { toBidAsk } from '../sim/bidask'
import { blocked, type FollowBlockers, type FollowNotice, type FollowResolution, type FollowTarget, followBase, movedState } from './follow'
import { type AdvanceSetting, type ReplayState, serialize } from './persist'
import { snapshotOf } from './sessions'
import type { CandleGrid } from '../time/timeframes'
import { type BaseCheck, nominalMs, sortByLength, validateBase } from '../time/intervals'
import { JoiningRate, joiningPairs, lastClosedBar } from './quotes'
import { type ObserverStop, ReplayWalker, summaryIntervals, type WalkObserver, type WalkState } from './walk'
import { tickerOf } from '../instrumentkey'

/** Least time between two reports of how far a walk has got, in ms. Four a second is as fast as
 * anyone reads a date; a report at every yield (walk.ts WALK_YIELD_MS) would be twenty. */
export const WALK_PROGRESS_MS = 250

// GLUE. `ReplayTradingSession` implements `TradingSession` (the seam the whole trading UI
// acts through) over the client-side engine and the bar caches, and is the
// `ReplayController` the control strip drives. It owns the clock: nothing else moves the
// cursor, and every read the chart makes is clamped to it (by the caller, through
// config.ts's read clock, in `onAdvanced`). An advance plans its stop here and walks there
// through ./walk.ts -- which moves the cursor bar by bar on the session's behalf -- or seeks.

export interface AdvanceResult {
  from: number
  to: number
  /** What was asked for: a Step's `interval` × `multiple`, or Next alert's run to the end. */
  request: AdvanceRequest
  reason: StopReason
  /** The alert a Next alert run stopped at; null for any other reason. */
  alert: AlertOccurrence | null
  events: SimEvent[]
  /** Base bars consumed by the engine during this advance. */
  bars: ReplayBar[]
  /** False when the advance seeked instead of walking (nothing could fill), so `bars` is
   * empty by design rather than because the span held none. */
  walked: boolean
  /** What the observer raised on the bar a `watch` stop landed on. Empty for any other
   * reason. */
  observed: ObserverStop[]
  /** What a run to the end of the data was looking for -- Next alert's alerts, or Run to
   * price's watches -- which is what a `none` stop found none of. Null for a Step or a Go to. */
  seeking: 'alerts' | 'watches' | null
  /** Which read failed, for an `error` stop: the bars the walk was reading (it stopped on the
   * last whole bar it had), or Next alert's search (it did not move). Absent otherwise. */
  failed?: 'bars' | 'alerts'
}

/** Something that wants to see the walk as it happens: the walk's half (./walk.ts
 * `WalkObserver` -- `needsBars`, `onBar`, `quietOver`) and what the session asks besides. A price
 * watch on a replay wall is one (`client/replay/watches.ts`). The session knows there is an
 * observer, and nothing about what it does with a bar. */
export interface ReplayObserver extends WalkObserver {
  /** How many armed things could stop a Next alert run besides the alerts -- what lets that
   * button work with only price watches armed. */
  armedStops(): number
  /** The cursor moved without a walk — nothing between was examined. */
  seeked(): void
  /** Whatever this observer keeps in the replay's state blob. */
  toState(): LocalWatchState[]
  /** Put back what `toState` returned: a run that found nothing is taken back. */
  restoreState?(rows: readonly LocalWatchState[]): void
}

export interface ReplayController {
  readonly cursor: number
  readonly base: string
  readonly advance: AdvanceSetting
  readonly pauseOnFill: boolean
  readonly busy: boolean
  /** Where the running advance started; null when idle. It is what the chart shows until the
   * advance lands: during a walk `cursor` moves bar by bar, far ahead of the panes, so the
   * title bar's clock reads this instead. */
  readonly advanceFrom: number | null
  /** How far the running advance's walk has got: the close of the last whole base bar it
   * consumed, which is also the earliest a Stop could leave the cursor. Null when idle, and
   * throughout an advance that seeks. The walk's reach, NOT the chart's position -- nothing is
   * drawn there until the advance stops. Reported at most every WALK_PROGRESS_MS. */
  readonly walkedTo: number | null
  /** How far a Next alert search has looked ahead: the bar closes it has checked, NOT the
   * chart's position -- nothing moves until it finds one. Null when no search is running.
   * Reported with the walk's progress (`'walk'` change). */
  readonly searchedTo: number | null
  readonly lastStop: AdvanceResult | null
  /** The client alerts Next alert can stop at: every enabled one, on any instrument. */
  readonly alertCount: number
  /** Armed stops besides the alerts (price watches): Next alert stops at those too. */
  readonly armedStops: number
  /** What can fill on the walked instrument -- resting orders, and open trades' stop loss or take
   * profit: Next alert stops where one does, too. */
  readonly workingStops: number
  /** Milestones ("notify at") not yet reached on the instrument's open trades: each ends a run
   * to the next event where a price reaches it. Optional for a controller without trading. */
  readonly pendingMilestones?: number
  readonly storedIntervals: readonly string[]
  readonly intervalsInUse: readonly string[]
  readonly symbol: string
  /** The instrument's candle schedule: where its candles open and close, and the zone its
   * clock reads in (the controls show the cursor on it, as its chart does). */
  readonly grid: CandleGrid
  /** Where the session started, and its account as of now -- what the Results panel scores. */
  readonly startedAt: number
  readonly snapshot: SimSnapshot
  /** Every change to the account (an advance, an order, a close). */
  subscribe(listener: SessionListener): () => void
  setBase(base: string): BaseCheck
  setAdvance(setting: AdvanceSetting): void
  setPauseOnFill(on: boolean): void
  /** Advance by the current advance setting. */
  step(): Promise<AdvanceResult | null>
  advanceBy(request: AdvanceRequest): Promise<AdvanceResult | null>
  /** Advance to where the next enabled alert triggers -- stopping sooner for a firing price
   * watch or a fill pause, as every advance does. Does not move when nothing would stop it. */
  nextAlert(): Promise<AdvanceResult | null>
  /** Advance to `at` -- or to the close of the base candle it falls inside, never mid-candle --
   * stopping sooner for a fill pause or a firing price watch, as a Step does. Null when `at` is
   * not after the cursor (a replay cannot step back). */
  goTo(at: number): Promise<AdvanceResult | null>
  /** Run on until a price watch fires (or a fill pauses it), however far that is -- and do not
   * move at all when none would fire before the end of the data and nothing could fill. */
  runToWatch(): Promise<AdvanceResult | null>
  /** Ask the running advance to stop at its next natural place. No-op when idle. */
  cancel(): void
  /** Play started (true) or ended (false). The account is `moving` for the whole of a play, the
   * waits between its steps included, so the trading surfaces stay greyed rather than flickering
   * twice a second. Optional for a controller without trading. */
  setPlaying?(on: boolean): void
  /** A cancel has been asked for and the advance has not stopped yet. */
  readonly cancelling: boolean
  /** `listener` runs on every change the controls should show. `'walk'` says only `walkedTo`
   * moved -- a progress report, several a second through a long walk -- so a listener can
   * update that one line instead of rebuilding everything, the Stop button included. */
  onControlChange(listener: (change?: 'walk') => void): () => void
  /** Persist now (a star/arm change). */
  persist(): void
  /** The instrument the active pane moved to that the replay has not followed -- yet, or because
   * it cannot -- with why; null while the chart and the replay agree (follow.ts). */
  readonly followNotice: FollowNotice | null
  /** What keeps the replay on its instrument as of now: the open trades, pending orders and armed
   * price watches on it. Read live, so a notice follows a trade closed or an order cancelled. */
  readonly followBlockers: FollowBlockers
  /** Follow the instrument the notice names -- the retry once whatever kept the replay is gone. */
  follow(): Promise<FollowOutcome>
  /** Keep walking this instrument, and drop the notice. */
  dismissFollow(): void
  /** Why the replay is not being saved, or null while it is: the last save failed (it is tried
   * again at the next change), or another tab saved it (`conflict`: nothing more is saved here,
   * and the page has to be reloaded). Optional for a controller that saves nothing. */
  readonly saveProblem?: SaveProblem | null
}

export interface SaveProblem {
  kind: 'failed' | 'conflict'
  /** What the controls say, in words. */
  message: string
}

/** How a follow ended: the blob moved and the wall told to rebuild (`followed`); kept on the
 * walked instrument by something open on it (`blocked`) or by the instrument followed
 * (`refused`: no market hours, nothing stored, nothing that fits the panes, a failed save); or
 * withdrawn before it was made (`withdrawn`: the pane went back, or the notice was dismissed). */
export type FollowOutcome = 'followed' | 'blocked' | 'refused' | 'withdrawn'

interface ReplaySessionOptions {
  id: string
  name: string
  createdAt: number
  vendor: string
  /** The engine's instrument key, `vendor:TICKER`. */
  symbol: string
  /** That instrument's candle schedule, from its resolved market hours. Every step, every
   * floor and every bar the session reads is on it. */
  grid: CandleGrid
  cursor: number
  startedAt: number
  base: string
  advance: AdvanceSetting
  pauseOnFill: boolean
  storedIntervals: readonly string[]
  engine: Engine
  barSource: BarSource
  /** The end of the available data: what Next alert advances to at most. */
  dataEnd: () => number
  save: (state: ReplayState) => Promise<void>
  onAdvanced: (result: AdvanceResult) => Promise<void> | void
  /** Fed every base bar the walk consumes, and asked whether the walk is needed at all. */
  observer?: ReplayObserver
  /** Where the client alerts next trigger: what Next alert runs to. */
  alerts?: ReplayAlertBook
  /** Whether an instant is in the viewer's quiet hours (quiet.ts). A trade's "Notify at" reached
   * then is an alert silenced: the engine records it reached, but the run does not hear it
   * (`heard`). Absent: nothing is silenced. */
  silenced?: (at: number) => boolean
  /** Told where a Next alert press would land, once the look-ahead has found it and while no
   * advance is running: the instant the cursor -- and the read clock -- will stand at. For the
   * wall to have the server compute ahead what its panes will read there (client/replay/index.ts,
   * `PluginHost.warmAhead`). Told again after every advance that leaves the landing where it was;
   * whoever listens keeps it to one warm-up per landing. */
  warmLanding?: (at: number) => void
  /** The blob for the instrument followed has been written (`follow`): rebuild the wall from it,
   * as a reload would. Nothing of this session is used after it. */
  onFollowed?: (state: ReplayState) => void
  /** Another instrument's candle schedule -- the pair a cross's P&L is converted by (quotes.ts
   * `JoiningRate`) -- or null when it has none. Absent: the walked instrument's own. */
  gridFor?: (symbol: string) => Promise<CandleGrid | null>
}

export class ReplayTradingSession implements TradingSession, ReplayController {
  readonly mode = 'replay' as const
  readonly ready = true
  snapshot: SimSnapshot
  cursor: number
  base: string
  advance: AdvanceSetting
  pauseOnFill: boolean
  busy = false
  /** Play is running (`setPlaying`): moving between its steps too. */
  private playing = false
  advanceFrom: number | null = null
  walkedTo: number | null = null
  searchedTo: number | null = null
  lastStop: AdvanceResult | null = null
  saveProblem: SaveProblem | null = null
  intervalsInUse: string[] = []
  readonly storedIntervals: readonly string[]
  readonly symbol: string
  readonly grid: CandleGrid
  readonly startedAt: number
  private readonly engine: Engine
  private readonly listeners = new Set<SessionListener>()
  private readonly controlListeners = new Set<(change?: 'walk') => void>()
  private baseCache: BarCache
  /** Takes the cursor forward bar by bar, and holds the refinement's finer caches. */
  private readonly walker: ReplayWalker
  /** For a cross, where the quote converting its P&L into the account currency comes from; null
   * for an instrument that converts by itself. */
  private readonly rates: JoiningRate | null
  private rev = 0
  private saveChain: Promise<void> = Promise.resolve()
  private disposed = false
  private cancelRequested = false
  /** The base bar a Next alert press would land on, read while the look-ahead's answer waits for
   * the press (`warmAlerts`): the quote a seek takes there, so the press does not wait a round
   * trip for it before the cursor moves. */
  private landing: { base: string; at: number; bar: Promise<ReplayBar | null> } | null = null
  /** The instrument the active pane moved to and the replay has not followed: the newest request
   * (follow.ts). `moving` while an attempt is under way -- advances and orders wait for it. */
  private pending: { target: FollowTarget; problem: string | null; moving: boolean } | null = null
  /** The one follow attempt in flight: a newer request is taken up by it, never run beside it. */
  private followRun: Promise<FollowOutcome> | null = null
  /** The blob for another instrument has been queued: nothing this session saves after it may
   * write the old instrument back over it. */
  private moved = false
  /** Who is waiting for the running advance to land (`idle`). */
  private idleWaiters: Array<() => void> = []

  constructor(private readonly opts: ReplaySessionOptions) {
    this.symbol = opts.symbol
    this.grid = opts.grid
    this.startedAt = opts.startedAt
    this.cursor = opts.cursor
    this.base = opts.base
    this.advance = { ...opts.advance }
    this.pauseOnFill = opts.pauseOnFill
    this.storedIntervals = opts.storedIntervals
    this.engine = opts.engine
    this.baseCache = new BarCache(opts.barSource, opts.symbol, opts.base, opts.grid, 'all')
    this.baseCache.seek(this.cursor)
    const day = nominalMs('1D')
    this.rates =
      joiningPairs(opts.symbol, opts.engine.currency).length === 0
        ? null
        : new JoiningRate({
            source: opts.barSource,
            symbol: opts.symbol,
            currency: opts.engine.currency,
            // The coarsest it stores, a day at most (the probe looks one session at a time): what a
            // store holding the pair at all is surest to hold.
            probeInterval: sortByLength(opts.storedIntervals.filter((code) => nominalMs(code) <= day)).at(-1) ?? opts.base,
            grid: opts.gridFor ?? (async () => opts.grid)
          })
    this.walker = new ReplayWalker({
      host: this,
      engine: opts.engine,
      barSource: opts.barSource,
      symbol: opts.symbol,
      grid: opts.grid,
      storedIntervals: opts.storedIntervals,
      observer: opts.observer,
      silenced: opts.silenced,
      rate: this.rates ? (at, interval) => this.priceRate(at, interval) : undefined
    })
    this.snapshot = this.buildSnapshot()
  }

  // -- TradingSession ----------------------------------------------------------------------

  subscribe(listener: SessionListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async watch(_instrument: string): Promise<void> {
    // The replay's instruments are quoted from stored bars as the cursor moves; nothing to
    // watch. Another instrument's orders would need its own base walk -- not offered.
  }

  async placeOrder(order: OrderRequest): Promise<void> {
    this.act(() => {
      // A replay walks one instrument, and an order on any other would never be filled or marked
      // -- nothing walks its bars. The engine's own "no price yet" used to be what refused these;
      // since a replay can follow the chart (follow.ts) the instrument it left keeps its last
      // quote in the account, frozen, and an order there would fill against it.
      if (order.symbol !== this.symbol) throw new SimError(`This replay walks ${tickerOf(this.symbol)} only`)
      const { events } = this.engine.submit({
        symbol: order.symbol,
        side: order.side,
        type: order.type,
        units: order.units,
        price: order.price,
        stopLoss: order.stopLoss,
        takeProfit: order.takeProfit,
        label: order.label,
        trailingStop: order.trailingStop,
        breakeven: order.breakeven,
        milestones: order.milestones
      })
      return events
    })
  }

  async cancelOrder(orderId: string): Promise<void> {
    this.act(() => [this.engine.cancel(orderId)])
  }

  async modifyOrder(orderId: string, patch: OrderPatch): Promise<void> {
    this.act(() => {
      this.engine.modifyOrder(orderId, {
        price: patch.price,
        stopLoss: patch.stopLoss,
        takeProfit: patch.takeProfit,
        trailingStop: patch.trailingStop,
        breakeven: patch.breakeven,
        milestones: patch.milestones
      })
      return []
    })
  }

  async modifyTrade(tradeId: string, patch: TradePatch): Promise<void> {
    this.act(() => {
      this.engine.modifyTrade(tradeId, {
        stopLoss: patch.stopLoss,
        takeProfit: patch.takeProfit,
        trailingStop: patch.trailingStop,
        breakeven: patch.breakeven,
        milestones: patch.milestones
      })
      return []
    })
  }

  async closeTrade(tradeId: string, units?: number): Promise<void> {
    this.act(() => this.engine.closeTrade(tradeId, units))
  }

  async flatten(symbol?: string): Promise<void> {
    this.act(() => this.engine.flatten(symbol))
  }

  /** Run an engine request; a refusal surfaces as the same error shape the paper session's
   * server would answer with (the panel shows `message`). */
  private act(fn: () => SimEvent[]): void {
    // While a follow is being made the account is about to be written for another instrument: an
    // order placed now would be left out of that blob, or keep the replay where it is.
    if (this.following) throw new ReplayRequestError(`The replay is moving to ${this.pending?.target.ticker ?? 'another instrument'}`)
    // Nor while an advance runs. The walk takes the engine and the cursor on bar by bar while the
    // chart still shows where it started: a market order would fill at a price nobody has seen, a
    // stop placed now would never be walked (whether the walk feeds the engine is decided when it
    // starts), and a run that is then taken back would take the order with it.
    if (this.busy) throw new ReplayRequestError('The replay is moving. Wait for it to stop, or press Stop, then try again')
    // Nor while it plays: the next step may start at any moment, and every trading surface is
    // greyed for the whole of the play, so an action that got through would be a matter of luck.
    if (this.playing) throw new ReplayRequestError('The replay is playing. Pause it, then try again')
    let events: SimEvent[]
    try {
      events = fn()
    } catch (err) {
      if (err instanceof SimError) throw new ReplayRequestError(err.message)
      throw err
    }
    this.touched(events)
  }

  private touched(events: SimEvent[]): void {
    this.rev++
    this.snapshot = this.buildSnapshot()
    for (const listener of [...this.listeners]) {
      try {
        listener(this.snapshot, events)
      } catch (err) {
        console.error('[replay] session listener failed', err)
      }
    }
    this.persist()
  }

  /** The same snapshot the Sessions list scores a stored engine with (sessions.ts), so the
   * Results panel and the list can never disagree about one session. */
  private buildSnapshot(): SimSnapshot {
    return snapshotOf(this.engine, { id: this.opts.id, name: this.opts.name, createdAt: this.opts.createdAt, rev: this.rev, symbol: this.symbol })
  }

  // -- persistence -------------------------------------------------------------------------

  toState(): ReplayState {
    return serialize({
      vendor: this.opts.vendor,
      symbol: this.symbol,
      cursor: this.cursor,
      startedAt: this.startedAt,
      base: this.base,
      advance: this.advance,
      pauseOnFill: this.pauseOnFill,
      watches: this.opts.observer?.toState() ?? [],
      engine: this.engine.toState()
    })
  }

  /** Resolve once every queued save has landed (tests, teardown). */
  flushSaves(): Promise<void> {
    return this.saveChain
  }

  persist(): void {
    if (this.disposed || this.moved) return
    // A watch placed or removed is persisted through here and must also re-render the controls
    // (it is what enables Next alert with no alert).
    this.controlsChanged()
    // Another tab has saved this replay since this one read it: writing over that would throw
    // away whatever was done there. Nothing more is saved from here; the controls say to reload.
    if (this.saveProblem?.kind === 'conflict') return
    const state = this.toState()
    // Serialized: saves carry an optimistic rev, so two in flight would conflict.
    this.saveChain = this.saveChain.then(() => this.opts.save(state)).then(
      () => {
        if (this.saveProblem === null) return
        this.saveProblem = null
        this.controlsChanged()
      },
      (err) => this.saveFailed(err)
    )
  }

  /** A save the server refused or never answered: said in the controls until one lands. A 409
   * is another tab's save, and ends saving here for good (`persist`). */
  private saveFailed(err: unknown): void {
    if (this.disposed) return
    if (err instanceof OhlcvApiError && err.status === 409) {
      console.warn('[replay] another tab saved this replay; no longer saving here', err)
      this.saveProblem = { kind: 'conflict', message: 'This replay was changed in another tab. Reload the page to carry on from there: nothing done here is saved any more.' }
    } else {
      console.warn('[replay] save failed', err)
      this.saveProblem = { kind: 'failed', message: 'Could not save the replay. It is tried again at your next change, or now with Save.' }
    }
    this.controlsChanged()
  }

  /** The last base bar that closed at or before `at`. Widens the probe when the window is
   * empty -- a cursor just after a weekend has no bars a few minutes behind it.
   *
   * Public because it is also how an observer gets a reading for an instant the walk never
   * passed through: a watch armed before the first step has to be seeded from the bar the
   * cursor is standing on, and this is the one place that knows how to find it. */
  async barAt(at: number): Promise<ReplayBar | null> {
    const held = this.landing
    if (held && held.at === at && held.base === this.base) {
      const bar = await held.bar
      if (bar) return bar
    }
    return this.readBarAt(at)
  }

  private readBarAt(at: number): Promise<ReplayBar | null> {
    return lastClosedBar(this.opts.barSource, this.symbol, this.base, this.grid, at)
  }

  /** Feed the engine the closing quote at `at` -- and, for a cross, the rate there. Primes the
   * ticket before the first step, and lands a seek (an advance that consumed no bars) on a real
   * price. */
  private async quoteAt(at: number): Promise<boolean> {
    const last = await this.barAt(at)
    if (!last) return false
    const bar = toBidAsk(last, this.symbol)
    this.engine.onQuote({ symbol: this.symbol, time: at, bid: bar.bidClose, ask: bar.askClose })
    await this.priceRate(at, this.base)
    return true
  }

  /** For a cross, put the joining pair's quote as of `at` into the engine (quotes.ts): its last
   * `interval` bar closed by then. Never an older one over a newer, and never a failure: a pair
   * the store does not hold, or a read that fails, leaves the rate as it was -- absent, for a
   * session that never had one -- and the P&L unconverted, as the trading surfaces then say. True
   * when the quote changed. */
  private async priceRate(at: number, interval: string): Promise<boolean> {
    const quote = await this.rates?.quoteAt(at, interval)
    if (!quote) return false
    const held = this.engine.quotes.get(quote.symbol)
    if (held && (held.time > quote.time || (held.time === quote.time && held.bid === quote.bid && held.ask === quote.ask))) return false
    this.engine.quotes.set(quote.symbol, quote)
    return true
  }

  /** Before the first step the engine has no quote: take the base bar closing at the cursor
   * (the last one the cursor has passed) so the ticket prices at once. A cross's rate is put there
   * too, every time a replay is opened -- a blob saved before the rate was kept has none, and one
   * left by an instrument walked earlier may be far behind the cursor. */
  async primeQuote(): Promise<void> {
    const changed = this.engine.quotes.has(this.symbol) ? await this.priceRate(this.cursor, this.base) : await this.quoteAt(this.cursor)
    if (!changed) return
    this.snapshot = this.buildSnapshot()
    for (const listener of [...this.listeners]) listener(this.snapshot, [])
  }

  /** Account actions wait (`TradingSession.moving`): an advance is running, or Play is. */
  get moving(): boolean {
    return this.busy || this.playing
  }

  setPlaying(on: boolean): void {
    if (this.playing === on || this.disposed) return
    this.playing = on
    // An advance running is moving either way: its own end says so.
    if (!this.busy) this.movingChanged()
  }

  /** `moving` changed: every surface is told, with the snapshot as it is and no events. */
  private movingChanged(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(this.snapshot, [])
      } catch (err) {
        console.error('[replay] session listener failed', err)
      }
    }
  }

  // -- ReplayController ----------------------------------------------------------------------

  onControlChange(listener: (change?: 'walk') => void): () => void {
    this.controlListeners.add(listener)
    return () => {
      this.controlListeners.delete(listener)
    }
  }

  private controlsChanged(change?: 'walk'): void {
    for (const l of [...this.controlListeners]) {
      try {
        l(change)
      } catch (err) {
        console.error('[replay] control listener failed', err)
      }
    }
  }

  get armedStops(): number {
    return this.opts.observer?.armedStops() ?? 0
  }

  get workingStops(): number {
    const orders = [...this.engine.orders.values()].filter((o) => o.symbol === this.symbol && o.status === 'pending' && o.price !== null).length
    // A trail or a breakeven yet to move the stop counts as a stop: it is one, or will be.
    const trades = [...this.engine.trades.values()].filter(
      (t) => t.symbol === this.symbol && t.closedAt === null && (t.stopLoss !== null || t.takeProfit !== null || t.trailingStop || (t.breakeven && !t.breakeven.done))
    ).length
    return orders + trades
  }

  get pendingMilestones(): number {
    let n = 0
    for (const t of this.engine.trades.values()) {
      if (t.symbol === this.symbol && t.closedAt === null) n += (t.milestones ?? []).filter((m) => m.reachedAt === null).length
    }
    return n
  }

  get alertCount(): number {
    return this.opts.alerts?.count() ?? 0
  }

  setIntervalsInUse(list: readonly string[]): BaseCheck {
    this.intervalsInUse = [...new Set(list)]
    const check = validateBase(this.base, this.intervalsInUse, this.storedIntervals)
    this.controlsChanged()
    return check
  }

  setBase(base: string): BaseCheck {
    const check = validateBase(base, this.intervalsInUse, this.storedIntervals)
    if (!check.ok || this.busy) return check.ok ? { ok: false, reason: 'busy' } : check
    if (base !== this.base) {
      this.base = base
      // A new base is a new walk: the old run is meaningless at another granularity.
      this.baseCache = new BarCache(this.opts.barSource, this.symbol, base, this.grid, 'all')
      this.baseCache.seek(this.cursor)
      this.persist()
    }
    this.controlsChanged()
    return check
  }

  setAdvance(setting: AdvanceSetting): void {
    this.advance = { interval: setting.interval, multiple: Math.max(1, Math.floor(setting.multiple)) }
    this.persist()
    this.controlsChanged()
  }

  setPauseOnFill(on: boolean): void {
    this.pauseOnFill = on
    this.persist()
    this.controlsChanged()
  }

  step(): Promise<AdvanceResult | null> {
    return this.advanceBy({ interval: this.advance.interval, multiple: this.advance.multiple })
  }

  /** Advance to where the next enabled alert triggers. Like any advance it stops sooner at a
   * fill pause or a firing price watch; and with no alert ahead it still runs to the end of the
   * data when a price watch is armed (that is the run the watch was placed for). With neither
   * there is nowhere to go, and the cursor stays where it is: a replay cannot step back, so
   * running to the end of the data on a search that found nothing would cost the whole
   * session. */
  nextAlert(): Promise<AdvanceResult | null> {
    return this.advanceBy({ toEnd: true, end: this.opts.dataEnd() }, { alerts: true })
  }

  async goTo(at: number): Promise<AdvanceResult | null> {
    const to = onBaseBoundary(at, this.base, this.grid)
    if (!Number.isFinite(to) || to <= this.cursor) return null
    return this.advanceBy({ to })
  }

  runToWatch(): Promise<AdvanceResult | null> {
    return this.advanceBy({ toEnd: true, end: this.opts.dataEnd() }, { watches: true })
  }

  /** Ask the running advance to stop at its next natural place: before the next base bar it
   * would consume, or -- asked while the advance is still planning -- before it moves at all.
   * Whole base bars only, so the engine and the watches never see a bar half-walked, and the
   * cursor lands on a bar's close exactly as a fill pause leaves it. A seek (nothing could
   * fill, nothing watched) is one read and is not interrupted. */
  cancel(): void {
    if (!this.busy || this.cancelRequested) return
    this.cancelRequested = true
    this.controlsChanged()
  }

  get cancelling(): boolean {
    return this.cancelRequested
  }

  async advanceBy(request: AdvanceRequest, options: { alerts?: boolean; watches?: boolean } = {}): Promise<AdvanceResult | null> {
    // Not while a follow is being made: it writes the new instrument's blob at the cursor it
    // found, and an advance meanwhile would move the cursor under it. Play stops on the null.
    if (this.busy || this.disposed || this.following) return null
    this.busy = true
    this.cancelRequested = false
    // A rate read that failed in the last advance is tried again in this one.
    this.rates?.retry()
    const from = this.cursor
    this.advanceFrom = from
    this.controlsChanged()
    // The trading surfaces grey their actions now (a play has them greyed already).
    if (!this.playing) this.movingChanged()
    try {
      const target = targetOf(from, request, this.grid)
      const end = Math.min(target, this.opts.dataEnd())
      // A read that fails is not an answer. A failed search is not "no alert ahead" -- that would
      // send the run to the end of the data, or say there is nothing to find -- and a failed bar
      // read mid-walk leaves the advance on the last whole bar it had. Either way it stops and says so.
      let failed: AdvanceResult['failed'] | null = null
      let alert: AlertOccurrence | null = null
      if (options.alerts) {
        try {
          alert = await this.findAlert(from, end)
        } catch (err) {
          console.error('[replay] the alert search failed', err)
          failed = 'alerts'
        }
      }
      const plan = planAdvance(from, { toEnd: true, end }, this.grid, alert)
      let reason: StopReason = plan.reason === 'alert' ? 'alert' : 'toEnd' in request || end < target ? 'end' : 'target'
      const stopAt = plan.reason === 'alert' ? this.alertStop(plan.stopAt, end) : plan.stopAt
      const events: SimEvent[] = []
      const consumed: ReplayBar[] = []
      let observed: ObserverStop[] = []
      let paused = false
      // Asked while the alerts were being searched -- or the replay was left -- stop before moving
      // at all. A search abandoned for either reason answered "nothing found", which must not
      // read as a run to the end of the data.
      let cancelled: boolean = this.cancelRequested || this.disposed
      // A run to the end with nothing but the price watches to stop it: Next alert that found no
      // alert, or Run to price.
      const seeking: AdvanceResult['seeking'] = options.alerts ? 'alerts' : options.watches ? 'watches' : null
      const watchRun = seeking !== null && plan.reason !== 'alert'
      const fillable = canFill([...this.engine.orders.values()], [...this.engine.trades.values()], this.symbol)
      // A run to the next event stops at the first one -- an alert, a watch firing, or a fill or a
      // close: a stop loss or a take profit hit, a resting order filled (user, 2026-10-28: "when
      // price hits a stop or take profit, that is also another next alert") -- a trailing or
      // breakeven stop among them -- or a trade reaching a milestone, its "notify at" (user,
      // 2026-11-15: "make sure that these will stop at Next alert"). Step and Play pause on one
      // only with Pause on fill set.
      const pauseOn = this.pauseOnFill || seeking !== null
      // Nothing that could stop the run at all: nowhere to go.
      const nowhere = watchRun && !cancelled && this.armedStops === 0 && !fillable
      // Walk the base bars only when one of them could actually do something. With nothing
      // resting and nothing protected the account cannot change however the price moves, so
      // the advance SEEKS: the cursor lands on the same instant, the engine takes the closing
      // quote there, and a months-long jump costs one read instead of a hundred thousand bars.
      // ...or when an observer needs the bars. A watch armed on this wall is answered by the
      // walk, so it is as good a reason to walk as a resting order is: seeking past the span
      // would step over the very move it was placed to see.
      const walked = fillable || (this.opts.observer?.needsBars() ?? false)
      // With nothing that could fill, the engine has nothing to learn from the bars: it is not fed
      // them, and is quoted once where the advance lands -- the state a walk would have left it
      // in. That is also what lets a run that found nothing be taken back whole.
      // ...and the walk SKIMS: wherever nothing could happen over a whole coarser stored candle --
      // the watches quiet on it, and its bid/ask range reaching no resting order, stop loss or
      // take profit -- that candle is handed over in place of every base bar inside it (`skim`).
      const watchesSkim = !(this.opts.observer?.needsBars() ?? false) || this.opts.observer?.quietOver !== undefined
      const levels = walked && watchesSkim ? summaryIntervals(this.storedIntervals, this.base) : []
      const trail: WalkState = { base: this.base, consumed, observed: [], cancelled: false, last: null, sliceStart: performance.now(), report: () => {}, fillable, pauseOn, events, paused: false }
      // A run that may be taken back keeps what it would put back: the watches, and the account.
      const before = watchRun ? structuredClone(this.opts.observer?.toState() ?? []) : null
      const account = watchRun && fillable ? this.engine.toState() : null
      const moving = failed === null && !cancelled && !nowhere
      try {
        if (!moving) {
          // Neither walk nor seek: the cursor stays where it was.
        } else if (levels.length > 0) {
          trail.report = this.reporter()
          await this.walker.skim(0, this.cursor, stopAt, levels, trail)
        } else if (walked) {
          trail.report = this.reporter()
          await this.walker.walk(this.baseCache, stopAt, trail)
        } else {
          this.baseCache.seek(stopAt)
          await this.quoteAt(stopAt)
          this.opts.observer?.seeked()
        }
      } catch (err) {
        // The walk moved the cursor -- and fed the engine -- bar by bar up to the read that failed
        // (walk.ts puts the engine back to the last whole bar when a finer read fails inside one):
        // the advance lands there, the way a Stop leaves it. A seek moved nothing.
        console.error('[replay] a bar read failed: the advance stops where it got to', err)
        failed = 'bars'
      }
      if ((moving && levels.length > 0) || failed === 'bars') this.baseCache.seek(this.cursor)
      // What the walk saw. Untouched when it never ran (stopped before moving, or a seek).
      if (walked) {
        observed = trail.observed
        cancelled = cancelled || trail.cancelled
        paused = trail.paused
      }
      // The walk is over, however it ended: from here the controls say why it stopped.
      this.walkedTo = null
      // A run to the end that nothing stopped -- no watch fired, nothing filled -- would spend the
      // whole replay for nothing: a replay cannot step back. So it is taken back, as Next alert
      // with no alert ahead never moves (the user's rule, 2026-10-04): the cursor, the watches and
      // the account as they were. Nothing filled, so the account only ever took quotes.
      // ...and so is one a failed read cut short: nothing had stopped it either, and landing it
      // part way would spend that part of the replay on a run that found nothing.
      const takenBack = before !== null && !cancelled && !paused && observed.length === 0 && !nowhere
      if (takenBack) {
        this.cursor = from
        this.opts.observer?.restoreState?.(before)
        if (account) this.engine.restore(account)
        this.baseCache.seek(from)
        consumed.length = 0
        events.length = 0
      } else if (walked && !fillable && trail.last) {
        const bar = toBidAsk(trail.last, this.symbol)
        this.engine.onQuote({ symbol: this.symbol, time: trail.last.end, bid: bar.bidClose, ask: bar.askClose })
      }
      if (failed !== null) reason = 'error'
      else if (paused) reason = 'fill'
      else if (cancelled) reason = 'cancel'
      else if (nowhere || takenBack) reason = 'none'
      else if (observed.length === 0) this.cursor = stopAt
      // A watch firing on the very bar the advance was going to stop at anyway leaves an alert
      // stop an alert stop: that is the one the user ran for, and the watch has its own row in
      // the Notification Center. Against `target` or `end` it is the more useful answer.
      else if (!(this.cursor === stopAt && reason === 'alert')) reason = 'watch'
      if (reason !== 'watch') observed = []
      // A cross's rate where the advance landed: what its equity is worked out at, and what a trade
      // closed by hand before the next advance is booked at. The walk last set it at the open of the
      // last bar it handed over.
      if (this.cursor !== from) await this.priceRate(this.cursor, this.base)
      const result: AdvanceResult = {
        from,
        to: this.cursor,
        request,
        reason,
        alert: reason === 'alert' ? plan.alert : null,
        events,
        bars: consumed,
        walked,
        observed,
        seeking,
        ...(failed !== null ? { failed } : {})
      }
      this.lastStop = result
      this.rev++
      this.snapshot = this.buildSnapshot()
      for (const listener of [...this.listeners]) {
        try {
          listener(this.snapshot, events)
        } catch (err) {
          console.error('[replay] session listener failed', err)
        }
      }
      // An advance that did not move (a cancel before the first bar, a Next alert with nowhere
      // to go) changed nothing the chart shows; telling it the clock moved would only make every
      // plugin forget and refetch its forming bar. Saved whatever the chart made of it: the
      // account and the cursor have moved either way.
      try {
        if (this.cursor !== from) await this.opts.onAdvanced(result)
      } finally {
        this.persist()
      }
      return result
    } finally {
      this.busy = false
      this.cancelRequested = false
      this.advanceFrom = null
      this.walkedTo = null
      this.searchedTo = null
      this.controlsChanged()
      if (!this.playing) this.movingChanged()
      // Look for the next alert from where this landed, while the chart loads and the user
      // reads it: the next Next alert then usually finds its answer waiting (alerts.ts).
      this.warmAlerts()
      for (const resolve of this.idleWaiters.splice(0)) resolve()
    }
  }

  /** Resolves once no advance is running: at once when idle, else when the running one lands. */
  private idle(): Promise<void> {
    if (!this.busy) return Promise.resolve()
    return new Promise((resolve) => this.idleWaiters.push(resolve))
  }

  // -- following the chart (follow.ts) -------------------------------------------------------

  get followNotice(): FollowNotice | null {
    const p = this.pending
    return p ? { symbol: p.target.symbol, ticker: p.target.ticker, problem: p.problem, moving: p.moving } : null
  }

  get followBlockers(): FollowBlockers {
    return {
      trades: this.engine.openTrades(this.symbol).length,
      orders: this.engine.pendingOrders(this.symbol).length,
      watches: this.opts.observer?.armedStops() ?? 0
    }
  }

  /** A follow is being made: from the first check that passed until the wall rebuilds, or the
   * attempt gives up. */
  private get following(): boolean {
    return this.pending?.moving === true
  }

  /** Follow `target` -- the instrument the active pane now shows -- or, with no target, the one
   * the notice names (its Follow button). Resolves with how it ended; a request made while an
   * attempt is in flight is taken up by that attempt, which then answers for the newest one. */
  follow(target?: FollowTarget): Promise<FollowOutcome> {
    if (target) {
      if (target.symbol === this.symbol) {
        this.dismissFollow()
        return this.followRun ?? Promise.resolve('withdrawn')
      }
      const moving = this.pending?.moving === true
      this.pending = { target, problem: null, moving }
    } else if (this.pending) {
      this.pending.problem = null
    }
    this.controlsChanged()
    if (!this.followRun) {
      this.followRun = this.runFollow().finally(() => {
        this.followRun = null
      })
    }
    return this.followRun
  }

  dismissFollow(): void {
    if (!this.pending) return
    this.pending = null
    this.controlsChanged()
  }

  /** The follow itself, one attempt at a time, always for the NEWEST request: every await is
   * followed by a look at whether the request changed meanwhile, and a changed one is started
   * over. In order: nothing open on the walked instrument; the advance in flight, if any, landed
   * (then nothing open, again -- the walk may have filled an order); the new instrument resolved
   * as a mount resolves it (follow.ts `followTarget`) and a base chosen for it (`followBase`);
   * nothing open, once more (a watch placed meanwhile); and the blob written for it -- after
   * which nothing this session saves may land over it (`moved`), and the wall is rebuilt. */
  private async runFollow(): Promise<FollowOutcome> {
    for (;;) {
      const pending = this.pending
      if (!pending || this.disposed) return 'withdrawn'
      const stay = (problem: string | null): FollowOutcome => {
        pending.moving = false
        pending.problem = problem
        this.controlsChanged()
        return problem === null ? 'blocked' : 'refused'
      }
      // A follow is a save: none is made over another tab's.
      if (this.saveProblem?.kind === 'conflict') return stay('This replay was changed in another tab; reload the page')
      if (blocked(this.followBlockers)) return stay(null)
      pending.moving = true
      this.controlsChanged()
      await this.idle()
      if (this.pending !== pending) continue
      if (this.disposed) return 'withdrawn'
      if (blocked(this.followBlockers)) return stay(null)
      let resolved: FollowResolution
      try {
        resolved = await pending.target.resolve(this.cursor)
      } catch (err) {
        console.error(`[replay] could not resolve ${pending.target.symbol}`, err)
        resolved = { problem: `Could not look ${pending.target.ticker} up` }
      }
      if (this.pending !== pending) continue
      if (this.disposed) return 'withdrawn'
      if ('problem' in resolved) return stay(resolved.problem)
      const base = followBase(this.base, resolved.inUse, resolved.stored, resolved.grid, this.cursor)
      if (base === null) return stay(`Nothing stored for ${pending.target.ticker} fits these panes at this time`)
      if (blocked(this.followBlockers)) return stay(null)
      const state = movedState(this.toState(), pending.target, base)
      this.moved = true
      const saving = this.saveChain.then(() => this.opts.save(state))
      this.saveChain = saving.catch(() => {})
      try {
        await saving
      } catch (err) {
        console.error('[replay] could not save the follow', err)
        this.moved = false
        // Another tab saved first: nothing is written over it, this blob or the old one.
        if (err instanceof OhlcvApiError && err.status === 409) {
          this.saveFailed(err)
          return stay('This replay was changed in another tab; reload the page')
        }
        // The blob may or may not have landed: write this instrument's back, so it is the one a
        // reload finds either way.
        this.persist()
        return stay('Could not save the replay; try again')
      }
      if (this.pending !== pending) {
        this.moved = false
        // Withdrawn while the blob was being written: write this instrument's back over it. A
        // newer request instead writes its own over it, next time round.
        if (this.pending === null) {
          this.persist()
          return 'withdrawn'
        }
        continue
      }
      if (this.disposed) return 'withdrawn'
      this.opts.onFollowed?.(state)
      return 'followed'
    }
  }

  /** Start the alert book looking ahead of the cursor in the background. Called after every
   * advance, and by the wall when the replay opens or the alerts change. */
  warmAlerts(): void {
    if (this.disposed || this.busy) return
    // The bars the next advance reads first: the base it walks, and the coarser candles the skim
    // asks before them -- the tile each falls in at the cursor, and the next (tiled.ts).
    void this.opts.barSource.warm?.(this.symbol, [this.base, ...summaryIntervals(this.storedIntervals, this.base)], this.cursor, this.grid).catch(() => {})
    const end = this.opts.dataEnd()
    const found = this.opts.alerts?.prefetch?.(this.cursor, end)
    // ...and once it has found one, the base bar a press would land on (`landing`), and what the
    // wall will read there (`warmLanding`). Not when a press has got there first and is landing
    // on it already: the panes are about to read it themselves.
    void found?.then((at) => {
      if (at === null || this.disposed) return
      const stopAt = this.alertStop(at, end)
      if (!this.busy) this.opts.warmLanding?.(stopAt)
      if (this.landing?.at === stopAt && this.landing.base === this.base) return
      this.landing = { base: this.base, at: stopAt, bar: this.readBarAt(stopAt).catch(() => null) }
    })
  }

  /** Where an advance stops for an alert triggering at `at`. An alert on a timeframe finer than
   * the base triggers inside a base bar, and the walk moves in whole base bars: stopping mid-bar
   * would leave the rest of that bar -- with the price action before the cursor in it -- for the
   * next advance to fill against. So the stop is the close of the base bar it falls in: later,
   * never earlier, so nothing is seen ahead of time. */
  private alertStop(at: number, end: number): number {
    return Math.min(end, Math.max(at, this.grid.end(this.base, at - 1)))
  }

  /** How far the walk has got, for the controls -- throttled, and skipped when nothing moved. A
   * months-long walk otherwise shows a frozen chart and a Stop button and cannot be told from a
   * hung one. The cursor, not how far a page was fetched: the date shown must never be past
   * where a Stop would leave the cursor. */
  private reporter(): () => void {
    let reportedAt = Number.NEGATIVE_INFINITY
    return () => {
      const now = performance.now()
      if (this.walkedTo === this.cursor || now - reportedAt < WALK_PROGRESS_MS) return
      this.walkedTo = this.cursor
      reportedAt = now
      this.controlsChanged('walk')
    }
  }

  /** The alert Next alert runs to, searched ahead of the cursor. A Stop press is heard between
   * the search's chunks, and its progress is reported the way a walk's is. Rejects when the
   * search failed: that is no answer, and must not read as "nothing ahead". */
  private async findAlert(from: number, end: number): Promise<AlertOccurrence | null> {
    const book = this.opts.alerts
    if (!book || book.count() === 0) return null
    let reportedAt = Number.NEGATIVE_INFINITY
    try {
      return await book.next(from, end, {
        shouldStop: () => this.cancelRequested || this.disposed,
        onProgress: (reached) => {
          const now = performance.now()
          if (now - reportedAt < WALK_PROGRESS_MS) return
          reportedAt = now
          this.searchedTo = reached
          this.controlsChanged('walk')
        }
      })
    } finally {
      this.searchedTo = null
    }
  }

  dispose(): void {
    this.disposed = true
    for (const resolve of this.idleWaiters.splice(0)) resolve()
    this.opts.alerts?.dispose?.()
    this.listeners.clear()
    this.controlListeners.clear()
    this.baseCache.dump()
    this.walker.dispose()
  }
}

/** An engine refusal, as the server's `invalid_request` would arrive (the panel shows an
 * `OhlcvApiError`'s message and a generic line for anything else). */
class ReplayRequestError extends OhlcvApiError {
  constructor(message: string) {
    super(400, 'invalid_request', message)
    this.name = 'ReplayRequestError'
  }
}
