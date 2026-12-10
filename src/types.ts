/**
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at

 * http://www.apache.org/licenses/LICENSE-2.0

 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import type { Chart, KLineData, Nullable, Styles, DeepPartial } from 'klinecharts'
import type { LayoutPreset } from './config/layouts'

export interface SymbolInfo {
  ticker: string
  name?: string
  shortName?: string
  exchange?: string
  market?: string
  pricePrecision?: number
  volumePrecision?: number
  priceCurrency?: string
  type?: string
  logo?: string
  // The instrument's own market timezone (IANA name), resolved from its schedule. A pane
  // displays on this clock whenever it is stated -- a crypto instrument reads UTC -- and
  // only an instrument without one falls back to ChartProOptions.timezone. Daily-and-coarser
  // session-date labels read on it too.
  timezone?: string
  // The instrument's day on that clock, derived from its schedule's candle grid (the
  // client ports wmarkettypes' `day_geometry`). Absent when the instrument has no schedule,
  // and then nothing that needs the grid -- the SESSIONS week-start line -- is drawn.
  dayGeometry?: DayGeometry
  // When the instrument TRADES, which is not always its grid: the schedule's `trading` block
  // where it carries one (the lira crosses on Istanbul hours, the metals' daily break), its own
  // sessions otherwise (a US equity's 09:30-16:00 under a 09:00-anchored grid). The rule a row
  // counts by in any OHLCV calculation -- wmarkettypes' `MarketHours.is_open` -- where
  // `dayGeometry` is the rule a candle opens by. Absent with the schedule.
  tradingWeek?: TradingWeek
  // The texts of the periods this instrument can be shown at, when that is narrower than the
  // chart's own list -- a 5s series exists for some instruments and not others. Absent:
  // every period the chart offers. The picker lists only these, and a pane moved onto an
  // instrument that lacks its period falls back to the shortest offered one at least as long.
  periods?: string[]
  // One pip, in price (0.0001 for EURUSD, 0.01 for USDJPY), for an instrument priced in pips.
  // Absent for one that is not -- crypto, equities -- and the price pane's Shift-drag ruler
  // (src/extension/measure.ts) then states the move in price and percent alone.
  pipSize?: number
}

// wmarkettypes' `DayGeometry`: a session day as two hour offsets from the midnight that
// dates it. Forex (-7, +17), crypto (0, +24, every day trades), US equities (+9, +16).
export interface DayGeometry {
  openOffset: number
  closeOffset: number
  everyDayTrades: boolean
}

// wmarkettypes' `MarketHours.trading_hours` as `/instrument` states it: half-open
// [open, close) spans of the repeating week on the wall clock of `timezone`, days 'mon'..'sun',
// times 'HH:MM[:SS]'. A close earlier in the week than its open wraps the weekend; a close equal
// to its open is the whole week.
export interface TradingSession {
  openDay: string
  openTime: string
  closeDay: string
  closeTime: string
}

export interface TradingWeek {
  timezone: string
  sessions: TradingSession[]
  // The week's history when it has changed (wmarkettypes `MarketHours.trading_before`): earlier
  // weeks, oldest first, each in force before its `until` (epoch ms, exclusive). The week above is
  // in force from the last `until` on. Absent for a week that has always held. The lira crosses
  // traded their whole grid until 2025-08-10T21:00Z and a New York session since.
  before?: TradingWeekEra[]
}

export interface TradingWeekEra {
  until: number
  timezone: string
  sessions: TradingSession[]
}

export interface Period {
  multiplier: number
  timespan: string
  text: string
}

/** One live bar, or several at once -- a reconnect's backfill -- in time order. A pane that
 * follows the live edge reloads rather than appending more than a handful one recalculation at
 * a time (ChartPane `subscribeBar`). */
export type DatafeedSubscribeCallback = (data: KLineData | readonly KLineData[]) => void

