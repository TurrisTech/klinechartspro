import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { installWindow } from '../plugins/testing'
import type { SimAnswer, SimQuote, SimSnapshot } from './api'
import type { TradingSession } from './session'

// ONE `POST /sim/sessions/{id}/watch` per instrument per session. A pane load used to send
// four and every trade-box open one more; each persisted and returned the whole session to
// change nothing, since the server's watch is set membership.
//
// `fetch` is stubbed rather than the module mocked, the way client/instrumentconfig.test.ts
// does it, with a fake `/sim` that answers the three routes the session touches here. `window`
// does not exist under bun and config.ts reads it at MODULE LOAD, so it is installed before
// the dynamic import below; `document` because a loaded session starts polling (a hidden tab
// never polls, and every test disposes its session, which clears the timer). Each is
// installed only if absent, and removed only if this file installed it: test files share one
// global, and a sibling's `window` (with the `navigator` klinecharts reads at import) must
// survive this one.

const g = globalThis as Record<string, unknown>
const hadWindow = 'window' in g
const hadDocument = 'document' in g
installWindow()
if (!hadDocument) {
  g.document = { visibilityState: 'hidden', addEventListener: () => {}, removeEventListener: () => {} }
}
afterAll(() => {
  if (!hadWindow) delete g.window
  if (!hadDocument) delete g.document
})

const { PaperTradingSession, movingRefusal } = await import('./session')

const ID = 's1'
const EURUSD = 'oanda:EURUSD'
const GBPUSD = 'oanda:GBPUSD'

/** The fake `/sim`: one paper session, a quote per watched instrument whose time moves on
 * every read, and switches for the two ways a watch fails. */
const server = {
  quotes: {} as Record<string, SimQuote>,
  clock: 1_000,
  calls: [] as string[],
  /** The next watch answers 500. */
  failNext: false,
  /** Watches answer 200 without the quote -- a swallowed subscribe/seed failure. */
  withholdQuote: false,
  /** The session list answers 503: the account cannot be loaded. */
  listDown: false,
  /** What a change answers for `saved`: false when the server's store is down. */
  saved: true as boolean | undefined
}

function snapshot(): SimSnapshot {
  server.clock += 1
  for (const quote of Object.values(server.quotes)) quote.time = server.clock
  return {
    id: ID,
    mode: 'paper',
    name: 'Paper',
    createdAt: 1,
    rev: server.clock,
    account: { currency: 'USD', initialBalance: 1, balance: 1, unrealizedPnl: 0, equity: 1 },
    quotes: structuredClone(server.quotes),
    orders: [],
    trades: [],
    symbols: Object.keys(server.quotes)
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status })
}

function route(method: string, path: string, body: unknown): Response {
  if (method === 'GET' && path === '/ohlcv/sim/sessions') {
    if (server.listDown) return json({ code: 'unavailable', detail: 'the server is restarting' }, 503)
    return json({ sessions: [snapshot()] })
  }
  if (method === 'GET' && path === `/ohlcv/sim/sessions/${ID}`) return json({ session: snapshot(), events: [] })
  if (method === 'POST' && path === `/ohlcv/sim/sessions/${ID}/watch`) {
    if (server.failNext) {
      server.failNext = false
      return json({ code: 'internal', detail: 'boom' }, 500)
    }
    const { symbol } = body as { symbol: string }
    if (!server.withholdQuote) server.quotes[symbol] ??= { time: 0, bid: 1.1, ask: 1.2 }
    const answer: SimAnswer = { session: snapshot(), events: [], saved: server.saved }
    return json(answer)
  }
  if (method === 'POST' && path === `/ohlcv/sim/sessions/${ID}/flatten`) {
    const answer: SimAnswer = { session: snapshot(), events: [], saved: server.saved }
    return json(answer)
  }
  return json({ code: 'not_found', detail: `${method} ${path}` }, 404)
}

const pristineFetch = globalThis.fetch
let session: InstanceType<typeof PaperTradingSession>

beforeEach(() => {
  server.quotes = {}
  server.calls = []
  server.failNext = false
  server.withholdQuote = false
  server.listDown = false
  server.saved = true
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString())
    const method = init?.method ?? 'GET'
    server.calls.push(`${method} ${url.pathname}`)
    return route(method, url.pathname, init?.body ? JSON.parse(String(init.body)) : undefined)
  }) as typeof fetch
  session = new PaperTradingSession()
})

afterEach(() => {
  session.dispose()
  globalThis.fetch = pristineFetch
})

const watches = (): number => server.calls.filter((c) => c.endsWith('/watch')).length

