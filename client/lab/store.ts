// THE SAVED STRATEGIES: this account's, kept where its workspaces and alerts are -- `/preferences`
// where the server has it, this browser's localStorage where it does not.
//
// One key PER STRATEGY plus an index, for the reason client/workspaces/store.ts gives: the
// document resolves a conflict by replaying only the keys a write carried, so two tabs saving
// two different strategies merge instead of one dropping the other. The index is the one key every
// save and delete writes, so it is written as an EDIT BY ID on the index as stored when the write
// goes out (preferences.ts `updatePreference`, made again after a 412): an id another tab stored
// meanwhile is kept. Until 2026-11-28 each tab wrote its own list whole, and of two tabs saving
// new strategies at about the same time the second dropped the first one's from the index.
//
//   strategies        -> { version, order: string[] }        (the index)
//   strategy.<id>     -> the strategy (model.ts `Strategy`)
//
// SAVING IS EXPLICIT, as a workspace's is: the lab edits a draft and nothing reaches storage
// until Save. What a wall pane or an alert reads is the SAVED strategy, so an experiment in the
// lab changes nothing else until it is kept. A save is announced on a BroadcastChannel, so a
// dashboard open in another tab of this browser redraws a pane showing that strategy at once --
// announced once it is WRITTEN, because that tab reads the set again on the word: told sooner (the
// write waits out preferences.ts' debounce), it read the set as it was before the save and ran the
// old version, until 2026-11-28.
//
// The whole /preferences document is one 64 KiB blob shared with every workspace and the
// alerts (appstate.py MAX_PREFERENCES_BYTES), so the set is capped and a strategy's size checked.

import { hasFeature } from '../capabilities'
import { loadPreferences, preferencesLoaded, refreshPreferences, updatePreference } from '../preferences'
import { readStrategy, type Strategy } from './model'

const INDEX_KEY = 'strategies'
const DOC_PREFIX = 'strategy.'
const LOCAL_PREFIX = 'wd.lab.'
const INDEX_VERSION = 1

const MAX_STRATEGIES = 24
/** A strategy larger than this is refused: a handful of them would fill the shared document. */
const MAX_STRATEGY_BYTES = 12_000

/** Where the set lives. */
export interface StrategyPersistence {
  /** Every stored key under the prefix, and the index. `fresh` reads past any page cache. */
  load(fresh: boolean): Promise<Record<string, unknown>>
  /** Write `apply(stored)` under `key`, where `stored` is the key's value when the write goes out
   * (again after a conflict) -- `undefined` removes the key -- then call `written`. */
  update(key: string, apply: (stored: unknown) => unknown, written: () => void): void
}

/** What the store reads and writes /preferences through: preferences.ts, or a copy of it per tab
 * (store.test.ts). */
interface PreferencesAccess {
  loadPreferences(): Promise<Record<string, unknown>>
  refreshPreferences(): Promise<Record<string, unknown>>
  preferencesLoaded(): boolean
  updatePreference(key: string, apply: (stored: unknown) => unknown, written?: (stored: unknown) => void): void
}

const PREFERENCES: PreferencesAccess = { loadPreferences, refreshPreferences, preferencesLoaded, updatePreference }

export function preferencesPersistence(prefs: PreferencesAccess = PREFERENCES): StrategyPersistence {
  return {
    load: async (fresh) => {
      const data = fresh ? await prefs.refreshPreferences() : await prefs.loadPreferences()
      // A failed read answers `{}`, which would read as "no strategies" -- and the next save
      // would write an index over the stored one.
      if (!prefs.preferencesLoaded()) throw new Error('the preferences store could not be read')
      return data
    },
    // `written` once the server has confirmed the PUT carrying it; never for a write it refused.
    update: (key, apply, written) => prefs.updatePreference(key, apply, written)
  }
}