export interface Datafeed {
  searchSymbols (search?: string): Promise<SymbolInfo[]>
  /**
   * `direction` hints which end of [from, to] is the anchor a caller cares about landing
   * bars nearest to, for implementations (like the client's WdashboardDatafeed) whose
   * upstream range query can only cheaply guarantee one end exactly. 'older' (the default)
   * anchors on `to` -- ChartPane's normal usage, including a seek reload's own newest edge.
   * 'newer' anchors on `from` -- ChartPane's backward-paging branch, walking a seek-parked
   * pane back up towards the present. Safe to ignore for an implementation that always
   * returns the whole range.
   */
  getHistoryKLineData (symbol: SymbolInfo, period: Period, from: number, to: number, direction?: 'older' | 'newer'): Promise<KLineData[]>
  subscribe (symbol: SymbolInfo, period: Period, callback: DatafeedSubscribeCallback): void
  unsubscribe (symbol: SymbolInfo, period: Period): void
}

// Builds one Datafeed per wall pane, called lazily on that pane's first mount. Required
// whenever a Datafeed keeps per-subscription state keyed by symbol+interval (as
// WdashboardDatafeed does) -- two panes on the same symbol+interval sharing one instance
// would silently clobber each other's stream listener. A plain `Datafeed` is still accepted
// for back-compat (every pane then shares that one instance), but is only actually safe to
// share when the datafeed itself is stateless.
export type DatafeedFactory = (paneId: string) => Datafeed

// Where one pane was LOOKING when it was last read -- the half of a pane's state that the
// symbol, the period and the indicator list say nothing about, and that a reload would
// otherwise throw away. Every field is what the chart itself reports, so a captured view can
// be handed straight back as a seed.
export interface PaneViewState {
  /** klinecharts' bar space, in px per bar: the TIME axis's zoom. Restored as-is, so a pane
   * comes back at the same magnification whatever it is showing. */
  barSpace: number
  /** Whether the newest bar there is was on screen -- i.e. the pane was following the live
   * candle. Restored by scrolling to the tail as it stands NOW, not to `anchor`: a pane that
   * was watching the market must still be watching it after an hour-long tab close. */
  live: boolean
  /** The instant under `fraction` of the price area's width, and that fraction. Written
   * always, read only when `live` is false -- for a pane parked in (or merely scrolled back
   * into) history, this is the position to come back to. */
  anchor?: number
  fraction?: number
  /** The PRICE axis. `type`/`reverse` are the settings dialog's own two y-axis controls
   * ('normal' | 'percentage' | 'logarithm'), which apply to every chart pane. `range` is the
   * candle pane's manually-scaled range, present only when the user has actually dragged the
   * axis -- an auto-scaled axis has no range worth restoring, and pinning one would stop it
   * following the data. */
  yAxis?: {
    type?: string
    reverse?: boolean
    range?: PaneYAxisRange
  }
}

/** The settings dialog's style fields for one pane, by the dotted klinecharts style path the
 * dialog writes (`src/config/settings.ts`): `'candle.type'` -> `'area'`, `'grid.show'` -> false.
 * Only what the pane actually DIFFERS by appears -- a field set back to the chart's own default
 * is dropped rather than stored -- so a pane nobody has styled carries an empty record, and a
 * change to a default reaches every pane that never overrode it.
 *
 * The same dialog's two y-axis fields are deliberately NOT here: klinecharts takes those
 * through `overrideYAxis` rather than `setStyles`, and they ride in `PaneViewState.yAxis`.
 *
 * Every entry is validated against the dialog's own option table on the way in
 * (`settingStyleValue`), because this is a stored document handed back to a later build of
 * the chart. */
export type PaneStyleOverrides = Record<string, string | boolean>

/** klinecharts' own AxisRange, carried verbatim: a manual scale is an absolute price window,
 * and every derived field (real/display) is a pure function of the axis type it was captured
 * under, so round-tripping the whole record is exact where recomputing two of nine fields
 * would not be. */
export interface PaneYAxisRange {
  from: number
  to: number
  range: number
  realFrom: number
  realTo: number
  realRange: number
  displayFrom: number
  displayTo: number
  displayRange: number
}

