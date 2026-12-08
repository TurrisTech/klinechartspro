import { OhlcvApiError } from '../config'
import {
  type OrderPatch,
  type OrderRequest,
  type SimAnswer,
  type SimEvent,
  type SimQuote,
  type SimSnapshot,
  type TradePatch,
  simApi
} from './api'

// The interface the whole trading UI reads and acts through -- the panel, the order ticket,
// the positions/orders/history tables and the chart overlays. NOTHING in the UI talks to the
// server (or to any engine) directly; everything goes through a `TradingSession`.
//
// This is the seam for the next mode. Today the only implementation is `PaperTradingSession`,
// backed by the `/sim` routes; a later bar-replay mode is a second implementation of the same
// interface (backed by a client-side engine over stored bars), and the same panel, ticket,
// tables and overlays work against it unchanged.

export type SessionListener = (snapshot: SimSnapshot, events: SimEvent[]) => void

export interface TradingSession {
  /** Which implementation this is. Optional and additive: the panel does not branch on it
   * except where the modes genuinely differ (a replay has a clock and no polling). */
  readonly mode?: 'paper' | 'replay'
  /** A replay's cursor -- the instant it has stepped to. Absent on a paper session (now). */
  readonly cursor?: number
  /** When the account began on the session's clock: a replay's start. Absent on a paper session,
   * whose snapshot's `createdAt` says it. */
  readonly startedAt?: number
  /** The current account state. Always a valid snapshot -- a placeholder until the session
   * has loaded (`ready` is false until then). */
  readonly snapshot: SimSnapshot
  /** False until the backing session has loaded; the panel shows a connecting state. */
  readonly ready: boolean
  /** Why the backing session could not be loaded, in words, while `ready` is false: the panel
   * shows it in place of the connecting state, with `retry`. Absent or null: still connecting,
   * or loaded. */
  readonly loadError?: string | null
  /** Try the load again, after `loadError`. */
  retry?(): void
  /** True after the server answered a change with `saved: false`: it is in effect but was not
   * stored, so a server restart now would lose it. Cleared by the next change it stores. */
  readonly unsaved?: boolean
  /** True while account actions wait: a replay advancing, or playing -- the chart is about to show
   * another instant, so an order, a close or a cancel is refused until it stops. Each change is
   * told through `subscribe`, with no events, and every trading surface shows its actions
   * disabled with `movingRefusal`'s reason. Absent (never set) on a paper session. */
  readonly moving?: boolean
  /** Subscribe to state changes; returns an unsubscribe. */
  subscribe(listener: SessionListener): () => void
  /** Bring an instrument in (its quote, and -- for paper -- keep its ticks flowing). */
  watch(instrument: string): Promise<void>
  placeOrder(order: OrderRequest): Promise<void>
  cancelOrder(orderId: string): Promise<void>
  modifyOrder(orderId: string, patch: OrderPatch): Promise<void>
  modifyTrade(tradeId: string, patch: TradePatch): Promise<void>
  closeTrade(tradeId: string, units?: number): Promise<void>
  flatten(symbol?: string): Promise<void>
}

/** Why an account action is not open while the session is `moving`: the one wording every surface
 * puts on its disabled buttons. */
export const MOVING_REFUSAL = 'The replay is moving: wait for it to stop, or press Stop or Pause'

/** Why `session` takes no account action now, or null when it does. */
export function movingRefusal(session: Pick<TradingSession, 'moving'>): string | null {
  return session.moving ? MOVING_REFUSAL : null
}

const POLL_WORKING_MS = 2_000
const POLL_IDLE_MS = 15_000

const PLACEHOLDER: SimSnapshot = {
  id: '',
  mode: 'paper',
  name: 'Paper',
  createdAt: 0,
  rev: -1,
  account: { currency: 'USD', initialBalance: 0, balance: 0, unrealizedPnl: 0, equity: 0 },
  quotes: {},
  orders: [],
  trades: [],
  symbols: []
}

/** The paper account: one per owner, backed by the server's `/sim` routes.
 *
 * A paper session changes without the client asking (a resting order fills on a tick, a stop
 * loss fires), so it is polled: quickly while it has something working, slowly when it is
 * flat, and never while the tab is hidden. */