describe('PaperTradingSession.watch', () => {
  test('a repeat watch of one instrument sends one POST', async () => {
    await session.watch(EURUSD)
    await session.watch(EURUSD)
    await session.watch(EURUSD)
    expect(watches()).toBe(1)
    expect(session.snapshot.quotes[EURUSD]).toBeDefined()
  })

  test('concurrent callers share the request in flight', async () => {
    await Promise.all([session.watch(EURUSD), session.watch(EURUSD), session.watch(EURUSD)])
    expect(watches()).toBe(1)
  })

  test('each instrument is watched once, on its own', async () => {
    await session.watch(EURUSD)
    await session.watch(GBPUSD)
    await session.watch(EURUSD)
    await session.watch(GBPUSD)
    expect(watches()).toBe(2)
  })

  test('a failed watch rejects and is retried by the next call', async () => {
    server.failNext = true
    await expect(session.watch(EURUSD)).rejects.toThrow('boom')
    await session.watch(EURUSD)
    await session.watch(EURUSD)
    expect(watches()).toBe(2)
    expect(session.snapshot.quotes[EURUSD]).toBeDefined()
  })

  test('a 200 without the quote is not a watch that took: the next call retries', async () => {
    server.withholdQuote = true
    await session.watch(EURUSD) // resolves, as it always did -- callers see no change
    await session.watch(EURUSD)
    expect(watches()).toBe(2)
    server.withholdQuote = false
    await session.watch(EURUSD)
    await session.watch(EURUSD)
    expect(watches()).toBe(3)
  })
})

describe('PaperTradingSession.quote', () => {
  test('reads the account fresh every time, while watching only once', async () => {
    const first = await session.quote(EURUSD)
    const second = await session.quote(EURUSD)
    expect(watches()).toBe(1)
    expect(server.calls.filter((c) => c === `GET /ohlcv/sim/sessions/${ID}`).length).toBe(2)
    expect(first).toBeDefined()
    expect(second?.time).toBeGreaterThan(first?.time ?? Number.POSITIVE_INFINITY)
    // The fresh read is the session's state too, not only the answer.
    expect(session.snapshot.quotes[EURUSD]).toEqual(second as SimQuote)
  })

  test('after a plain watch, the quote is newer than the watch reply', async () => {
    await session.watch(EURUSD)
    const watched = session.snapshot.quotes[EURUSD]?.time ?? Number.POSITIVE_INFINITY
    const quote = await session.quote(EURUSD)
    expect(watches()).toBe(1)
    expect(quote?.time).toBeGreaterThan(watched)
  })
})

describe('PaperTradingSession.load', () => {
  test('a load that fails is said, not kept: the next try loads again, and every load that lands is told', async () => {
    server.listDown = true
    const heard: Array<string | null> = []
    session.subscribe(() => heard.push(session.loadError))
    let loads = 0
    session.onLoaded(() => loads++)
    await expect(session.load()).rejects.toThrow('the server is restarting')
    expect(session.ready).toBe(false)
    expect(session.loadError).toBe('the server is restarting')
    // The panel was told, so it can say why instead of "Connecting…".
    expect(heard).toEqual(['the server is restarting'])
    // An action meanwhile tries the load again rather than rejecting with the cached failure.
    await expect(session.watch(EURUSD)).rejects.toThrow('the server is restarting')
    expect(server.calls.filter((c) => c === 'GET /ohlcv/sim/sessions').length).toBe(2)
    server.listDown = false
    session.retry()
    await session.load()
    expect(session.ready).toBe(true)
    expect(session.loadError).toBeNull()
    expect(loads).toBe(1)
  })
})

describe('PaperTradingSession.unsaved', () => {
  test('a change the server applied but could not store is said until one is stored', async () => {
    await session.load()
    await session.quote(EURUSD) // the one watch; later quotes are reads
    expect(session.unsaved).toBe(false)
    server.saved = false
    await session.flatten()
    expect(session.unsaved).toBe(true)
    // A read says nothing about storing: the warning stands, though the store is back.
    server.saved = true
    await session.quote(EURUSD)
    expect(server.calls.at(-1)).toBe(`GET /ohlcv/sim/sessions/${ID}`)
    expect(session.unsaved).toBe(true)
    await session.flatten()
    expect(session.unsaved).toBe(false)
  })
})

describe('PaperTradingSession.moving', () => {
  test('never set: the live market has no advance to wait for, so no action is held up', async () => {
    await session.load()
    await session.quote(EURUSD)
    await session.flatten()
    // As every trading surface sees it: through the seam.
    const seam: TradingSession = session
    expect(seam.moving).toBeUndefined()
    expect(movingRefusal(seam)).toBeNull()
  })
})