// Seed for one wall pane, either at construction (`ChartProOptions.panes`) or read back via
// `PaneSnapshot`. `period` falls back to `ChartProOptions.period` when omitted.
export interface PaneOptions {
  symbol: SymbolInfo
  period?: Period
  mainIndicators?: string[]
  /** Top to bottom: each gets a chart pane of its own, in this order. */
  subIndicators?: string[]
  /** How many of `subIndicators` (the first ones) sit ABOVE the price pane. 0, the default, is
   * the price pane on top. Clamped to the number of sub-indicators. */
  subIndicatorsAbove?: number
  /** Indicator template name -> calcParams, for any indicator on this pane whose parameters
   * were changed from its template default. Applied AT CREATION (klinecharts' own
   * `createIndicator` takes them), so a restored MA(50) is never briefly drawn at MA(5). */
  indicatorParams?: Record<string, unknown[]>
  /** Where this pane was looking. Omitted for a pane that has never been read back -- it then
   * mounts at the live edge, which is what a fresh pane has always done. */
  view?: PaneViewState
  /** This pane's own answers from the settings dialog. Omitted, or empty, for a pane that
   * draws the way the app's own `styles` say. */
  styleOverrides?: PaneStyleOverrides
}

// A plain-data read of one pane's current construction-relevant state -- what
// `onPaneLayoutChange` hands back for a caller to persist, and what a restored `panes` array
// (from that same persisted shape) looks like.
export interface PaneSnapshot {
  id: string
  symbol: SymbolInfo
  period: Period
  mainIndicators: string[]
  subIndicators: string[]
  /** As PaneOptions.subIndicatorsAbove; 0 when omitted. */
  subIndicatorsAbove?: number
  /** As PaneOptions.indicatorParams. Only templates that actually carry calcParams appear. */
  indicatorParams: Record<string, unknown[]>
  /** As PaneOptions.view. Null until this pane's chart has mounted and been read once. */
  view: PaneViewState | null
  /** As PaneOptions.styleOverrides. Empty for a pane whose settings dialog was never used. */
  styleOverrides: PaneStyleOverrides
}

// Public per-pane handle returned by getPanes()/getPane(). Only ever handed out for a pane
// whose chart is currently live -- a pane hidden by the active layout preset is absent from
// getPanes() until it is shown again.
export interface ChartProPane {
  readonly id: string
  getChart(): Chart
  getSymbol(): SymbolInfo
  setSymbol(symbol: SymbolInfo): void
  getPeriod(): Period
  setPeriod(period: Period): void
  getDatafeed(): Datafeed
  /** Bring `timestamp` (a bar's own, on this pane's period) on screen, reloading the history
   * around it however far back it is, at `fraction` of the width from the left (default 0.6). */
  seekTo(timestamp: number, fraction?: number): void
  isActive(): boolean
}

// One extra group of indicator choices for the picker dialog, beyond klinecharts' built-ins:
// an app registers its own indicator templates (klinecharts' registerIndicator) and lists
// them here so they appear beside the built-in ones. `label` is shown as-is (no i18n key --
// the app owns the naming); `main` says whether the group's items go on the candle pane
// (stacked) or each into their own sub-pane. Names must be the registered template names.
export interface IndicatorGroup {
  label: string
  main: boolean
  items: Array<{ name: string; label: string; description?: string }>
}

/** What an app knows about a set of indicator params that the library cannot.
 *
 * The params dialog edits a flat numeric `calcParams` array and knows nothing beyond the
 * template name -- not the instrument, not the datafeed, certainly not whether a server can
 * answer for those numbers. An app that does know supplies this, and the dialog turns the
 * answer into a message and a disabled Confirm instead of letting the user commit params
 * that will fail on the next fetch. */
export interface IndicatorParamsCheck {
  /** False disables Confirm; `reason` then says why. */
  ok: boolean
  /** Human sentence shown when `ok` is false. */
  reason?: string | null
  /** Advisory note shown whether or not `ok` -- a cost, a warm-up, a caveat. */
  hint?: string | null
}

export type IndicatorParamsValidator = (request: {
  indicatorName: string
  calcParams: unknown[]
  symbol: SymbolInfo
  period: Period
}) => Promise<IndicatorParamsCheck>