export class PaperTradingSession implements TradingSession {
  readonly mode = 'paper' as const
  snapshot: SimSnapshot = PLACEHOLDER
  private listeners = new Set<SessionListener>()
  private loadPromise: Promise<void> | null = null
  /** Each instrument's watch, in flight or done -- see `watch`. A plain field is enough: this
   * object resolves its session once (`load`) and never changes id, so nothing here can
   * outlive the session it was sent to. */
  private watches = new Map<string, Promise<void>>()
  private pollTimer: ReturnType<typeof setTimeout> | null = null
  private polling = false
  private disposed = false
  /** Told every time a load lands -- the first, or a retry's (`onLoaded`). */
  private loadedListeners = new Set<() => void>()
  loadError: string | null = null
  unsaved = false

  get ready(): boolean {
    return this.snapshot.id !== ''
  }

  private get id(): string {
    return this.snapshot.id
  }

  subscribe(listener: SessionListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private accept(answer: SimAnswer): void {
    if (this.disposed) return
    this.snapshot = answer.session
    // Only a change says whether it was stored; a read leaves the last answer standing.
    if (answer.saved !== undefined) this.unsaved = !answer.saved
    for (const listener of [...this.listeners]) {
      try {
        listener(this.snapshot, answer.events)
      } catch (err) {
        console.error('[paper] session listener failed', err)
      }
    }
  }

  /** Resolve the account: the owner's existing paper session, or a new one. Idempotent --
   * every action awaits this, and it runs the load once while it works. A load that FAILED is not
   * kept: it is said (`loadError`, and every listener is told), and the next call -- an action,
   * or the panel's retry -- loads again, rather than every later action rejecting with the same
   * failure while the panel says "Connecting…" for good. */
  load(): Promise<void> {
    if (!this.loadPromise) {
      if (this.loadError !== null) {
        this.loadError = null
        this.announce()
      }
      const loading = this.doLoad().then(
        () => {
          for (const listener of [...this.loadedListeners]) {
            try {
              listener()
            } catch (err) {
              console.error('[paper] load listener failed', err)
            }
          }
        },
        (err: unknown) => {
          if (this.loadPromise === loading) this.loadPromise = null
          if (!this.disposed) {
            this.loadError = err instanceof OhlcvApiError ? err.message : 'the server did not answer'
            this.announce()
          }
          throw err
        }
      )
      this.loadPromise = loading
    }
    return this.loadPromise
  }

  retry(): void {
    this.load().catch((err) => console.warn('[paper] could not load the account', err))
  }

  /** `listener` runs every time a load lands: the first, or one a retry made. */
  onLoaded(listener: () => void): () => void {
    this.loadedListeners.add(listener)
    return () => {
      this.loadedListeners.delete(listener)
    }
  }

  /** Tell the listeners the account's state changed with no answer from the server (a load
   * failing, or starting again). */
  private announce(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(this.snapshot, [])
      } catch (err) {
        console.error('[paper] session listener failed', err)
      }
    }
  }

  private async doLoad(): Promise<void> {
    const sessions = await simApi.list()
    const paper = sessions
      .filter((s) => s.mode === 'paper')
      .sort((a, b) => a.createdAt - b.createdAt)[0]
    this.accept(paper ? { session: paper, events: [] } : await simApi.create({ mode: 'paper' }))
    this.startPolling()
  }

  /** The instrument's bid/ask as the server holds it NOW: brought in first (once, as `watch`
   * does), then read fresh. The fresh read is the point -- a repeat `watch` sends nothing, so
   * the snapshot can be a poll old, and the price-watch menu's "Fetch bid/ask" copies what
   * this returns. */
  async quote(instrument: string): Promise<SimQuote | undefined> {
    await this.watch(instrument)
    const answer = await simApi.get(this.id)
    this.accept({ ...answer, events: [] })
    return answer.session.quotes[instrument]
  }

  // -- actions (each ensures the session is loaded first) ------------------------------

  /** At most one `POST .../watch` per instrument per session. A pane load used to send four
   * (the load; the wall's pane sync, twice, once through the ticket; the ticket again when
   * the instrument's config arrives) and every trade-box open one more, each persisting and
   * returning the whole session to change nothing: the server's watch is set membership, and
   * a pod restart re-subscribes stored sessions itself (`restore` + `rewatch`), so a repeat
   * has nothing to repair. Concurrent callers share the request in flight.
   *
   * Only a watch that TOOK is kept. A failure is forgotten so the next call retries -- unlike
   * client/instrumentconfig.ts, which caches failure -- and so is a 200 with no quote for the
   * instrument: the server swallows a failed subscribe or seed read and answers 200 anyway,
   * so a missing quote is the one sign of it that reaches the client. */
  watch(instrument: string): Promise<void> {
    const known = this.watches.get(instrument)
    if (known) return known
    const pending = this.bringIn(instrument).then(
      (quoted) => {
        if (!quoted) this.watches.delete(instrument)
      },
      (err: unknown) => {
        this.watches.delete(instrument)
        throw err
      }
    )
    this.watches.set(instrument, pending)
    return pending
  }

  /** The watch itself; true if the reply holds a quote for the instrument. */
  private async bringIn(instrument: string): Promise<boolean> {
    await this.load()
    const answer = await simApi.watch(this.id, instrument)
    this.accept(answer)
    return answer.session.quotes[instrument] !== undefined
  }

  async placeOrder(order: OrderRequest): Promise<void> {
    await this.load()
    this.accept(await simApi.placeOrder(this.id, order))
  }

  async cancelOrder(orderId: string): Promise<void> {
    await this.load()
    this.accept(await simApi.cancelOrder(this.id, orderId))
  }

  async modifyOrder(orderId: string, patch: OrderPatch): Promise<void> {
    await this.load()
    this.accept(await simApi.patchOrder(this.id, orderId, patch))
  }

  async modifyTrade(tradeId: string, patch: TradePatch): Promise<void> {
    await this.load()
    this.accept(await simApi.patchTrade(this.id, tradeId, patch))
  }

  async closeTrade(tradeId: string, units?: number): Promise<void> {
    await this.load()
    this.accept(await simApi.closeTrade(this.id, tradeId, units))
  }

  async flatten(symbol?: string): Promise<void> {
    await this.load()
    this.accept(await simApi.flatten(this.id, symbol))
  }

  // -- polling -------------------------------------------------------------------------

  private hasWorking(): boolean {
    return (
      this.snapshot.orders.some((o) => o.status === 'pending') ||
      this.snapshot.trades.some((t) => t.closedAt === null)
    )
  }

  private startPolling(): void {
    if (this.polling || this.disposed) return
    this.polling = true
    document.addEventListener('visibilitychange', this.onVisibility)
    this.schedulePoll()
  }

  private onVisibility = (): void => {
    if (document.visibilityState === 'visible' && this.polling) this.schedulePoll(0)
  }

  private schedulePoll(delay?: number): void {
    if (this.pollTimer) clearTimeout(this.pollTimer)
    const wait = delay ?? (this.hasWorking() ? POLL_WORKING_MS : POLL_IDLE_MS)
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null
      void this.poll()
    }, wait)
  }

  private async poll(): Promise<void> {
    if (!this.polling || this.disposed) return
    // Never poll a hidden tab: the account is on the server, so nothing is missed, and a
    // backgrounded tab should not keep hitting the API.
    if (document.visibilityState === 'hidden') return
    try {
      const answer = await simApi.get(this.id)
      // A poll cannot know which events fired since the last one -- the fills and closes are
      // visible as state; listeners that care compare snapshots.
      this.accept({ ...answer, events: [] })
    } catch (err) {
      if (err instanceof OhlcvApiError && err.status === 404) {
        // Deleted elsewhere (another tab): stop rather than 404 forever.
        this.polling = false
        return
      }
      console.warn('[paper] poll failed', err)
    } finally {
      if (this.polling) this.schedulePoll()
    }
  }

  dispose(): void {
    this.disposed = true
    this.polling = false
    if (this.pollTimer) clearTimeout(this.pollTimer)
    this.pollTimer = null
    document.removeEventListener('visibilitychange', this.onVisibility)
    this.listeners.clear()
    this.loadedListeners.clear()
  }
}
