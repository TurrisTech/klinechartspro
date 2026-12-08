import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { KLineChartPro, PaneSnapshot, SymbolInfo } from '../../src'
import type { EngineState } from '../sim/engine'
import type { ReplayState } from './persist'

// THE REPLAY WALL'S GLUE (index.ts), mounted for real: `mountBarReplay` over a fake wall and a
// stubbed server -- the session read, the stored-ladder probe, the state writes -- with the
// trading dock and the replay controls rendered into a real DOM (happy-dom, this file only).
// What the follow decisions (follow.test.ts) cannot show on their own: that a symbol picked on the
// active pane reaches the session, that the blob the server is sent walks the new instrument at
// the same cursor, that the wall is told to rebuild exactly once -- and, when something is open,
// that nothing is sent, nothing rebuilt, and the controls say why.

GlobalRegistrator.register({ url: 'http://test/' })

const { mountBarReplay, bootReplay, resumeReplay, takeReplayNotice, REPLAY_WALL_CLASS } = await import('./index')
const { summarizeSessions } = await import('./sessions')
const { writeIntent } = await import('./persist')
const { FX_SCHEDULE, fromWall } = await import('../time/timeframes')
const { resetInstrumentConfigCache } = await import('../instrumentconfig')
const { resolutionToPeriod } = await import('../time/intervals')

const pristineFetch = globalThis.fetch
afterAll(() => {
  globalThis.fetch = pristineFetch
  GlobalRegistrator.unregister()
})

const H = 3_600_000
const WALKED = 'oanda:EURGBP'
const CURSOR = fromWall(Date.UTC(2024, 2, 4, 10, 0), 'America/New_York')

function info(ticker: string): SymbolInfo {
  // The schedule rides on the symbol, as client/symbols.ts resolves it from the server.
  return { ticker, exchange: 'oanda', pricePrecision: 5, timezone: FX_SCHEDULE.timezone, dayGeometry: FX_SCHEDULE.day } as unknown as SymbolInfo
}

/** The server: one replay session whose blob is `blob`, every stored interval present at the
 * cursor, and every `PUT .../state` recorded. Anything else is a 404 the code must survive. */
class FakeServer {
  rev = 1
  puts: ReplayState[] = []
  probes: string[] = []
  /** The next PUT is answered 409, as when another tab saved first. */
  conflict = false
  /** The owner's other replays, listed by `GET /sim/sessions` after this one: id -> blob. */
  others: Record<string, ReplayState> = {}
  /** What `GET /sim/sessions/s1` answers when it is not the session (a server in trouble). */
  sessionFails: number | null = null
  /** `/instrument` knows no instrument: none has market hours unless a pane already shows it. */
  noInstruments = false
  /** How long a `PUT .../state` takes to land, in ms: a save still in flight. */
  putDelay = 0
  /** Replays made by `POST /sim/sessions`, and those deleted. */
  created: string[] = []
  removed: string[] = []
  /** A new replay's opening blob is refused, as by a server in trouble. */
  newStateFails = false
  constructor(public blob: ReplayState) {}

