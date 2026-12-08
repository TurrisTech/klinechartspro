# client/trading — the paper-trading panel

The paper account the user trades on a live wall, against the live market. All the money
logic (the fill engine, the account, the OANDA v20 fill rules) is on the **server**
(`wdashboard-server` `wdashboard_server/sim/`); this module is the view and the actions.

## The `TradingSession` seam (the point of the module)

Everything the UI does goes through the **`TradingSession`** interface (`session.ts`) — never
the server directly:

```ts
interface TradingSession {
  snapshot        // { account, quotes, orders, trades, symbols } (+ mode fields)
  ready
  subscribe(listener) => unsubscribe
  watch(instrument)
  placeOrder(...), cancelOrder(id), modifyOrder(id, ...), modifyTrade(id, ...),
  closeTrade(id, units?), flatten(symbol?)
}
```

Two implementations: **`PaperTradingSession`** (this module), backed by the `/sim` routes and
a poll (fast while something is working, slow when flat, never while the tab is hidden), and
**`ReplayTradingSession`** (`client/replay/session.ts`), a client-side engine over stored
bars. The panel, ticket, tables and overlays consume the interface only, so they serve both
unchanged. The optional members `mode` and `cursor` are additive; the panel branches on
mode only for its title.

**`moving`** (2026-12-08) is set while account actions wait: a replay's advance running, or its
Play (for the whole of the play, the waits between steps included, so nothing flickers twice a
second). Each change reaches `subscribe` with no events. While it is set every action that sends
something is disabled with `movingRefusal`'s reason as its tooltip — the trade box's button (which
reads "Wait: the replay is moving"; its fields stay open to write the next order), the chart's
Place, a label's close or cancel, the card's and the popup's Breakeven, Reverse, Close and Cancel,
Flatten and Cancel orders, the account window's Flatten all and row actions, and the Confirm of a
waiting change — and a Confirm armed before it moved is dropped. A paper session never sets it.

## Pieces

- `api.ts` — the `/sim` wire (types + `simApi`). Owner is the signed-in user where the server
  has the login on (dev and prod; the bearer rides on every server request, `config.ts`
  `serverFetch`), else a minted `X-Sim-Owner` token kept in `localStorage`, sent on every call.
