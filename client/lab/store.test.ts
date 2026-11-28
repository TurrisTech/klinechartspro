import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { installWindow } from '../plugins/testing'

// THE SAVED STRATEGIES ACROSS TABS. Each tab of the dashboard holds its own copy of the
// /preferences document (client/preferences.ts: read once, written by a debounced PUT behind the
// document's revision), and a store tells the other tabs of this browser of a save on a
// BroadcastChannel. Here every tab is a store over a copy of that module of its own (bun keys a
// module by its specifier, query included), all of them over one fake server with appstate.py's
// revision rules, so a write that loses the race is answered 412 and made again on what won.
//
// `window` must exist before config.ts loads, and `fetch` is put back after this file: bun runs
// every test file in one process (client/preferences.test.ts says why both matter).
installWindow()
const pristineFetch = globalThis.fetch
const { StrategyStore, localPersistence, preferencesPersistence } = await import('./store')
const { rank85Strategy } = await import('./model')
const { NOW } = await import('./testdata')

import type { Strategy } from './model'

const server = {
  data: {} as Record<string, unknown>,
  revision: 1,
  conflicts: 0,
  /** What happened, in order: `GET`, `PUT`, `PUT 412`. */
  log: [] as string[]
}

function resetServer(): void {
  Object.assign(server, { data: {}, revision: 1, conflicts: 0, log: [] })
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  if (!new URL(String(input)).pathname.endsWith('/preferences')) return json(404, { code: 'not_found', detail: 'not faked here' })
  if ((init?.method ?? 'GET') === 'GET') {
    server.log.push('GET')
    return json(200, { data: structuredClone(server.data), revision: server.revision })
  }
  const ifMatch = new Headers(init?.headers).get('If-Match')
  if (ifMatch !== null && Number(ifMatch.replace(/"/g, '')) !== server.revision) {
    server.conflicts += 1
    server.log.push('PUT 412')
    return json(412, { code: 'conflict', detail: 'revision moved' })
  }
  server.log.push('PUT')
  server.data = (JSON.parse(String(init?.body)) as { data: Record<string, unknown> }).data
  server.revision += 1
  return json(200, { data: structuredClone(server.data), revision: server.revision })
}) as typeof fetch

afterAll(() => {
  globalThis.fetch = pristineFetch
})

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** preferences.ts's debounce, which every write waits out. */
const DEBOUNCE_MS = 500

let copies = 0
const tabs: Array<{ prefs: typeof import('../preferences'); store: InstanceType<typeof StrategyStore> }> = []
// Every write out before the next test resets the server, a failed test's too.
afterEach(async () => {
  await settled()
  for (const t of tabs.splice(0)) t.store.dispose()
})

/** A tab of the dashboard: its own copy of preferences.ts, and a store over it that has read the set. */
async function tab(): Promise<InstanceType<typeof StrategyStore>> {
  copies += 1
  const prefs = (await import(`../preferences?copy=lab-${copies}`)) as typeof import('../preferences')
  const store = new StrategyStore(preferencesPersistence(prefs))
  tabs.push({ prefs, store })
  await store.load()
  return store
}

/** Every tab's writes out and answered. */
async function settled(): Promise<void> {
  await sleep(DEBOUNCE_MS + 50)
  for (const t of tabs) await t.prefs.settled()
}

async function until(done: () => boolean, ms = 3_000): Promise<void> {
  for (let waited = 0; waited < ms && !done(); waited += 10) await sleep(10)
}

function named(name: string): Strategy {
  const s = rank85Strategy(NOW)
  s.name = name
  return s
}

describe('a save, as another tab hears of it', () => {
  // A dashboard's "Saved strategy" pane reads the set again when it is told of a save, and runs
  // what it reads (plugin.ts). Told before the write had gone out, it read the set as it was
  // BEFORE the save, and ran the old version until the next word.
  test('a tab that reads the set on the word reads what was saved, and a deleted one gone', async () => {
    resetServer()
    const here = await tab()
    const other = await tab()
    const heard: Array<string | null> = []
    other.onRemoteChange(async (message) => {
      await other.load(true)
      heard.push(other.get(message.id)?.name ?? null)
    })

    const s = named('First')
    here.save(s, NOW)
    await until(() => heard.length === 1)
    here.save({ ...s, name: 'Second' }, NOW + 1)
    await until(() => heard.length === 2)
    here.remove(s.id)
    await until(() => heard.length === 3)

    expect(heard).toEqual(['First', 'Second', null])
    // Each word came after the write it is about, and the read it started after that.
    expect(server.log).toEqual(['GET', 'GET', 'PUT', 'GET', 'PUT', 'GET', 'PUT', 'GET'])
  })
})

describe('two tabs saving at once', () => {
  // Each tab wrote the index whole, from its own list: the write that landed second, made again
  // on the first one's document after its 412, put back its own list and dropped the other's
  // new strategy from the index (its document stayed, listed nowhere).
  test('two tabs saving new strategies at about the same time both keep theirs', async () => {
    resetServer()
    const one = await tab()
    const two = await tab()
    one.save(named('One'), NOW)
    two.save(named('Two'), NOW)
    await settled()

    // The second write lost the race and was made again on the first one's document.
    expect(server.conflicts).toBe(1)
    const reader = await tab()
    expect(reader.list().map((s) => s.name)).toEqual(['One', 'Two'])
  })

  test('a delete in one tab and a save in another keep each other', async () => {
    resetServer()
    const first = await tab()
    const kept = named('Kept')
    const gone = named('Gone')
    first.save(kept, NOW)
    first.save(gone, NOW)
    await settled()

    // The delete is written second, so it is the one made again on the other tab's document.
    const one = await tab()
    const two = await tab()
    const added = named('New')
    one.save(added, NOW)
    two.remove(gone.id)
    await settled()

    expect(server.conflicts).toBe(1)
    expect((server.data.strategies as { order: string[] }).order).toEqual([kept.id, added.id])
    const reader = await tab()
    expect(reader.list().map((s) => s.name)).toEqual(['Kept', 'New'])
  })

  test('in this browser’s storage too, two tabs saving new strategies both keep theirs', async () => {
    const map = new Map<string, string>()
    const storage = {
      get length() {
        return map.size
      },
      key: (i: number) => [...map.keys()][i] ?? null,
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
      clear: () => map.clear()
    } as Storage
    const stores = [new StrategyStore(localPersistence(() => storage)), new StrategyStore(localPersistence(() => storage))]
    try {
      const [one, two] = stores
      await one.load()
      await two.load()
      one.save(named('One'), NOW)
      two.save(named('Two'), NOW)
      const reader = new StrategyStore(localPersistence(() => storage))
      stores.push(reader)
      await reader.load()
      expect(reader.list().map((s) => s.name)).toEqual(['One', 'Two'])
    } finally {
      for (const s of stores) s.dispose()
    }
  })
})

describe('a read of the set between a save and its write', () => {
  // The page reads the set again whenever another tab saves (plugin.ts), and a Save is written
  // half a second later (preferences.ts' debounce). A read in between found the set without the
  // save: the page dropped its new strategy from its list -- the Lab's editor then held it as
  // never saved -- and the next save wrote an index without it. A delete came back the same way.
  test('keeps what this page saved, and the next save still lists it', async () => {
    resetServer()
    const here = await tab()
    here.save(named('Mine'), NOW)
    await here.load(true)
    expect(here.list().map((s) => s.name)).toEqual(['Mine'])

    await settled()
    here.save(named('Next'), NOW)
    await settled()
    const reader = await tab()
    expect(reader.list().map((s) => s.name)).toEqual(['Mine', 'Next'])
  })

  test('and a delete stays deleted', async () => {
    resetServer()
    const here = await tab()
    const gone = named('Gone')
    here.save(gone, NOW)
    await settled()
    here.remove(gone.id)
    await here.load(true)
    expect(here.get(gone.id)).toBeNull()
    expect(here.list()).toEqual([])
  })

  test('once written, a save is no longer laid over what is read: a delete elsewhere is seen', async () => {
    resetServer()
    const here = await tab()
    const mine = named('Mine')
    here.save(mine, NOW)
    await settled()

    const other = await tab()
    other.remove(mine.id)
    await settled()
    await here.load(true)
    expect(here.get(mine.id)).toBeNull()
    expect(here.list()).toEqual([])
  })
})
