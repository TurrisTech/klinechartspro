import { describe, expect, test } from 'bun:test'
import { installWindow } from '../plugins/testing'
import type { AlertHit, AlertSearch, SearchOptions } from '../alerts/search'
import type { Alert } from '../alerts/types'

// THE LOOK-AHEAD: the session asks for the next alert as soon as an advance lands, and a Next
// alert pressed later takes that answer instead of searching. These hold when an answer may be
// reused -- the same alerts, an `after` at or past where it searched and short of what it found
// -- and that a Stop, an edit or a superseding search never leaves a wrong one behind.

installWindow()
const { ReplayAlerts } = await import('./alerts')

const H = 3_600_000

function alert(id: string, rule: unknown = { left: { kind: 'bar', interval: '1h', field: 'close' }, op: '>', right: { value: 1 } }): Alert {
  return {
    id, kind: 'client', name: id, note: '', enabled: true, symbol: 'oanda:EURUSD', rule: rule as Alert['rule'],
    trigger: 'level', repeat: 'always', cooldownMs: 0, createdAt: 0, updatedAt: 0, armedAt: 0, status: 'armed', lastFiredAt: null, fireCount: 0
  }
}

/** A search that triggers at fixed instants, counting its calls; `gate` holds each call open
 * until the test releases it. */
class FakeSearch {
  calls: Array<{ after: number; until: number }> = []
  running = 0
  maxRunning = 0
  gate: Promise<void> | null = null
  constructor(private readonly at: number[]) {}
  async next(a: Alert, after: number, until: number, options: SearchOptions = {}): Promise<AlertHit | null> {
    this.calls.push({ after, until })
    this.running++
    this.maxRunning = Math.max(this.maxRunning, this.running)
    try {
      options.onProgress?.(after + H)
      if (this.gate) await this.gate
      if (options.shouldStop?.()) return null
      const hit = this.at.find((t) => t > after && t <= until)
      return hit === undefined ? null : { alert: a, at: hit, instant: { at: hit, observation: {} } as never }
    } finally {
      this.running--
    }
  }
}