- `session.ts` — the `TradingSession` interface and `PaperTradingSession` (load, poll, act).
- `panel.ts` — the account window's contents: account strip (balance / equity / unrealized /
  open + New order + flatten-all) and the positions / orders / history / performance tabs. A click on a row
  selects that position on every pane and opens its popup. Plain DOM, `wd-trade-*` with the
  kit's buttons and confirm bar. It owns no chrome — the title bar, close and drag are the window's —
  but it does own its shape: below 620px (a window floated small) the three grid areas stop
  sharing rows and stack into one column (`is-narrow`, from its OWN width, not the page's).
- `overlays.ts` — `TradingOverlays`, everything the session puts on the candle panes (below).
- `lines.ts` — the two registered klinecharts templates (`wdTradeLine`, `wdTradeBracket`) and the
  pure "which lines does this snapshot draw" (`linesFor`, `workingFor`).
- `onchart.ts` — the HTML layer per pane: a label on every line, dragging, and the actions.
- `ordercard.ts` — the collapsible order card in that layer, built from the kit.
- `ticket.ts` — the order ticket (below), built from the kit, once, and updated in place. It lives
  in the **trade box**, a window of its own.
- `order.ts` — PURE (tested): what the ticket's fields add up to — the entry, the units from any of
  the six ways of sizing, the stop and target, the exits, the request it sends, the draft it draws,
  and why it cannot be sent yet, by field; the size's steps and the presets' levels. The ticket holds
  what is typed and draws what this works out.
- `kit.ts` — **the trading kit**: the controls every surface is built from (below) — `LevelField`
  (a stop, target or price: label, presets, `[− | 20.0 | pips ▾ | +]`, readout), `NumberField`,
  `ExitField` (a trailing stop, a breakeven or Notify at, with its unit and secondary numbers),
  `FigureList`, `ConfirmBar`, `TradeActions`, and the keys (`armKey`) and window (`CONFIRM_MS`) of
  the two presses, which `Arming` (`../ui/arming.ts`) holds.
- `exits.ts` — PURE (tested): exit management as the surfaces state it — a trailing stop, an
  auto-breakeven and the "Notify at" milestones, each in pips / price / % of price / × ATR / R,
  parsed to the engine's price distances, read out, worded; Wilder's ATR; a position's R; and
  `closeReasonWords`, the one naming of why a trade closed ("Stop loss", "Trailing stop", "Take
  profit", "Flattened", "Closed by hand"; "Stop loss hit" as the card announces it), which History,
  the popup and the card all use.
- `levels.ts` — PURE (tested): how a level is stated in pips / price / % of balance and read back,
  stepped, and read out; the resting-price rules and default; fractional close; the reverse order;
  and the ONE wording of an order refusal, whichever surface it comes from — a stop or target on
  the wrong side (`levelRefusal`: "A long's stop must be below the bid (1.10000)", "A buy order's
  target must be above its price (1.09500)") and a resting price through the market
  (`restingRefusal`: "A buy limit must be below the ask (1.10020)").
- `manage.ts` — what each `TradeActions` button may do now, partial close and the two-step reverse,
  shared by the card and the popup.
- `inspector.ts` + `stats.ts` — the **position popup** (below): the window, and the PURE rows it
  shows (tested).
- `prefs.ts` — the choices kept per browser (ticket size/stop modes, risk %, R, whether the order
  card is rolled up, one-click trading), and the channel that keeps every pane, the ticket and other tabs in step.
- `metrics.ts` — PURE forex figures, risk sizing, the engine's refusal rules, label placement.
- `amend.ts` — PURE: a waiting stop/target/price change in words, and why the engine would refuse
  it (in `levels.ts`'s words); shared by the chart and the tables.
- `instrument.ts` — per-instrument precision + pip size (`forexPipLocation`), cached from
  `GET /instrument`. Forex prices in pips; non-forex falls back to price-only.
- `format.ts` — pure price / pip / P&L helpers; `formatInstant` (to the second) and `formatShare`
  (a P&L as a share of the balance).
- `ledger.ts` — PURE (tested): the account through time from its trades — the balance before each
  close, a closed trade's share of it, the balance and the equity at any instant.
- `performance.ts` + `perfview.ts` — the Performance tab: the pure periods and bars (tested), and
  the view that reads the bars past equity needs and draws them.
- `dock.ts` — `mountTradingDock(session, opts)`: the mode-agnostic dock — panel, ticket, popup,
  overlays, the three windows they live in, open/close, teardown. The window is a `DockableWindow`
  (`client/chrome/window.ts`): **docked below the chart by default** (the account strip, the
  ticket and the tables want the width), floated over it on request, resizable in both, and
  hidden until asked for, so it costs the wall nothing until then. Equity and open P&L are
  rendered into its TITLE BAR, which is what the window still shows rolled up. A replay's
  controls are a second window of the same kind, and drive this one from their Account
  toggle.
- `index.ts` — `mountPaperTrading(chartPro, container)`: a `PaperTradingSession` on the dock;
  returns `{ toggle, toggleTicket, isOpen, sync, teardown }`. The "Paper" button in the drawing
  rail's footer (`client/wall/extras.ts` `mountChartExtras`) calls `toggle`, "Trade" below it
  `toggleTicket`; "Replay" is `client/replay`, whose controls carry their own Account and Trade
  toggles.

## One kit, four surfaces (2026-10-03)

The trade box, the order card, the position popup and the account window used to be four
hand-built UIs that disagreed (user, 2026-10-03: "inconsistent between the trade dialog and the
in-pane working orders box ... redesign for consistency and ease of use ... full featured"). The
ticket called it "Stop loss" in a tall field in pips, the card "Stop" with a bare price and `none`;
the ticket had 1R/2R/3R and no Risk %, the card Risk % and one NR; the ticket placed in one press
and the card in two, the card cancelled in one, the account window closed and flattened in one.
They are now built from ONE kit (`kit.ts`, styles `wd-tk-*` under a `.wd-tk` root), so:

- **A level is one control wherever it is edited**: `Stop loss` / `Take profit` / `Price`, the
  number with −/+ (and ↑/↓, Shift for ten) and its unit — pips, price or % of balance, ONE shared
  preference, so switching it in either place switches both — then a readout of everything the
  field does not state: price, distance, amount, share of the balance (`levels.ts`; the popup's
  stop/target line is the same readout). Presets are the same in both: **Risk N%** on the stop,
  **1R 2R 3R** on the target (lit when the target is at that multiple), × to remove.
  - In the trade box a field writes the ticket (the draft) as you type.
  - On the card a field PROPOSES the change on Enter, on leaving it, on a step or a preset — the
    same waiting change a drag makes, confirmed in the bar at the top of the card (and on the
    label, and in the popup and the account window when they show that position). Escape withdraws
    it. A pending order's price is a field too.
- **Figures are the same rows** (`stats.ts` `sizeRows`): Size · Value · Margin (flagged above the
  equity) · Pip value, then R:R, Opened/Placed and the order's Note.
- **An open trade's actions are one row** (`TradeActions`, `manage.ts`) on the card and in the
  popup: **Breakeven** (proposed) · **Reverse** · **Close ¼ ½ ¾ All**. Reverse sends the opposite
  market order FIRST, and only then closes the trade — a refused order leaves the trade as it was.
  The new trade's stop is put at the old trade's INITIAL risk — the distance its stop was placed at
  (`exits.ts` `initialRisk`), so a stop trailed 50 pips into profit is not a 50-pip risk and one at
  the entry is not dropped (2026-12-08) — and its target at the target's distance from the entry;
  each is carried only while the trade has one, and dropped if the engine would refuse it there. The
  card and the popup say what happened ("Reversed: short 10K", and when a level could not be
  carried across). Manage and close sit on lines of their own so a button relabelled "Confirm"
  never wraps the row out from under the pointer (it did, in the popup, and moved the window).
- **One confirmation rule**: placing, closing (any part), reversing and cancelling take a second
  press within three seconds — on the trade box, the card, the labels, the popup and the account
  tables — unless **one-click trading** (a checkbox under the trade box's button, `prefs.oneClick`)
  is on. Flatten, Flatten all and Cancel orders always take two. Changes to a working stop, target
  or price are always confirmed, one-click or not (user, 2026-09-15). The armed state is one key
  space (`armKey`), so a label's × and the card's All arm the same thing.

## History on the chart, Performance, percent and seconds (2026-11-13)

The user asked (2026-11-13) for historical trades on the chart, a balance/equity histogram beside
History for 1M / 3M / 6M / 1Y / all time, seconds on every replay and paper-trade timestamp, and a
percentage beside pips and P&L — "and other changes that are consistent with the UX".

- **History on the chart.** The History tab's **Show on chart** (one preference, `prefs.ts`
  `historyOnChart`, every pane and tab, off until chosen) draws every closed trade on the panes of
  its instrument (`lines.ts` `wdTradeHistory`): the fill as the same dot an open trade's bracket
  has, a ring at the exit, a dashed path between them in the colour of the result, and the result
  beside the ring (pips, or a percent off the pip instruments). Each end is placed on the pane's bar
  that was open at that instant — floored on the instrument's own candle grid and labelled the way
  the pane labels it (`grid.toWire(code, grid.start(code, ms))`), so a 1D pane does not put a fill
  seven hours off. A click selects it (a closed trade is selectable only while drawn) and opens its
  popup; selected it is drawn stronger, says `pips P&L %`, and shows its last stop and target as
  bands over the time it was open. Near the live edge the result goes left of the ring rather than
  under the price axis. The popup's **Show on chart** turns the history on, selects the trade and
  brings every pane on its instrument to it (`pane.seekTo`).
- **Performance** (`perfview.ts`), the tab after History: **Balance | Equity** and
  **1M 3M 6M 1Y All**, kept per browser. One bar per period — the value at the period's end —
  growing from a line at the value when the window began, green above and red below; the axis
  states the line and the extremes; hover or focus a bar (←/→ move between bars) for its period and
  figures. The last bar is the account now (lighter: the period is still running). Periods are
  candles of the ACTIVE chart's instrument — FX days close at 17:00 New York and skip the weekend —
  at the finest step that keeps the bars at or under 120 (`STEP_LADDER`); with no market hours
  resolved, plain equal steps. A range older than the account begins at the account. Under a replay
  the clock is the replay's (`session.cursor`, and `startedAt` for its start).
  - The **balance** at an instant is today's less every close after it (`ledger.ts`), anchored on
    the balance the server reports — the engine moves it only by a close.
  - Past **equity** adds the trades open then, each marked at the close of its instrument's last
    CLOSED stored bar (`1m` below an hour's step, `1h` from there), read once per window through
    `fetchClosedBars` (tiles + `/getbars`, stopping at the replay clock) and kept while the window
    and the trades are unchanged — a poll reads nothing. Bars are mids, so past equity reads up to
    half a spread above the engine's; the tab says so, and counts any period with an unpriced open
    trade (counted at entry). The last bar is the engine's own equity.
- **Percent** (`formatShare`): a P&L as a share of the balance, beside pips and P&L everywhere they
  appear — the `% bal` columns of Positions and History, the chart labels (not compact), the order
  card's rows and header, the account strip's Unrealized, the title bar, the close announcement, the
  popup's "Of balance", History's totals, the replay's Results. An open trade's is of the balance
  now (`outcome().ofBalance`); a closed one's of the balance it was realised against, and only where
  its own close gives the rate (account = quote, or = base at the close price) — a cross gets none.
  Two decimals from 0.1% up and two significant figures below (`−0.0023%`): a 10K position on a
  100K paper balance is thousandths of a percent, and two decimals printed 0.00% on nearly every
  trade.
- **Seconds**: `formatInstant` (every trading timestamp) and the replay's `formatClock` print
  `hh:mm:ss`, with `hourCycle: 'h23'` so midnight is never `24:00`. History gained an Opened column.

## Trailing stop, breakeven and Notify at (2026-11-15)

The user asked (2026-11-15): "in the Trade box for wdashboard, alongside Take profit, allow several
options for a trailing stop. also have options to notify when price goes a certain multiple (or
multiples) from entry", then "make sure that these will stop at Next alert on bar replay".

**In the engine, not the browser.** A paper account fills on the server, on ticks, with no tab
open, so a trail the browser moved would stop trailing when the tab closed. The three pieces live
in the fill engine (`wdashboard-server` 0.58.0 `sim/engine.py`, its Rust twin, and the replay's
port `client/sim/engine.ts`, held together by the shared parity cases): an order carries them
to its trade. Read `wdashboard-server/docs/replay.md` "Exit management" for the rules; in short:

- **Trailing stop** — the trade's one stop loss follows the best closing-side price at a
  distance. Options: where it **starts** (at once, or once that far in profit) and its **step**
  (it moves only by at least that much). It only tightens, and only when the price makes new
  ground, so a stop dragged looser stays put until the market goes further. Its label on the
  chart reads **TSL**, and its tooltip says what it follows.
- **Breakeven** — the stop goes to the entry, plus a **lock**, the first time the trade is that
  far in profit; once. The label then reads **BE** (until a trail moves it).
- **Notify at** — distances from the entry, a list (`1, 2, -0.5`). The first price to reach each
  is a notification: from the SERVER for a paper trade (source `trade`, so it arrives with no tab
  open, in the bell, and the card flashes "Reached +2R"), from this page for a replay (source
  `replay`). Negative numbers are against the trade.

**The "several options" are how a distance is stated** — one unit select per field, the same five
for all three: **pips**, a **price** difference, **% of the price**, **× ATR** (the active pane's
Wilder ATR(14) over its closed bars, on that pane's timeframe), or **R** (the stop loss's
distance). Each field's unit is its own preference (`trailUnit` / `breakevenUnit` / `notifyUnit`,
defaults pips / R / R), shared by the trade box and the cards. A trail's start and step are in the
trail's unit, a breakeven's lock in its own. Whatever the unit, the order carries a PRICE distance:
a trail of 2 × ATR is twice the ATR when it was placed, not a figure that follows the ATR (the
engine runs on ticks and has no bars). The readout says what each comes to — where the stop goes
now or where the trail takes over (beside a tighter stop loss it does nothing until it passes it),
where the breakeven fires, the price of each milestone. Presets: **1R** and **2 ATR** on the trail,
**1R** on the breakeven, **1R 2R 3R** toggles on Notify at. R needs a stop loss; × ATR needs a pane
with fifteen closed bars; each unit says why it is unavailable.

**On a working position** the order card has the same three fields (kit.ts `ExitField`), wired to
PROPOSE: Enter, leaving a field, a step, a preset or × puts the change up for Confirm like a stop's
change (`Amendment` role `manage`, worded in `amend.ts`: "Trail the EURUSD long 10K's stop 5.0p
behind the bid? — The stop goes to 1.10187 now"). The popup shows them as rows (Trailing,
Breakeven, Notify at, ✓ once reached). A working trade's R is its stop's distance when it was
placed (its order's stop: `initialRisk`), so a trailed stop does not shrink it; a milestone list
reads as the user wrote it ("1, 2" from its "+1R"/"+2R" labels), not as distance over an R measured
from a fill half a pip from where the ticket priced it. **Reverse** carries all three across.
History says "trailing stop" or "breakeven stop" where the stop that closed a trade was placed by
one (`stopMovedBy`; the close reason stays `stop_loss`).

## The trade box (2026-09-19)

The order ticket is a **non-modal, floating window of its own** — the trade box — not a part of
the account window (user, 2026-09-19). One per wall, it follows the active pane's instrument, opens
top right beside the price (clear of the axis and toolbar: `floatAnchor: 'right'`), never docks
(`dockable: false`), and keeps its place per browser. Opened from the rail's **Trade** button, the
account strip's **New order**, or the replay controls' **Trade** toggle; the chart stays fully
usable while it is open. **While it is open its order is the draft on the chart** (the account
window no longer decides that).

## The position popup (2026-09-19)

A click on a position — its line or label on a pane, its row on the order card, its row in the
account tables — **selects it on every pane** showing its instrument (one selection per wall,
`TradingOverlays`) and opens a small floating window beside the click with its stats, live:

- an open trade: P&L (quote and, where exact, account currency), entry, mark on the closing side,
  move, share of the balance, **where it stands in R**, stop and target (price · pips · amount ·
  % of balance), R:R, size / lots / value / margin / pip value, opened and for how long; Close ½
  and Close (two presses);
- a pending order: its price, the market and how far away, stop/target, R:R, size, placed; Cancel;
- a closed trade (a History row, or a trade that closes while shown): realised P&L, entry, exit
  and why, move, opened / closed / held.

It follows the selection while open (a click elsewhere, or a fill selecting the new trade, switches
it; a pending order that fills becomes its trade), and closing it lets the selection go. **An
explicit selection is shown even while a draft is being composed** — the draft used to hide every
selection, which was right while the ticket lived in a window opened only to write an order, and
wrong once the trade box can stay open.

## On the price pane

Whatever is working on a pane's instrument is drawn on that pane, **whether or not the account
window is open** — an order placed from the ticket appears on the chart at once.

- **Lines** (`wdTradeLine`): entries and pending prices **solid**, stops and targets **long dashes**
  (10 on, 6 off; user, 2026-09-15). Colour does the rest — red stop, green target, the side's colour
  for an entry; a pending order is heavier — with the label: a pending order's price, an open trade's entry, every stop and
  target, each with its price on the axis. The entry is locked; the rest are draggable.
- **Bracket** (`wdTradeBracket`): what connects an entry to its stop and target — a loss band
  and a profit band from the bar the position opened on to the right edge, a connector from
  stop to target, and a dot at the fill. Strong for the selected entry, faint for the rest. No
  figure takes events, so it never steals a pan. **The connector is not a wick** (user,
  2026-11-11): it is grey, never a candle colour, and runs down the gap *before* the anchor bar
  rather than its centre, with the bands starting at that edge — drawn green or red down the
  bar's centre it read as that candle's wick, and a draft's bar is the live candle. Only the
  fill dot sits on the bar. `bracketFigures` is the geometry, pure and tested.
- **Labels**, against the right edge beside each line's axis tag: `Long 10K −1.8p −1.80 ×`,
  `SL −20.0p −20.00 ×`, `Buy limit 10K 14.5p away ×`. Close lines are placed by `layoutLabels`
  so none overlap, with a leader back to the line; a line off the pane pins its label to that
  edge (▲/▼). Hover or selection shows `SL`/`TP` buttons where one is missing.
- **The order card**, lower left: one row per trade and order, the selected (or only) one
  expanded with the kit's level fields (a pending order's price, then stop and target), the figure
  rows, and its actions — the trade row of `TradeActions`, or Cancel order — with Cancel orders and
  Flatten for the instrument in the footer. **Risk N%** puts the stop where it loses that share of
  the balance at the position's size, and **1R/2R/3R** put the target at that multiple of the stop's
  distance (the last one used is remembered). Rolled up, the header still shows the counts and
  the open P&L. **Rolled up on one pane is rolled up on every pane**, and in other tabs (`prefs.ts`,
  via the `storage` event); until chosen, a phone-sized pane starts rolled up.

**The draft — the order being written, on the chart.** While the trade box is open, the
ticket's order is drawn on its instrument's panes and, once it has a level of its own, listed first
on the card as a summary (its stop and target read out, size, margin, the reason it cannot be sent)
with **Place** (two presses, or one with one-click) and Discard. The trade box is its editor — the
card no longer carries a second one beside it (2026-10-03). Dragging its entry, stop or target
writes the new price into the ticket's fields as it moves (stated however the ticket states them —
pips follow their entry, a risk-sized order re-sizes), dragging a market draft's entry makes it a
limit or a stop by which side of the market it is dropped on, and its labels' `SL`/`TP` add one. The ticket stays the one place the order lives (`OrderTicket implements
DraftController`, `lines.ts`), so the chart and the fields cannot disagree.

Because it sits among orders that are real, it is kept unmistakably apart:

- it is drawn only **once it has a level of its own** (a limit/stop price, a stop or a target) —
  a bare market draft would be a line on top of the price, beside every open entry, so until
  then it is only the trade box's button, on the chart and on the card alike. Switching the ticket
  to Limit or Stop gives it one at once: a valid price ten pips clear of the market
  (`defaultRestingPrice`; it used to be drawn at the market, "0.0p away");
- **outlined** labels that say "Draft", in **their own column** left of
  the working orders' labels (a draft stop next to a real stop reads side by side, never
  interleaved);
- while it is being composed, **what is already working recedes**: dimmed lines, labels dimmed
  until hovered, no selected band, card rows faded and shut;
- **×** on its entry label (or Discard on the card, or Reset in the trade box) clears it, and the
  pane is as it was; closing the trade box hides it; a placed order returns the ticket to a clean
  market order;
- Escape mid-drag puts the level back where the drag began.

**Dragging** a stop, a target or a pending order's price — by the label or by the line — shows
what that price would realise while it moves and marks a price the engine would refuse (dashed
label border, the reason as its title). Canvas rebuilds are held for the gesture, so a poll
landing mid-drag cannot pull the line out from under the pointer.

**Every interactive change to a working stop, target or pending price is confirmed before it is
sent** (user, 2026-09-15). Dropping a drag, committing or stepping a card field, or pressing a
label's `SL`/`TP`, `Risk N%`, `1R/2R/3R`, Breakeven or × on a stop/target, only PROPOSES the change (`Amendment`, held by `TradingOverlays` so every pane
shows the same one): the chart draws it as if confirmed (`applyAmendment`), that line's label pulses
and turns into **Confirm / ×** (a removal reads "remove?"), and the card opens with the same
question in words — "Move the long 10K's stop loss 1.15228 → 1.15300? If hit: −7.8p · −7.80 USD".
Confirm sends it; × or Escape puts it back. A new proposal replaces the old one; one whose position
has since closed is dropped; a button that would change nothing says so. Drafts are exempt — a
draft only edits the ticket, and placing it already takes two presses.

**The account window's tables ask too.** Leaving an edited stop, target or pending-price cell
proposes the same kind of change through the same waiting state (`TradingOverlays`), so the chart
label and card show it when the instrument is on a pane, and a bar above the table asks it in any
case — a table row's instrument need not be on screen. The cell is marked (a cleared cell reads
"remove?"), a value that is not a price is refused with a note, and Confirm/Cancel answer it. The
wording and the refusal rules are one pure module (`amend.ts`) for the chart and the tables alike.

**A table is never rebuilt under the cursor.** The panel re-renders on every session notification;
while a table cell has focus the table waits (the confirm bar still updates), and it catches up
when the focus leaves — so a two-second poll no longer takes an edit away mid-typing.

**Currencies.** P&L is the engine's: in the instrument's quote currency. The card labels it so,
and adds the account-currency figure only where one exact conversion exists (the account is the
quote, or the base at the mid) — a cross gets none rather than an invented rate.

**Close, cancel, reverse and flatten take two presses** (the button relabels for three seconds,
and stays where the first press found it) — the rule in "One kit, four surfaces" above. Selecting is a click on a row, a label or a line; a newly placed order or a
fresh fill is selected automatically, and a fill, a stop or target hit and a close are announced
in the card's header for a few seconds.

**Traps.** The layer lives inside klinecharts' price-area container, so it stops `mousedown`,
`touchstart`, `pointerdown`, `click`, `wheel` and `contextmenu` from reaching the chart (a pan, a
wall seek, the watch menu) but lets `mouseup` and a button-down `mousemove` through (a pan ending
over the card). And `src/app.css`'s `.klinecharts-pro * { border-color }` loads after
`client/styles/trading.css` at equal specificity: a rule here that colours a border is scoped `.wd-oc …` or
`.wd-tk …`. The card's fields stop their keystrokes (but Escape) at the field, since klinecharts
handles keys on the same container.

## Gating

A live wall always mounts it (`mountPaperTrading`); a replay wall mounts the replay dock instead.
It was gated on the server's `sim` capability until 2026-11-28; every server has it, so the
client no longer checks.

## The order ticket

Top to bottom (2026-10-03): the instrument and what is already open on it (`Long 10K · −1.90 USD ·
1 order`); **SELL at the bid / BUY at the ask** with the spread between — a press picks the side,
sends nothing; Market / Limit / Stop; the price (limit/stop: pre-filled valid, with its distance from
where it would fill and the engine's refusal under it); size; stop loss; take profit; the figure
rows; a **note** sent with the order (`label`, shown on the card, in the popup and as the table
row's tooltip); the button (`Buy 10K EURUSD at market`, `… limit @ 1.12433`; Enter in any field
presses it); one-click trading and Reset. A problem is shown under the field it belongs to, and
Enter with one takes the focus there.

- **Size** — the number with its way of sizing as the unit (`prefs.ts` `SizeMode`): **units**;
  **lots** (100K units, forex only); **% risk** or **USD risk** (account currency) — the units that
  lose that much if the stop is hit (`unitsForRisk` / `unitsForRiskAmount`), floored to the
  instrument's unit precision so the loss never exceeds it; **USD value** (`unitsForNotional`, at
  the mid); **% margin** (`unitsForMarginPercent`, needs `/instrument`'s `marginRate`). Everything
  ends as units. Switching carries the order's current size across (1% risk at a 20-pip stop becomes
  that many lots, that value, that margin), and each mode's number is remembered. −/+ step on a grid
  (1,000 units, 0.01 lots, 0.25%, …).
- **Stop loss / take profit** in **pips**, **price** or **% bal** — the balance lost at the stop or
  made at the target at the planned size (`levelForBalancePercent`, rounded toward the entry). % bal
  is refused while sizing by risk (% or amount), which already fixes the loss. Switching how a level
  is stated converts what was typed. An empty field's + starts ten pips out.
- **Risk N%** puts the stop where the planned size loses N% of the balance; **1R / 2R / 3R** put the
  target at that multiple of the stop's distance.
- **Figures** of the order as it would be sent: size and lots, value, margin (flagged above the
  equity — the paper engine does not enforce margin, a live account would), pip value, R:R. Risk and
  reward with their share of the balance are each level's readout.

Everything percent-of-balance needs a conversion to the account currency: 1:1 when the account is
the quote, the mid when it is the base, or a pair the session holds a quote for (GBPUSD for EURGBP;
a replay of a cross reads that pair's stored bars beside it, `client/replay/quotes.ts`). Without one
the ticket says so rather than guessing.

Moved to another instrument, the ticket keeps nothing that would mean something else there: an
armed Confirm, a resting price (started again from this market), and any stop, target, trail,
breakeven or "Notify at" stated as a price or a price difference, or in a unit this instrument cannot
state (pips on an index, × ATR before this chart has one, R once the stop is gone), is cleared. Pips,
% of balance, % of price, × ATR and R carry.

The ticket is built once. It used to be rebuilt on every session notification — every two seconds
while anything is working — which took focus and a half-typed price away from whoever was typing.

## Pips (OANDA)

A pip is the instrument's `forexPipLocation` decimal (EURUSD −4 → 0.0001, JPY −2 → 0.01);
display precision is one finer. The ticket takes SL/TP as a **pip distance** by default (a
toggle switches to absolute price), converted from the resting price for a limit/stop else the
fill side; a long's SL is below / TP above, a short's reversed. The spread shows in pips on the
ticket, and P&L in pips beside currency in the tables.