/** An app's chance to own an indicator's settings entry point.
 *
 * The built-in settings dialog edits a flat NUMERIC `calcParams` array, which suits the
 * klinecharts library indicators it was written for and nothing whose settings are, say, a
 * colour per timeframe. An app that registers such an indicator supplies this; returning
 * true means "I have opened my own UI for this one", and the built-in dialog stays shut.
 * Returning false (or omitting the callback) leaves every indicator exactly as it was. */
export type IndicatorSettingsHandler = (request: {
  indicatorName: string
  /** The wall pane, 'p1'..'pN'. */
  paneId: string
  /** The chart pane within it -- 'candle_pane' for a price-pane indicator. */
  chartPaneId: string
  calcParams: unknown[]
}) => boolean

/** Show a settings field only while another field of the same config is one of `is`. */
export interface IndicatorSettingFieldCondition {
  key: string
  is: unknown[]
}

/** One field of an app-owned indicator's settings -- the vocabulary of the app's own settings
 * panels (a dotted `key` path into that indicator's config, and a control kind), so the
 * indicator manager can draw the same settings those panels do. A `group` titles the fields
 * inside it and has no value of its own. */
export type IndicatorSettingField =
  | { kind: 'group'; label: string; fields: IndicatorSettingField[]; when?: IndicatorSettingFieldCondition }
  | {
      kind: 'select'
      key: string
      label: string
      options: { value: string; label: string }[]
      when?: IndicatorSettingFieldCondition
    }
  | {
      kind: 'number'
      key: string
      label: string
      min: number
      max: number
      step: number
      /** The value is kept whole. */
      integer?: boolean
      when?: IndicatorSettingFieldCondition
    }
  | { kind: 'switch'; key: string; label: string; when?: IndicatorSettingFieldCondition }
  | { kind: 'color'; key: string; label: string; when?: IndicatorSettingFieldCondition }

/** An app-owned indicator's settings, per wall pane, for the indicator manager to edit inline.
 *
 * The settings a flat numeric `calcParams` array cannot hold -- a colour and a size per
 * timeframe, say -- live in the app's own per-pane config. This is that config's shape and a
 * way to read and write it one pane at a time; the app applies, persists and redraws a write,
 * exactly as its own settings panel would. */
export interface IndicatorSettingsModel {
  fields: IndicatorSettingField[]
  /** The pane's whole config, read by the fields' `key` paths; null when the pane has none. */
  read(paneId: string): object | null
  /** One field of one pane. A number arrives already clamped to the field's bounds. */
  write(paneId: string, key: string, value: unknown): void
}

/** Where an app may mount its own chrome inside the chart shell.
 *
 * - `toolbar` — the top rail, immediately after the timeframe controls, so what an app adds
 *   reads left-to-right with the symbol and period the library owns.
 * - `toolbar-right` — the far RIGHT end of the same rail (`margin-left: auto`), for chrome
 *   that is about the session rather than about what this wall is showing: a notification
 *   bell, a connection badge, an account chip. Nothing else in the rail grows, so this is
 *   the only position that stays pinned to the right edge whatever the rail holds.
 * - `rail-footer` — the bottom of the left drawing rail. Present only while that rail is
 *   shown, and its element is destroyed and rebuilt each time it is toggled.
 */
export type ChartProSlot = 'toolbar' | 'toolbar-right' | 'rail-footer'

/** Every sync switch the toolbar owns, as one record -- what onSyncChange reports and what a
 * caller persists. */
export interface SyncOptions {
  crosshair: boolean
  time: boolean
  auto: boolean
  symbol: boolean
  period: boolean
}