  readonly fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.toString())
    const method = init?.method ?? 'GET'
    const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
    if (url.pathname.endsWith('/sim/sessions/s1') && method === 'GET') {
      if (this.sessionFails !== null) return json({ code: 'internal', detail: 'boom' }, this.sessionFails)
      return json({ session: this.session(), events: [] })
    }
    if (url.pathname.endsWith('/sim/sessions') && method === 'GET') {
      const others = Object.entries(this.others).map(([id, state]) => ({ ...this.session(), id, rev: 1, symbols: [state.symbol], state }))
      return json({ sessions: [this.session(), ...others] })
    }
    if (url.pathname.endsWith('/sim/sessions') && method === 'POST') {
      const id = `new${this.created.length + 1}`
      this.created.push(id)
      return json({ session: { ...this.session(), id, rev: 1, state: null }, events: [] })
    }
    const made = this.created.find((id) => url.pathname.endsWith(`/sim/sessions/${id}`) || url.pathname.endsWith(`/sim/sessions/${id}/state`))
    if (made && method === 'DELETE') {
      this.removed.push(made)
      return new Response(null, { status: 204 })
    }
    if (made && method === 'PUT') {
      if (this.newStateFails) return json({ code: 'internal', detail: 'the database is down' }, 500)
      return json({ session: { ...this.session(), id: made, rev: 2 }, events: [] })
    }
    if (url.pathname.endsWith('/sim/sessions/s1/state') && method === 'PUT') {
      if (this.putDelay > 0) await new Promise((resolve) => setTimeout(resolve, this.putDelay))
      const body = JSON.parse(String(init?.body)) as { rev: number; state: ReplayState }
      if (this.conflict || body.rev !== this.rev) {
        this.conflict = false
        this.rev++
        return json({ code: 'conflict', detail: 'stale rev' }, 409)
      }
      this.puts.push(body.state)
      this.blob = body.state
      this.rev++
      return json({ session: this.session(), events: [] })
    }
    if (url.pathname.endsWith('/instrument') && !this.noInstruments) {
      // What a mount asks for an instrument no pane shows: its configuration, market hours and all.
      const symbol = url.searchParams.get('symbol') ?? ''
      const marketHours = { timezone: 'America/New_York', sessions: [{ openDay: 'sun', openTime: '17:00', closeDay: 'fri', closeTime: '17:00' }] }
      return json({ vendor: 'oanda', symbol: symbol.split(':').pop(), displayName: symbol, instrumentType: 'CURRENCY', assetClass: 'forex', displayPrecision: 5, forexPipLocation: -4, marketHours })
    }
    if (url.pathname.endsWith('/getbars')) {
      // The ladder probe asks for one bar; a bar at the cursor answers "stored".
      if (url.searchParams.get('limit') === '1') {
        this.probes.push(`${url.searchParams.get('symbol')} ${url.searchParams.get('resolution')}`)
        const t = CURSOR - H
        return json([{ time: t, open: 0.85, high: 0.851, low: 0.849, close: 0.85, volume: 1 }])
      }
      return json([])
    }
    return json({ code: 'not_found', detail: url.pathname }, 404)
  }) as typeof fetch

  private session() {
    return {
      id: 's1',
      mode: 'replay',
      name: 'Replay',
      createdAt: 0,
      rev: this.rev,
      account: { currency: 'GBP', initialBalance: 10_000, balance: 10_000, unrealizedPnl: 0, equity: 10_000 },
      quotes: {},
      orders: [],
      trades: [],
      symbols: [WALKED],
      state: this.blob
    }
  }
}

function blob(engine: Partial<EngineState> = {}): ReplayState {
  return {
    version: 1,
    vendor: 'oanda',
    symbol: WALKED,
    cursor: CURSOR,
    startedAt: CURSOR - 24 * H,
    base: '1h',
    advance: { interval: '1h', multiple: 1 },
    pauseOnFill: false,
    watches: [],
    engine: {
      initialBalance: 10_000,
      currency: 'GBP',
      balance: 10_000,
      clock: CURSOR,
      nextId: 1,
      quotes: { [WALKED]: { symbol: WALKED, time: CURSOR, bid: 0.85, ask: 0.8502 } },
      orders: [],
      trades: [],
      ...engine
    }
  }
}

/** A one-pane wall the replay can ask what it shows. `setSymbol` is a symbol picked in the
 * search: the pane's symbol changes and nothing is told. The pane's own `setSymbol` is the
 * library's, which the replay calls: it moves the pane and reports it (`onPaneSymbol`) the way
 * ChartPro's `assignSymbol` -> `onSymbolChange` reaches `symbolChanged` in the app. */
function wall(initial = 'EURGBP') {
  let symbol = info(initial)
  const moved: string[] = []
  const hooks: { onPaneSymbol: ((next: SymbolInfo) => void) | null } = { onPaneSymbol: null }
  const pane = {
    id: 'p1',
    getSymbol: () => symbol,
    getPeriod: () => resolutionToPeriod('1h'),
    getChart: () => null,
    setSymbol: (next: SymbolInfo) => {
      symbol = next
      moved.push(next.ticker)
      hooks.onPaneSymbol?.(next)
    }
  }
  const chartPro = {
    getPanes: () => [pane],
    getPane: (id: string) => (id === 'p1' ? pane : null),
    getActivePaneId: () => 'p1',
    getSymbol: () => symbol,
    getPaneSnapshots: () => [{ id: 'p1', symbol } as unknown as PaneSnapshot],
    getSlot: () => null
  }
  return {
    chartPro: chartPro as unknown as KLineChartPro,
    moved,
    hooks,
    setSymbol(ticker: string) {
      symbol = info(ticker)
      return symbol
    }
  }
}