export function localPersistence(storage: () => Storage | null = () => window.localStorage): StrategyPersistence {
  return {
    load: async () => {
      const out: Record<string, unknown> = {}
      let s: Storage | null = null
      try {
        s = storage()
      } catch {
        return out
      }
      if (!s) return out
      for (let i = 0; i < s.length; i++) {
        const key = s.key(i)
        if (!key?.startsWith(LOCAL_PREFIX)) continue
        // Only the store's own keys: the page keeps its settings under the same prefix
        // (`wd.lab.current`, `wd.lab.tab`...), plain strings that are not JSON. Each entry is read
        // on its own, so one that does not parse cannot hide the rest -- which until 2026-10-20 it
        // did, depending on the order the browser listed the keys in.
        const name = key.slice(LOCAL_PREFIX.length)
        if (name !== INDEX_KEY && !name.startsWith(DOC_PREFIX)) continue
        try {
          const raw = s.getItem(key)
          if (raw) out[name] = JSON.parse(raw)
        } catch {
          // An unreadable entry reads as absent.
        }
      }
      return out
    },
    // Synchronous, and every tab of this browser shares the one storage: read, edit, write.
    update: (key, apply, written) => {
      const name = `${LOCAL_PREFIX}${key}`
      try {
        const s = storage()
        if (!s) return
        let stored: unknown
        try {
          const raw = s.getItem(name)
          stored = raw ? JSON.parse(raw) : undefined
        } catch {
          // An unreadable entry reads as absent, as `load` reads it.
        }
        const next = apply(stored)
        if (next === undefined) s.removeItem(name)
        else s.setItem(name, JSON.stringify(next))
      } catch (err) {
        console.warn('[lab] could not save to localStorage', err)
        return
      }
      written()
    }
  }
}

function defaultPersistence(): StrategyPersistence {
  return hasFeature('preferences') ? preferencesPersistence() : localPersistence()
}

/** The channel a save is announced on, to other tabs of this browser. */
const CHANNEL = 'wd-strategy-lab'

interface SavedMessage {
  kind: 'saved' | 'removed'
  id: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** One change to the set, by id: made on this page's copy at once, on the stored set when it is
 * written, and on every read of the set until then. */
type Edit = { kind: 'saved'; id: string; strategy: Strategy } | { kind: 'removed'; id: string }

/** The ids an index lists, in order, whatever else it holds. */
function indexOrder(index: unknown): string[] {
  return isRecord(index) && Array.isArray(index.order) ? index.order.filter((id): id is string => typeof id === 'string') : []
}

/** `edit` on an index's ids: every other id in it is kept where it is. */
function editOrder(order: string[], edit: Edit): string[] {
  if (edit.kind === 'removed') return order.filter((id) => id !== edit.id)
  return order.includes(edit.id) ? order : [...order, edit.id]
}

export class StrategyStore {
  private rows = new Map<string, Strategy>()
  private order: string[] = []
  /** This page's saves and deletes not yet confirmed written, in order. */
  private unwritten: Edit[] = []
  private readonly listeners = new Set<(id: string | null) => void>()
  /** Set when the stored set could not be read. Nothing is written then. */
  loadError = ''
  private channel: BroadcastChannel | null = null

  constructor(private readonly persistence: StrategyPersistence = defaultPersistence()) {
    try {
      this.channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(CHANNEL)
    } catch {
      this.channel = null
    }
  }

  /** Read the stored set. `fresh` reads past the page's copy of /preferences (another tab may
   * have saved since). A stored strategy that no longer reads is dropped with a warning. */
  async load(fresh = false): Promise<void> {
    let data: Record<string, unknown>
    try {
      data = await this.persistence.load(fresh)
      this.loadError = ''
    } catch (err) {
      console.warn('[lab] could not read the saved strategies', err)
      this.loadError = 'Your saved strategies could not be read, so nothing is saved until they are. Reload the page to try again.'
      data = {}
    }
    const order = indexOrder(data[INDEX_KEY])
    this.rows.clear()
    for (const id of order) {
      const strategy = readStrategy(data[`${DOC_PREFIX}${id}`])
      if (strategy) this.rows.set(id, strategy)
      else console.warn(`[lab] dropping saved strategy ${id}: it no longer reads`)
    }
    this.order = order.filter((id) => this.rows.has(id))
    // What this page saved or deleted and has not yet written is not in what was read. Laid over
    // it, a read landing between a Save and its write -- another tab's word, inside preferences.ts'
    // debounce -- keeps the save (and a delete deleted): until 2026-11-28 the page dropped its new
    // strategy from its list, and the Lab's editor then held it as never saved.
    for (const edit of this.unwritten) this.apply(edit)
    this.emit(null)
  }

  list(): Strategy[] {
    return this.order.map((id) => this.rows.get(id) as Strategy)
  }

  get(id: string): Strategy | null {
    return this.rows.get(id) ?? null
  }