export interface ChartProOptions {
  container: string | HTMLElement
  styles?: DeepPartial<Styles>
  theme?: string
  locale?: string
  /** Whether the drawing rail starts shown. Omitted, it is shown unless the container is
   * narrower than a phone in landscape (`NARROW_SHELL_WIDTH`), where it starts hidden and,
   * once toggled on, overlays the chart instead of taking a column from it. */
  drawingBarVisible?: boolean
  symbol: SymbolInfo
  period: Period
  periods?: Period[]
  /** `Period.text` values shown as chips on the top-rail timeframe rail; the rest live
   * behind the dropdown. Construction-time only, like `periods` — change it via
   * `onStarredPeriodsChange`, not by remounting. */
  starredPeriods?: string[]
  /** Fired on every star/unstar so the caller can persist the new set. */
  onStarredPeriodsChange?: (starredPeriods: string[]) => void
  /** The clock a pane displays on when its INSTRUMENT states none of its own
   * (`SymbolInfo.timezone`, which is the market's, resolved from its schedule). That is the
   * only case this is reached: every configured instrument carries its own zone, so this is
   * a fallback and not a preference. Construction-time only -- there is no setter and no UI
   * for it; a chart whose instruments are all configured never reads it. */
  timezone?: string
  mainIndicators?: string[]
  subIndicators?: string[]
  /** Extra indicator groups for the picker dialog (see IndicatorGroup). */
  indicatorGroups?: IndicatorGroup[]
  /** Asked, debounced, whenever the indicator params dialog is open and its numbers change.
   * Omitted, the dialog behaves exactly as before: every params combination is offered. */
  indicatorParamsValidator?: IndicatorParamsValidator | null
  /** Consulted before the built-in indicator settings dialog opens; see
   * IndicatorSettingsHandler. Omitted, every indicator uses the built-in dialog. */
  indicatorSettingsHandler?: IndicatorSettingsHandler | null
  /** True for a template whose settings `indicatorSettingsHandler` opens its own UI for. The
   * indicator manager asks it before offering a row's parameters inline, and offers that UI
   * instead -- inline number fields would bypass it. Omitted, nothing is claimed. */
  indicatorSettingsOwned?: ((indicatorName: string) => boolean) | null
  /** An app-owned indicator's settings as fields the indicator manager edits inline, per
   * pane; see IndicatorSettingsModel. Null for a template the app does not describe, which
   * then gets the app's own UI (`indicatorSettingsOwned`) or its numeric params. Omitted, no
   * template is described. */
  indicatorSettingsModel?: ((indicatorName: string) => IndicatorSettingsModel | null) | null
  datafeed: Datafeed | DatafeedFactory

  /** Layout preset id (see src/config/layouts.ts). Defaults to '1', a single chart. */
  paneLayout?: string
  /** Per-pane seeds. When omitted, every pane beyond the first (as implied by `paneLayout`)
   * is cloned from `symbol`/`period`/`mainIndicators`/`subIndicators`. */
  panes?: PaneOptions[]
  /** Upper bound on wall size. Default 12. */
  maxPanes?: number
  /** Which pane (by id, 'p1'..'pN') starts active. Defaults to 'p1'; out-of-range ids fall
   * back to the same default. */
  activePane?: string
  /** Initial state of the sync toggles. `syncCrosshair`/`syncTime` default true; `syncAuto`
   * defaults false, and while it is on it SUPERSEDES `syncTime` -- see onSyncChange. */
  syncCrosshair?: boolean
  syncTime?: boolean
  syncAuto?: boolean
  /** Initial state of the wall-wide symbol and timeframe switches, both false by default.
   * While one is on every visible pane shows the ACTIVE pane's symbol / period -- including
   * a pane a layout grow has just added, which is why this is an invariant rather than a
   * one-shot copy. Turning one on aligns the wall at that moment, and turning it off leaves
   * the panes where it put them: what a pane was showing beforehand is not remembered. */
  syncSymbol?: boolean
  syncPeriod?: boolean
  onPaneLayoutChange?: (layoutId: string, panes: PaneSnapshot[]) => void
  onActivePaneChange?: (paneId: string) => void
  /** Fires when panes change places on the wall (a pane dragged onto another, or `movePane`),
   * BEFORE anything else hears of it: `order[newIndex]` is the position the pane now at
   * `newIndex` held before. Pane ids, charts and per-pane state all move with their pane; what
   * this is for is anything the app keeps by pane POSITION, which has to be re-keyed here or
   * it will be read by whichever pane moved into that position. onPaneLayoutChange follows. */
  onPaneOrderChange?: (order: number[]) => void
  /** Fires whenever a pane's own durable state changes without the layout, the symbol or the
   * period changing: an indicator added, removed or re-parameterised, and -- debounced to the
   * end of a gesture -- the time and price axes moving. Carries only the pane id: like every
   * other change callback here, the answer is to re-read `getPaneSnapshots()`, which is now
   * the whole of what a caller needs to persist.
   *
   * Without this a pan, a zoom or an MA(5) -> MA(50) survived only until the next symbol or
   * layout change happened to persist the wall on its behalf. */
  onPaneStateChange?: (paneId: string) => void
  /** Fires whenever the live pane set changes -- a pane's chart was just created or just
   * destroyed. The definitive replacement for polling getChart(); a consumer that needs to
   * wire per-pane behaviour (e.g. price-level overlays) should resync entirely from this
   * callback's argument rather than diffing it itself. */
  onPanesChange?: (panes: ChartProPane[]) => void
  onSymbolChange?: (paneId: string, symbol: SymbolInfo) => void
  onPeriodChange?: (paneId: string, period: Period) => void
  /** Fires whenever any sync toggle changes -- the two in the toolbar's Sync popover, and the
   * three buttons beside it. `auto` and `time` are alternatives, not additions: with `auto`
   * on the wall follows every pan, and click-to-scroll is inert whatever `time` says.
   *
   * `symbol` and `period` are about WHAT each pane shows rather than where it is looking, so
   * they compose with all three: a wall can follow one instrument across four timeframes, or
   * one timeframe across four instruments. Every fan-out they cause is also reported through
   * onSymbolChange/onPeriodChange, once per pane it moved. */
  onSyncChange?: (options: SyncOptions) => void
}