async function mount(server: FakeServer, initial = 'EURGBP') {
  globalThis.fetch = server.fetch
  // The page-wide instrument cache, which another suite in this process may have filled with an
  // answer from its own stub.
  resetInstrumentConfigCache()
  writeIntent(window.sessionStorage, { sessionId: 's1', cursor: CURSOR })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const w = wall(initial)
  const rebuilds: number[] = []
  const controller = await mountBarReplay(w.chartPro, container, bootReplay({ sessionId: 's1', cursor: CURSOR }, '1m'), {
    pluginHost: { invalidateFrom: () => {}, settled: async () => {} } as never,
    levelsController: { invalidate: () => {} },
    notify: { notify: (spec) => ({ ...spec, id: 'n', at: 0, level: 'info', seen: false }) },
    alerts: null,
    rebuild: () => rebuilds.push(Date.now())
  })
  if (!controller) throw new Error('the replay did not mount')
  w.hooks.onPaneSymbol = (next) => controller.symbolChanged('p1', next)
  return { controller, container, rebuilds, w }
}

/** Until `done()` holds or a second passes: the follow is a chain of reads and a write. */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5))
}

let mounted: Array<{ controller: { teardown(): void } }> = []
afterEach(() => {
  for (const m of mounted) m.controller.teardown()
  mounted = []
  document.body.innerHTML = ''
  window.sessionStorage.clear()
})