const progress = (stop = () => false) => ({ reached: [] as number[], shouldStop: stop, onProgress(r: number) { this.reached.push(r) } })
const settle = async (turns = 10) => {
  for (let i = 0; i < turns; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}
/** Where each search started: a chain searches on from each trigger it found. */
const starts = (search: FakeSearch) => search.calls.map((c) => c.after / H)

function book(at: number[], list: Alert[] = [alert('a')]) {
  const search = new FakeSearch(at)
  const alerts = { list }
  const replay = new ReplayAlerts(() => alerts.list, search as unknown as AlertSearch)
  return { replay, search, alerts }
}

describe('ReplayAlerts look-ahead', () => {
  test('a Next alert after the look-ahead takes its answer without searching again', async () => {
    const { replay, search } = book([5 * H, 9 * H])
    replay.prefetch(0, 100 * H)
    await settle()
    // The chain: from the cursor, then from each trigger it found, until nothing is left.
    expect(starts(search)).toEqual([0, 5, 9])
    expect((await replay.next(0, 100 * H, progress()))?.effective).toBe(5 * H)
    expect((await replay.next(5 * H, 100 * H, progress()))?.effective).toBe(9 * H)
    expect(await replay.next(9 * H, 100 * H, progress())).toBeNull()
    expect(starts(search)).toEqual([0, 5, 9])
  })

  test('a look-ahead says where it found the next alert, for reading ahead what a press lands on', async () => {
    const { replay, search } = book([5 * H, 9 * H])
    expect(await replay.prefetch(0, 100 * H)).toBe(5 * H)
    // From a later cursor short of the hit: the same chain, the same answer.
    expect(await replay.prefetch(2 * H, 100 * H)).toBe(5 * H)
    expect(await replay.prefetch(5 * H, 100 * H)).toBe(9 * H)
    expect(await replay.prefetch(9 * H, 100 * H)).toBeNull()
    expect(starts(search)).toEqual([0, 5, 9])
    // Superseded before it answered: nothing to read ahead for.
    const fresh = book([5 * H])
    fresh.search.gate = new Promise(() => {})
    const first = fresh.replay.prefetch(20 * H, 100 * H)
    void fresh.replay.prefetch(10 * H, 100 * H)
    expect(await first).toBeNull()
  })

  test('still good from a later cursor short of the hit; not from one at or past it', async () => {
    const { replay, search } = book([5 * H, 9 * H])
    replay.prefetch(0, 100 * H)
    expect((await replay.next(2 * H, 100 * H, progress()))?.effective).toBe(5 * H)
    expect((await replay.next(5 * H, 100 * H, progress()))?.effective).toBe(9 * H)
    // Never a search from a cursor inside the chain: from its start and its triggers only.
    expect(starts(search)).toEqual([0, 5, 9])
  })

  test('nothing ahead is an answer too, from any later cursor with the same end', async () => {
    const { replay, search } = book([])
    replay.prefetch(0, 100 * H)
    expect(await replay.next(3 * H, 100 * H, progress())).toBeNull()
    expect(search.calls).toHaveLength(1)
    // A different end is a different question.
    expect(await replay.next(3 * H, 200 * H, progress())).toBeNull()
    expect(search.calls).toHaveLength(2)
  })

  test('an edited rule, or another alert switched on, makes it stale', async () => {
    const { replay, search, alerts } = book([5 * H])
    replay.prefetch(0, 100 * H)
    await replay.next(0, 100 * H, progress())
    alerts.list = [alert('a', { left: { kind: 'bar', interval: '1h', field: 'close' }, op: '<', right: { value: 1 } })]
    await replay.next(0, 100 * H, progress())
    alerts.list = [...alerts.list, alert('b')]
    await replay.next(0, 100 * H, progress())
    // From the cursor again after each edit: one, one, then one per alert of the two-alert list.
    expect(search.calls.filter((c) => c.after === 0)).toHaveLength(1 + 1 + 2)
  })

  test('a press while it runs waits for it, and sees its progress', async () => {
    const { replay, search } = book([5 * H])
    let release = () => {}
    search.gate = new Promise((resolve) => {
      release = resolve
    })
    replay.prefetch(0, 100 * H)
    const p = progress()
    const answer = replay.next(0, 100 * H, p)
    await settle()
    expect(p.reached).toEqual([H])
    release()
    expect((await answer)?.effective).toBe(5 * H)
    // It joined the running search rather than starting its own.
    expect(search.calls.filter((c) => c.after === 0)).toHaveLength(1)
  })

  test("a Stop while waiting stops it, and its null is not kept as 'nothing ahead'", async () => {
    const { replay, search } = book([5 * H])
    let release = () => {}
    search.gate = new Promise((resolve) => {
      release = resolve
    })
    replay.prefetch(0, 100 * H)
    let stop = false
    const answer = replay.next(0, 100 * H, progress(() => stop))
    stop = true
    release()
    expect(await answer).toBeNull()
    search.gate = null
    // Searched again, not answered from the stopped one.
    const before = search.calls.length
    expect((await replay.next(0, 100 * H, progress()))?.effective).toBe(5 * H)
    expect(search.calls).toHaveLength(before + 1)
  })

  test('a search that fails is no answer: a press waiting on it is told, the look-ahead says nothing, and the next press searches again', async () => {
    const { replay, search } = book([5 * H])
    const found = search.next.bind(search)
    let down = true
    search.next = async (a, after, until, options) => {
      if (down) throw new Error('network down')
      return found(a, after, until, options)
    }
    // A look-ahead that failed is only a press that will search for itself.
    expect(await replay.prefetch(0, 100 * H)).toBeNull()
    // A press joining a search that then fails is told so -- never "nothing ahead".
    replay.prefetch(0, 100 * H)
    await expect(replay.next(0, 100 * H, progress())).rejects.toThrow('network down')
    down = false
    expect((await replay.next(0, 100 * H, progress()))?.effective).toBe(5 * H)
  })

  test('it keeps ALERTS_AHEAD triggers found ahead of the cursor, topped up after each press', async () => {
    const { ALERTS_AHEAD } = await import('./alerts')
    const { replay, search } = book(Array.from({ length: 12 }, (_, k) => (k + 1) * H))
    replay.prefetch(0, 100 * H)
    await settle()
    expect(starts(search)).toEqual(Array.from({ length: ALERTS_AHEAD }, (_, k) => k))
    // A press takes the first at once, and the session's next look-ahead tops the chain up.
    expect((await replay.next(0, 100 * H, progress()))?.effective).toBe(H)
    expect(search.calls).toHaveLength(ALERTS_AHEAD)
    replay.prefetch(H, 100 * H)
    await settle()
    expect(starts(search)).toEqual(Array.from({ length: ALERTS_AHEAD + 1 }, (_, k) => k))
  })

  test("a Step past the chain's end starts another from the cursor rather than search the gap", async () => {
    const { replay, search } = book(Array.from({ length: 12 }, (_, k) => (k + 1) * H))
    replay.prefetch(0, 100 * H)
    await settle()
    search.calls.length = 0
    expect(await replay.prefetch(50 * H, 100 * H)).toBeNull()
    expect(starts(search)).toEqual([50])
  })

  test('every enabled alert counts, on whatever instrument it watches -- not only the one replayed', async () => {
    // The Alerts list as the store hands it over: EURUSD's alert and EURGBP's, the replay on either.
    const usd = alert('usd')
    const gbp = { ...alert('gbp'), symbol: 'oanda:EURGBP' }
    const search = new FakeSearch([5 * H])
    const searched: string[] = []
    const next = search.next.bind(search)
    search.next = (a, after, until, options) => {
      searched.push(a.symbol)
      return next(a, after, until, options)
    }
    const replay = new ReplayAlerts(() => [usd, gbp], search as unknown as AlertSearch)
    expect(replay.count()).toBe(2)
    const hit = await replay.next(0, 100 * H, progress())
    expect(hit).toMatchObject({ effective: 5 * H })
    expect(new Set(searched)).toEqual(new Set(['oanda:EURUSD', 'oanda:EURGBP']))
    // The stop names its alert's own instrument, for the notification.
    expect(['oanda:EURUSD', 'oanda:EURGBP']).toContain(hit?.symbol ?? 'none')
  })

  test('one search at a time: a superseded look-ahead is stopped before the next starts', async () => {
    const { replay, search } = book([5 * H, 50 * H])
    let release = () => {}
    search.gate = new Promise((resolve) => {
      release = resolve
    })
    replay.prefetch(0, 100 * H)
    await settle()
    // The cursor stepped past what that one will find: a new one, from there.
    replay.prefetch(10 * H, 100 * H)
    release()
    search.gate = null
    expect((await replay.next(10 * H, 100 * H, progress()))?.effective).toBe(50 * H)
    expect(search.maxRunning).toBe(1)
  })
})

describe('ReplayAlerts in quiet hours', () => {
  test('a trigger in quiet hours is passed over: Next alert lands on the first one outside them', async () => {
    const search = new FakeSearch([5 * H, 9 * H, 14 * H])
    // Quiet from 4h to 10h of this test's clock.
    const quiet = { hours: [4 * H, 10 * H] as [number, number] }
    const silenced = (at: number) => at >= quiet.hours[0] && at < quiet.hours[1]
    const replay = new ReplayAlerts(() => [alert('a')], search as unknown as AlertSearch, async () => null, silenced)
    expect((await replay.next(0, 100 * H, progress()))?.effective).toBe(14 * H)
    // The silenced triggers are still links of the chain: the next search started from each.
    expect(starts(search)).toEqual([0, 5, 9])
    expect(await replay.prefetch(0, 100 * H)).toBe(14 * H)
    await settle()
    const searched = starts(search)
    // Hours changed: the same chain answers, with no search.
    quiet.hours = [0, 0]
    expect((await replay.next(0, 100 * H, progress()))?.effective).toBe(5 * H)
    expect(starts(search)).toEqual(searched)
  })

  test('the look-ahead keeps its triggers ahead OUTSIDE quiet hours', async () => {
    const at = Array.from({ length: 12 }, (_, i) => (i + 1) * H)
    const search = new FakeSearch(at)
    // Every odd hour is quiet.
    const replay = new ReplayAlerts(() => [alert('a')], search as unknown as AlertSearch, async () => null, (t) => (t / H) % 2 === 1)
    replay.prefetch(0, 100 * H)
    await settle(40)
    // Five even hours ahead: 2, 4, 6, 8, 10 -- found by searching through 10.
    expect(starts(search).at(-1)).toBe(9)
  })
})