  /** Keep `strategy`. Throws with a reason the editor can show when it cannot. */
  save(strategy: Strategy, now = Date.now()): Strategy {
    if (this.loadError) throw new Error(this.loadError)
    if (!this.rows.has(strategy.id) && this.rows.size >= MAX_STRATEGIES) {
      throw new Error(`${MAX_STRATEGIES} strategies are saved already: delete one first`)
    }
    const saved: Strategy = { ...structuredClone(strategy), updatedAt: now }
    const bytes = JSON.stringify(saved).length
    if (bytes > MAX_STRATEGY_BYTES) throw new Error(`this strategy is ${(bytes / 1000).toFixed(1)} kB, over the ${MAX_STRATEGY_BYTES / 1000} kB a saved one may be`)
    const edit: Edit = { kind: 'saved', id: saved.id, strategy: saved }
    this.apply(edit)
    this.write(edit)
    this.emit(saved.id)
    return saved
  }

  remove(id: string): void {
    if (this.loadError) throw new Error(this.loadError)
    if (!this.rows.has(id)) return
    const edit: Edit = { kind: 'removed', id }
    this.apply(edit)
    this.write(edit)
    this.emit(id)
  }

  /** Called with every save or removal made in another tab of this browser. A store never hears
   * its own (a BroadcastChannel delivers to every OTHER channel of the name, in this page too):
   * those are `onChange`'s. */
  onRemoteChange(listener: (message: SavedMessage) => void): () => void {
    const channel = this.channel
    if (!channel) return () => {}
    const handler = (event: MessageEvent): void => {
      const data = event.data as SavedMessage
      if (data && (data.kind === 'saved' || data.kind === 'removed') && typeof data.id === 'string') listener(data)
    }
    channel.addEventListener('message', handler)
    return () => channel.removeEventListener('message', handler)
  }

  /** Called with every change this store makes: a save or a removal with its strategy's id, a
   * read of the stored set with null. */
  onChange(listener: (id: string | null) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  dispose(): void {
    this.channel?.close()
    this.channel = null
    this.listeners.clear()
  }

  /** `edit` on this page's copy. */
  private apply(edit: Edit): void {
    if (edit.kind === 'saved') this.rows.set(edit.id, edit.strategy)
    else this.rows.delete(edit.id)
    this.order = editOrder(this.order, edit)
  }

  /** Write `edit` -- the strategy's own key whole (or gone), the index by id on the index as stored
   * -- and tell the other tabs once BOTH are written: they read the set on the word. preferences.ts
   * sends the two in one PUT, and tells each key's `written` in turn. A write it refuses is never
   * announced, and stays laid over this page's reads. */
  private write(edit: Edit): void {
    this.unwritten.push(edit)
    let waiting = 2
    const written = (): void => {
      waiting -= 1
      if (waiting > 0) return
      const at = this.unwritten.indexOf(edit)
      if (at >= 0) this.unwritten.splice(at, 1)
      this.announce({ kind: edit.kind, id: edit.id })
    }
    const value = edit.kind === 'saved' ? edit.strategy : undefined
    this.persistence.update(`${DOC_PREFIX}${edit.id}`, () => value, written)
    this.persistence.update(INDEX_KEY, (stored) => ({ version: INDEX_VERSION, order: editOrder(indexOrder(stored), edit) }), written)
  }

  private announce(message: SavedMessage): void {
    try {
      this.channel?.postMessage(message)
    } catch {
      // A closed channel: other tabs learn of it on their next read.
    }
  }

  private emit(id: string | null): void {
    for (const listener of this.listeners) listener(id)
  }
}

let shared: StrategyStore | null = null
let sharedLoad: Promise<StrategyStore> | null = null

/** The page's store, loaded once (the wall's overlay and alerts read it). The Strategy Lab page
 * makes its own and hands it to its chart's overlay (page.ts), so it too holds one. */
export function sharedStrategyStore(): Promise<StrategyStore> {
  if (!sharedLoad) {
    shared = new StrategyStore()
    const store = shared
    sharedLoad = store.load().then(() => store)
  }
  return sharedLoad
}

/** The page's saved strategies as they stand, without waiting: empty until the shared store has
 * loaded (`sharedStrategyStore`). What the alert editor offers. */
export function savedStrategies(): Array<{ id: string; name: string }> {
  return (shared?.list() ?? []).map((s) => ({ id: s.id, name: s.name || s.id }))
}

/** A saved strategy's name, or null when the page has not loaded it (or it is gone). */
export function savedStrategyName(id: string): string | null {
  const s = shared?.get(id)
  return s ? s.name || s.id : null
}