describe('mountBarReplay following the active pane', () => {
  test('nothing open: the blob for the new instrument at the same cursor is written, then one rebuild', async () => {
    const server = new FakeServer(blob())
    const m = await mount(server)
    mounted.push(m)
    expect(m.container.classList.contains(REPLAY_WALL_CLASS)).toBe(true)
    const writes = server.puts.length

    m.controller.symbolChanged('p1', m.w.setSymbol('EURUSD'))
    await until(() => m.rebuilds.length > 0)

    expect(m.rebuilds.length).toBe(1)
    const sent = server.puts.slice(writes)
    expect(sent.map((s) => s.symbol)).toEqual(['oanda:EURUSD'])
    expect(sent[0].cursor).toBe(CURSOR)
    expect(sent[0].startedAt).toBe(CURSOR - 24 * H)
    // The rebuild reads it back: the intent still names this session at this cursor.
    expect(server.blob.symbol).toBe('oanda:EURUSD')
    expect(JSON.parse(window.sessionStorage.getItem('wd.replay.intent') ?? 'null')).toEqual({ sessionId: 's1', cursor: CURSOR })
    // The new instrument's ladder was probed once, as the mount it rebuilds into would...
    expect(server.probes.filter((p) => p.startsWith('oanda:EURUSD')).length).toBe(4)

    // ...and that mount takes the follow's answer rather than asking again.
    m.controller.teardown()
    mounted = []
    const again = await mount(server, 'EURUSD')
    mounted.push(again)
    expect(server.probes.filter((p) => p.startsWith('oanda:EURUSD')).length).toBe(4)
    expect(document.querySelector('.wd-replay-symbol')?.textContent).toBe('EURUSD')
    expect(again.controller.watches.canWatch('oanda:EURUSD')).toBeNull()
    // The wall shows what it walks: no follow from the mount.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(again.rebuilds).toEqual([])
  })

  test('a stale rev (another tab saved): nothing is written over it, nothing rebuilt, and the controls say to reload', async () => {
    const { PRICE_SOURCE, priceCondition } = await import('../watch/types')
    const server = new FakeServer(blob())
    const m = await mount(server)
    mounted.push(m)
    const writes = server.puts.length
    server.conflict = true
    m.controller.symbolChanged('p1', m.w.setSymbol('EURUSD'))
    await until(() => document.querySelector('.wd-replay-save-problem') !== null)
    expect(m.rebuilds).toEqual([])
    expect(server.puts.length).toBe(writes)
    expect(server.blob.symbol).toBe(WALKED)
    expect(document.querySelector('.wd-replay-save-problem')?.textContent).toContain('This replay was changed in another tab')
    expect(document.querySelector('.wd-replay-notice-text')?.textContent).toContain('reload the page')
    // Nothing more is sent from this tab: a watch placed now is not written over the other tab's.
    const rev = server.rev
    await m.controller.watches.store.create({ source: PRICE_SOURCE, target: WALKED, condition: priceCondition(0.9), name: 'EURGBP 0.9' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(server.rev).toBe(rev)
    expect(server.puts.length).toBe(writes)
  })

  test('a rebuild into the same replay waits for the last save, so its own first save is not taken for another tab\'s', async () => {
    const { PRICE_SOURCE, priceCondition } = await import('../watch/types')
    const server = new FakeServer(blob())
    const m = await mount(server)
    server.putDelay = 30
    const writes = server.puts.length
    // A save still in flight when the wall is rebuilt (a workspace switch, Revert).
    await m.controller.watches.store.create({ source: PRICE_SOURCE, target: WALKED, condition: priceCondition(0.9), name: 'EURGBP 0.9' })
    m.controller.teardown()
    const again = await mount(server)
    mounted.push(again)
    server.putDelay = 0
    await again.controller.watches.store.create({ source: PRICE_SOURCE, target: WALKED, condition: priceCondition(0.95), name: 'EURGBP 0.95' })
    await until(() => server.puts.length >= writes + 2)
    expect(server.puts.length).toBe(writes + 2)
    expect(document.querySelector('.wd-replay-save-problem')).toBeNull()
  })

  test('a save landing after Exit does not put the page back into the replay', async () => {
    const { clearReplay } = await import('./index')
    const { PRICE_SOURCE, priceCondition } = await import('../watch/types')
    const server = new FakeServer(blob())
    const m = await mount(server)
    mounted.push(m)
    const writes = server.puts.length
    // Exit clears the intent; a write the session queued just before it lands just after.
    clearReplay()
    await m.controller.watches.store.create({ source: PRICE_SOURCE, target: WALKED, condition: priceCondition(0.9), name: 'EURGBP 0.9' })
    await until(() => server.puts.length > writes)
    // The intent is written after the PUT answers: give that its turn.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(server.puts.length).toBeGreaterThan(writes)
    expect(window.sessionStorage.getItem('wd.replay.intent')).toBeNull()
  })

  test('a trade open on the instrument walked: nothing written, no rebuild, and the controls say why', async () => {
    const trade = {
      id: 't1',
      symbol: WALKED,
      side: 'buy' as const,
      units: 1000,
      entryPrice: 0.8502,
      openedAt: CURSOR - H,
      orderId: 'o1',
      stopLoss: null,
      takeProfit: null,
      closedAt: null,
      closePrice: null,
      closeReason: null,
      realizedPnl: null,
      label: null
    }
    const server = new FakeServer(blob({ trades: [trade], nextId: 2 }))
    const m = await mount(server)
    mounted.push(m)
    const writes = server.puts.length

    m.controller.symbolChanged('p1', m.w.setSymbol('EURUSD'))
    await until(() => document.querySelector('.wd-replay-notice') !== null)

    const notice = document.querySelector('.wd-replay-notice') as HTMLElement
    expect(notice.textContent).toContain('The replay walks EURGBP, not EURUSD: EURGBP has 1 open trade. Close it to follow EURUSD, or exit the replay.')
    expect((notice.querySelector('.wd-replay-follow') as HTMLButtonElement).disabled).toBe(true)
    // Give a follow every chance to have gone ahead anyway.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(server.puts.slice(writes).every((s) => s.symbol === WALKED)).toBe(true)
    expect(m.rebuilds).toEqual([])
    // Still the replay of EURGBP: the title bar, and its watches.
    expect(document.querySelector('.wd-replay-symbol')?.textContent).toBe('EURGBP')
    expect(m.controller.watches.canWatch('oanda:EURUSD')).toContain('EURGBP')

    // Back on EURGBP: the notice goes.
    m.controller.symbolChanged('p1', m.w.setSymbol('EURGBP'))
    expect(document.querySelector('.wd-replay-notice')).toBeNull()
  })

  test('a wall that comes back with no pane on the instrument walked follows its active pane', async () => {
    // Revert after a follow: the saved layout shows EURGBP, the blob walks EURUSD.
    const server = new FakeServer({ ...blob(), symbol: 'oanda:EURUSD', engine: { ...blob().engine, quotes: {} } })
    const m = await mount(server, 'EURGBP')
    mounted.push(m)
    await until(() => m.rebuilds.length > 0)
    expect(m.rebuilds.length).toBe(1)
    expect(server.blob.symbol).toBe(WALKED)
    expect(server.blob.cursor).toBe(CURSOR)
  })
})

describe('resuming a past replay', () => {
  /** A live wall whose one pane can be moved, as ChartPro's `assignSymbol` moves it. */
  function liveWall(initial: string) {
    let symbol = info(initial)
    const moved: string[] = []
    const pane = {
      id: 'p1',
      getSymbol: () => symbol,
      getPeriod: () => resolutionToPeriod('1h'),
      getChart: () => null,
      setSymbol: (next: SymbolInfo) => {
        symbol = next
        moved.push(next.ticker)
      }
    }
    const chartPro = {
      getPanes: () => [pane],
      getPane: (id: string) => (id === 'p1' ? pane : null),
      getActivePaneId: () => 'p1',
      getSymbol: () => symbol,
      getPaneSnapshots: () => [{ id: 'p1', symbol } as unknown as PaneSnapshot],
      getSlot: () => null
    }
    return { chartPro: chartPro as unknown as KLineChartPro, moved, ticker: () => symbol.ticker }
  }

  function listedSession(server: FakeServer) {
    const [summary] = summarizeSessions([
      { id: 's1', mode: 'replay', name: 'Replay', createdAt: 0, rev: server.rev, account: { currency: 'GBP', initialBalance: 10_000, balance: 10_000, unrealizedPnl: 0, equity: 10_000 }, quotes: {}, orders: [], trades: [], symbols: [WALKED], state: server.blob }
    ])
    return summary
  }

  test('on a wall showing its instrument: the intent names it at its cursor, and the wall is rebuilt once', async () => {
    const server = new FakeServer(blob())
    globalThis.fetch = server.fetch
    const w = liveWall('EURGBP')
    const rebuilds: number[] = []
    await resumeReplay(w.chartPro, listedSession(server), () => rebuilds.push(1))
    expect(rebuilds).toEqual([1])
    expect(w.moved).toEqual([])
    expect(JSON.parse(window.sessionStorage.getItem('wd.replay.intent') ?? 'null')).toEqual({ sessionId: 's1', cursor: CURSOR })
    // Nothing is written: resuming is reading the session back, not changing it.
    expect(server.puts).toEqual([])
  })

  test('from a wall on another instrument: the active pane is put on the replay, so the mount does not follow it away', async () => {
    const server = new FakeServer(blob())
    globalThis.fetch = server.fetch
    resetInstrumentConfigCache()
    const w = liveWall('EURUSD')
    const rebuilds: number[] = []
    await resumeReplay(w.chartPro, listedSession(server), () => rebuilds.push(1))
    expect(w.moved).toEqual(['EURGBP'])
    expect(rebuilds).toEqual([1])

    // The rebuild: the wall the mount sees now shows EURGBP, so the session keeps walking it --
    // left on EURUSD, `followOnMount` would have rewritten the past session onto EURUSD.
    const m = await mount(server, w.ticker())
    mounted.push(m)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(m.rebuilds).toEqual([])
    expect(server.blob.symbol).toBe(WALKED)
    expect(server.blob.cursor).toBe(CURSOR)
  })

  test('a blob this client cannot read is not resumed', async () => {
    const server = new FakeServer(blob())
    const w = liveWall('EURGBP')
    const rebuilds: number[] = []
    const unreadable = { ...listedSession(server), state: null }
    await resumeReplay(w.chartPro, unreadable, () => rebuilds.push(1))
    expect(rebuilds).toEqual([])
    expect(window.sessionStorage.getItem('wd.replay.intent')).toBeNull()
  })

  test('every save is stamped with when it was made: what the Sessions list sorts by', async () => {
    const server = new FakeServer(blob())
    const m = await mount(server)
    mounted.push(m)
    const before = Date.now()
    m.controller.symbolChanged('p1', m.w.setSymbol('EURUSD'))
    await until(() => m.rebuilds.length > 0)
    expect(server.puts.length).toBeGreaterThan(0)
    for (const put of server.puts) expect(put.savedAt).toBeGreaterThanOrEqual(before)
  })
})

describe('switching to another replay from inside one (the controls\' Sessions panel)', () => {
  const OTHER_CURSOR = CURSOR + 48 * H

  async function openPanel(): Promise<HTMLElement[]> {
    const toggle = [...document.querySelectorAll('.wd-replay-toggle')].find((b) => b.textContent === 'Sessions') as HTMLButtonElement
    toggle.click()
    await until(() => document.querySelector('.wd-replay-session') !== null)
    return [...document.querySelectorAll('.wd-replay-session')] as HTMLElement[]
  }
  const resumeIn = (card: HTMLElement): HTMLButtonElement => [...card.querySelectorAll('button')].find((b) => b.textContent === 'Resume') as HTMLButtonElement

  test('lists the other replays, never the one in progress', async () => {
    const server = new FakeServer(blob())
    server.others = { s2: { ...blob(), cursor: OTHER_CURSOR } }
    const m = await mount(server)
    mounted.push(m)
    const cards = await openPanel()
    expect(cards.map((c) => c.dataset.session)).toEqual(['s2'])
  })

  test('another instrument: the pane moves to it, the intent names that replay, and THIS one is not followed onto it', async () => {
    const server = new FakeServer(blob())
    server.others = { s2: { ...blob(), symbol: 'oanda:EURUSD', cursor: OTHER_CURSOR, engine: { ...blob().engine, quotes: {} } } }
    const m = await mount(server)
    mounted.push(m)
    const writes = server.puts.length
    const [card] = await openPanel()
    resumeIn(card).click()
    await until(() => m.rebuilds.length > 0)
    // Give a follow every chance to have gone ahead anyway.
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(m.w.moved).toEqual(['EURUSD'])
    expect(JSON.parse(window.sessionStorage.getItem('wd.replay.intent') ?? 'null')).toEqual({ sessionId: 's2', cursor: OTHER_CURSOR })
    expect(m.rebuilds.length).toBe(1)
    // The replay left still walks EURGBP: the pane moving under it was not a symbol pick to follow.
    expect(server.puts.slice(writes).every((s) => s.symbol === WALKED)).toBe(true)
    expect(server.blob.symbol).toBe(WALKED)
    expect(server.blob.cursor).toBe(CURSOR)
  })

  test('the same instrument: no pane moves, the wall is rebuilt into the other replay', async () => {
    const server = new FakeServer(blob())
    server.others = { s2: { ...blob(), cursor: OTHER_CURSOR } }
    const m = await mount(server)
    mounted.push(m)
    const [card] = await openPanel()
    resumeIn(card).click()
    await until(() => m.rebuilds.length > 0)
    expect(m.w.moved).toEqual([])
    expect(m.rebuilds.length).toBe(1)
    expect(JSON.parse(window.sessionStorage.getItem('wd.replay.intent') ?? 'null')).toEqual({ sessionId: 's2', cursor: OTHER_CURSOR })
  })
})

describe('starting a replay', () => {
  test('one the server will not save is removed again, and the dialog stays to say so', async () => {
    const { startReplayFlow } = await import('./index')
    const server = new FakeServer(blob())
    server.newStateFails = true
    globalThis.fetch = server.fetch
    resetInstrumentConfigCache()
    const w = wall('EURGBP')
    const rebuilds: number[] = []
    const anchor = document.createElement('div')
    document.body.appendChild(anchor)
    await startReplayFlow(w.chartPro, anchor, () => rebuilds.push(1))
    const start = [...document.querySelectorAll<HTMLButtonElement>('.wd-replay-dialog button')].find((b) => b.textContent === 'Start') as HTMLButtonElement
    start.click()
    await until(() => server.removed.length > 0 && start.textContent === 'Start')
    // Made, refused its opening blob, and deleted: no replay left that cannot be opened.
    expect(server.created).toEqual(['new1'])
    expect(server.removed).toEqual(['new1'])
    expect(rebuilds).toEqual([])
    expect(window.sessionStorage.getItem('wd.replay.intent')).toBeNull()
    // The dialog is still open, says why, and can be pressed again.
    expect(document.querySelector('.wd-replay-dialog')).not.toBeNull()
    const said = [...document.querySelectorAll('.wd-replay-dialog-error')].map((e) => e.textContent).filter(Boolean)
    expect(said).toEqual(['Could not start the replay (the database is down). Try again.'])
    expect(start.disabled).toBe(false)
    server.newStateFails = false
    start.click()
    await until(() => rebuilds.length > 0)
    expect(rebuilds).toEqual([1])
    expect(server.created).toEqual(['new1', 'new2'])
    expect(document.querySelector('.wd-replay-dialog')).toBeNull()
  })
})

// A replay that cannot be mounted clears itself and the wall is rebuilt live. Without a word that
// read as the replay closing itself, so the live wall it lands on is told why (`takeReplayNotice`).
describe('a replay that cannot open', () => {
  async function attempt(server: FakeServer, opts: { sessionId?: string; showing?: string } = {}) {
    const sessionId = opts.sessionId ?? 's1'
    globalThis.fetch = server.fetch
    resetInstrumentConfigCache()
    writeIntent(window.sessionStorage, { sessionId, cursor: CURSOR })
    const container = document.createElement('div')
    document.body.appendChild(container)
    const rebuilds: number[] = []
    const controller = await mountBarReplay(wall(opts.showing ?? 'EURGBP').chartPro, container, bootReplay({ sessionId, cursor: CURSOR }, '1m'), {
      pluginHost: { invalidateFrom: () => {}, settled: async () => {} } as never,
      levelsController: { invalidate: () => {} },
      notify: { notify: (spec) => ({ ...spec, id: 'n', at: 0, level: 'info', seen: false }) },
      alerts: null,
      rebuild: () => rebuilds.push(Date.now())
    })
    if (controller) mounted.push({ controller })
    return { controller, container, rebuilds }
  }

  /** It gave up the way the app expects: nothing mounted, no intent left, one rebuild. */
  function expectLeft(r: Awaited<ReturnType<typeof attempt>>): void {
    expect(r.controller).toBeNull()
    expect(r.rebuilds.length).toBe(1)
    expect(window.sessionStorage.getItem('wd.replay.intent')).toBeNull()
    expect(r.container.classList.contains(REPLAY_WALL_CLASS)).toBe(false)
  }

  test('a session the server no longer has: the live wall is told so, once', async () => {
    const r = await attempt(new FakeServer(blob()), { sessionId: 'gone' })
    expectLeft(r)
    expect(takeReplayNotice()).toBe("Couldn't open the replay: it no longer exists")
    // Said once: the next live wall built (a workspace switch, the next exit) says nothing.
    expect(takeReplayNotice()).toBeNull()
  })

  test('a server that will not answer is not mistaken for a deleted replay', async () => {
    const server = new FakeServer(blob())
    server.sessionFails = 500
    expectLeft(await attempt(server))
    expect(takeReplayNotice()).toBe("Couldn't open the replay: the server did not return it")
  })

  test('a blob this client cannot read', async () => {
    expectLeft(await attempt(new FakeServer({ version: 0 } as unknown as ReplayState)))
    expect(takeReplayNotice()).toBe("Couldn't open the replay: its saved state cannot be read")
  })

  test('an instrument with no market hours', async () => {
    // No pane shows EURGBP, and the server has no configuration for it.
    const server = new FakeServer(blob())
    server.noInstruments = true
    expectLeft(await attempt(server, { showing: 'EURUSD' }))
    expect(takeReplayNotice()).toBe("Couldn't open the replay: no market hours for EURGBP")
  })

  test('a replay that opens leaves nothing to say', async () => {
    const r = await attempt(new FakeServer(blob()))
    expect(r.controller).not.toBeNull()
    expect(r.rebuilds).toEqual([])
    expect(takeReplayNotice()).toBeNull()
  })
})