export interface ChartPro {
  /**
   * The ACTIVE pane's underlying KLineChart instance, or null before the component has
   * mounted. For a specific pane regardless of which is active, use getPane(id).getChart().
   *
   * The escape hatch for anything this wrapper does not model itself — overlays,
   * indicators registered at runtime, direct style overrides. Callers own what they add and
   * should scope it (e.g. an overlay `groupId`) so it can be removed again without
   * disturbing chart state this component manages.
   */
  getChart(): Nullable<Chart>
  setTheme(theme: string): void
  getTheme(): string
  /** Construction-time-global style option setter: fans out to every pane. For the active
   * pane's own styles, see getPane(id) / the settings dialog. */
  setStyles(styles: DeepPartial<Styles>): void
  /** The ACTIVE pane's styles. */
  getStyles(): Styles
  setLocale(locale: string): void
  getLocale(): string
  /** The ACTIVE pane's symbol/period. For a specific pane, use getPane(id). */
  setSymbol(symbol: SymbolInfo): void
  getSymbol(): SymbolInfo
  setPeriod(period: Period): void
  getPeriod(): Period
  /**
   * An empty anchor element inside the chart shell that a consuming app can mount its own
   * controls into — see ChartProSlot for where each one is. Returns null before mount, and
   * null for 'rail-footer' whenever the drawing rail is hidden (drawingBarVisible: false),
   * since that footer lives inside it.
   */
  getSlot(name: ChartProSlot): Nullable<HTMLElement>

  /** Every currently-live pane (i.e. shown by the active layout preset), in pane order. */
  getPanes(): ChartProPane[]
  /** Plain-data snapshot of every currently-live pane -- symbol, period AND indicators
   * (`ChartProPane` deliberately omits the latter; use this when persisting the whole wall,
   * e.g. alongside onPaneLayoutChange/onActivePaneChange). */
  getPaneSnapshots(): PaneSnapshot[]
  /** A specific pane by id, or null if it isn't currently live. */
  getPane(id: string): ChartProPane | null
  getActivePaneId(): string
  setActivePane(id: string): void
  setPaneLayout(id: string): void
  /** Move a visible pane (by id) to position `toIndex` of the wall, in reading order; the panes
   * in between close up behind it, so moving the second of six last gives 1, 3, 4, 5, 6, 2.
   * Every pane keeps its chart, its symbol, its indicators and where it was looking; only the
   * cells they occupy change. An index past either end is clamped to it. */
  movePane(paneId: string, toIndex: number): void
  getPaneLayout(): string
  getPaneLayouts(): LayoutPreset[]
}
