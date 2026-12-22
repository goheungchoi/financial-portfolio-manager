# Part 2 — Orders, the broker layer, money and risk rules

Read from the code on 2026-11-19. Read-only: nothing was run, no KIS call, no database read.

**Which code this describes.** Written from `9c89338` and amended with the removal of the automatic U.S. buy block
(9.1). Line numbers are those of `9c89338`; the removal moved `live-engine.cjs` lines by +1 from line 5, +4 from
about line 60 and +6 after `autoSubmit`. Every citation also names a searchable identifier, so use that when a line
has moved.

Conventions: "(inferred)" marks a conclusion not read from one line. "Not determined" means I did not find or read it.
"Audit" is `artifacts/reviews/2026-11-19-order-rule-audit/audit.md`; "implementer note" is `implementer-note.md` beside
it. Where I repeat one of their readings without re-reading the line myself, it says "(audit, not re-read)".

File names that differ from the brief: the paper engine is `electron/paper-engine.cjs` (there is no `paper.cjs`).
There is no `order-tracker.cjs` or `order-batch.cjs`: the tracker is `Automation.trackOrders` and the batch is
`Automation.placeBatch`, both in `electron/automation.cjs`.

---

## 1. The picture in plain words

- An **order** starts as a *proposal* in one of two engines (`LiveEngine`, one for Korea and one for the U.S.), saved
  with status `Ready`. It comes from one of three places: an AI review, a conditional order that fired (a stop, a take
  profit, an entry), or the user's own order ticket.
- A proposal is **sent** either by the user (pressing "Approve LIVE order" / "Approve MOCK order"; the button sends
  the confirmation phrase `PLACE LIVE ORDER` / `PLACE MOCK ORDER`, which the engine checks; nothing is typed) or automatically (`autoSubmit`), if the
  market's automatic switch is on. Both go through the same `send()` function, which runs every check again.
- Sending has two KIS steps: a **check** ("prepare": session, price, KIS's own buying power, other open orders) that
  returns a 15-second **ticket**, and the **placement** with that ticket.
- All KIS requests run in a separate **worker process**, one at a time, through one **queue**. An order holds the
  queue between its check and its placement.
- Every **buy** must also fit a **funding ledger** shared by both markets, because Korean won can pay for U.S. buys.
- After sending, the app **reconciles** each open order with KIS's order history every 30 seconds, and a **tracker**
  moves open orders to the best bid or ask every 3 seconds.
- Orders are **limit orders only**, 1 to 10,000 shares, in both markets (`live-engine.cjs:111` `propose`;
  `kis-client.cjs:312` `ORD_DVSN` '00'; `kis-overseas.cjs:137` `ORD_DVSN:'00'`).

---

## 2. Broker layer

### 2.1 The service and its queue — `electron/kis-service.cjs`

Plain words: the main process never talks to KIS itself. `KisService` starts a utility process
(`kis-worker.cjs`), posts one message per request, and waits for the reply.

- **One class, three workers.** `KisService` also runs the AI provider worker and the calendar worker; only the KIS
  worker's requests are tagged and recorded (`kis-service.cjs:7`, `:27` `isKis`, `:36-41`).
- **Queue.** `request()` → `enqueue()` chains each request on `this.queue`, so one runs at a time
  (`kis-service.cjs:42-49`). The worker itself answers `BUSY` to a second message while one is running
  (`kis-worker.cjs:9`).
- **Timeout.** A KIS request that gets no reply in 90 s disconnects the worker and fails with `REQUEST_FAILED`
  (`kis-service.cjs:72`).
- **Cooldown.** When a failure carries `retryAt` (a rate limit), the service remembers it (`cooldownUntil`,
  `kis-service.cjs:19`). Until then every request is refused before it is sent, as `RATE_LIMITED` with
  `notSent:true` (`kis-service.cjs:43`).
- **Generation.** `disconnect()` raises `generation`, empties the queue and kills the worker; a request queued under an
  older generation fails with `BROKER_UNAVAILABLE` (`kis-service.cjs:43`, `:77`). A worker that exits rejects everything
  pending with `BROKER_UNAVAILABLE` (`:21-23`).
- **Hold.** `hold(fn,{label,limitMs=30000})` lets one order keep the queue from its check to its placement: the hold
  is taken in turn; requests made inside `fn` go straight to the worker; everything else waits. After 30 s the hold is
  released anyway and `onHoldLimit` is told (`kis-service.cjs:55-67`). `main.cjs:263` logs "KIS queue released by its
  limit". `ahead()` lists what a new request would wait behind (`kis-service.cjs:53`).
- **Failures record.** Every failed KIS request leaves a record: time, operation, the app's code, KIS's code, how long
  it waited and ran, and whether it was refused before sending (`noteFailure`, `kis-service.cjs:28-32`). The service
  keeps the last 200 in memory; `main.cjs:261-262` stores them in the table `kis_failures` and trims it to 200 rows. No
  payload and no account data are kept. The error also gets `kisOperation`, so a failed review can name the request
  (`kis-service.cjs:40`; used at `automation.cjs:868`).

### 2.2 The worker — `electron/kis-worker.cjs`

Operations the order path uses (the engine names on the left; the U.S. engine's broker adds the `us-` prefix,
`main.cjs:258` `usBroker`):

| Engine request | Korea (worker) | U.S. (worker) | What it does |
|---|---|---|---|
| `live-context` | `live-context` `kis-worker.cjs:44-53` | `us-context` `:31` | Balance, up to 20 quotes, the session now |
| `prepare-order` | `:54-59` | `us-prepare-order` `:37` | The check; returns a ticket |
| `place-order` | `:60-65` | `us-place-order` `:38` | Places with the ticket |
| `revise-order` | `:66-68` | `us-revise-order` `:36` | Revise price or cancel |
| `orders` | `:72-74` (`getActivity`) | `us-orders` `:33` | The day's order history |
| `charges` | `:69-71` | `us-charges` `:34` | Fees KIS reports |
| — | `refresh`/`import` `:105-109` | `us-balance` `:40` | Balance alone |

- The worker computes the tradable session itself (`market-sessions.tradableNow`) from the switches the app passes in
  `data.sessions` (`kis-worker.cjs:30`, `:48`, `:56`).
- **Error codes leave the worker through one function**, `relayCode` (`kis-worker.cjs:112`, `worker-codes.cjs:13-16`).

### 2.3 Error codes — `worker-codes.cjs`, `us-errors.cjs`, `broker-errors.cjs`

- **Korea**: only the codes in `KR_ALLOWED` pass; anything else becomes `REQUEST_FAILED` (`worker-codes.cjs:5-8`,
  `:16`).
- **U.S.**: `publicUSCode` passes the `BASE` codes, the `US_(BALANCE|CASH|QUOTES)_*` stage codes, and — only for the
  three order operations — `PRICE_MOVED`, `INSUFFICIENT_CAPACITY`, `OPEN_BROKER_ORDERS`, `INVALID_ORDER`,
  `ORDER_UNCERTAIN`. Anything else becomes `US_REQUEST_FAILED` (`us-errors.cjs:1-7`). This is the fix of audit item 3,
  committed in `9c89338`; I confirmed it in the code.
- **Not sent.** For the four sending operations, an error marked `notSent` is relabelled `ORDER_NOT_SENT`, except an
  expired ticket, which keeps `TICKET_EXPIRED` (`worker-codes.cjs:9-14`).
- **HTTP level.** `broker-errors.cjs:2` `responseError`: KIS code `EGW00201` or HTTP 429 → `RATE_LIMITED`; 401/403 →
  `AUTH_FAILED`; 5xx → `SERVER_ERROR`; else `REQUEST_FAILED`.
- **What a failed order request means** (`kis-client.cjs:8-10` `orderError`): KIS refused it → `BROKER_REJECTED`;
  refused locally before sending → `ORDER_NOT_SENT`; anything else → `ORDER_UNCERTAIN` (it may be at KIS).
- **Classification for conditional orders** (`broker-errors.cjs:11-17` `classify`): `temporary`, `broker`,
  `uncertain`, `check`, or `internal` (a fault in the app, with file and line).

### 2.4 The HTTP client and rate limiting — `kis-client.cjs`

- Requests are serialised again inside the worker (`httpQueue`) and spaced: 650 ms apart on a live account, 1,500 ms
  on mock (`kis-client.cjs:66-69`). Most calls also wait 550 ms first (`:181`, `:225`, `:240`).
- A GET that fails with a network error, timeout or server error is retried once after 1.2 s; a POST (an order) is
  never retried (`kis-client.cjs:73`).
- A rate limit from KIS sets a local back-off: 60 s, doubling with each one inside 10 minutes, at most 300 s
  (`kis-client.cjs:73` `rateLimitedUntil`). During it, requests are refused locally with `notSent` (`:71`).
- Each request times out after 15 s (`kis-client.cjs:79`).
- The account key is an HMAC of environment + account number + product code; the U.S. key is the same with `:US`
  appended (`kis-client.cjs:187`, `:246`).

### 2.5 Korea — the check and the placement (`kis-client.cjs`)

`prepareOrder` (`kis-client.cjs:263-293`), in order:

1. Shape: six-digit code, Buy/Sell, 1–10,000 shares, whole-won price → else `INVALID_ORDER` (`:265`).
2. Credit orders: live accounts only (`FEATURE_UNAVAILABLE`), never in an extended session (`:264`, `:266-269`).
3. `checkSession` (`:248-262`): outside the app's window → `SESSION_CLOSED`. Live accounts also ask KIS's holiday
   calendar once a day (`CTCA0903R`); mock accounts use weekdays only.
4. Quote (`FHKST01010100`; the Nextrade feed `NX` in an NXT session): the price must be on the tick unit and the stock
   not halted → else `INVALID_ORDER` (`:271-273`).
5. The limit must be within **2%** of the quote → else `PRICE_MOVED` (`:274`).
6. Balance, then KIS's own capacity:
   - cash buy: `inquire-psbl-order` (`TTTC8908R`); refused when quantity is above `nrcvb_buy_qty` or
     `limit × quantity × 1.02` is above `nrcvb_buy_amt` → `INSUFFICIENT_CAPACITY` (`:286-288`);
   - sale: quantity above the holding's orderable quantity → `INSUFFICIENT_CAPACITY` (`:289`);
   - credit: KIS's credit capacity or the matching loan/short lot (`:277-284`).
7. The day's order history, then the open-order guard (2.9) → `OPEN_BROKER_ORDERS` (`:290-291`).

It returns the balance, the price, and `capacityRaw` (KIS's figures, stored in `broker_capacity`).

`placeOrder` (`kis-client.cjs:309-319`): `order-cash`, limit order, exchange `KRX` or `NXT` from the session's route.
A reply without an order number is `ORDER_UNCERTAIN`. A credit order goes to `placeCreditOrder` (`:295-307`), which
first refuses any credit path that is not executable (`CREDIT_PATH_UNVERIFIED`).

`reviseOrder` (`:322-332`): `order-rvsecncl` for all unfilled shares; `exchange` defaults to `'KRX'`. **The engine never
passes an exchange** (`live-engine.cjs:530`), so a revise or cancel always names KRX, also for an NXT order. In practice
the engine refuses to revise any extended-session order first (`live-engine.cjs:506`), so the NXT case is not reached
through the app (inferred).

### 2.6 U.S. — the check and the placement (`kis-overseas.cjs`)

`prepare` (`kis-overseas.cjs:133`), in order:

1. Shape: `NASD|NYSE|AMEX:TICKER`, 1–10,000 shares, price at least $1 in whole cents → `INVALID_ORDER`.
2. Not in an extended session and the regular session closed → `SESSION_CLOSED`.
3. Quote (the daytime feed in the daytime session); limit more than **2%** from it → `PRICE_MOVED`.
4. Balance. A sale above the orderable quantity → `INSUFFICIENT_CAPACITY`.
5. A buy: KIS's buying-power query (`TTTS3007R`). If KIS's integrated figure is larger than its foreign-currency
   figure, integrated margin is taken as on (`buying-power.cjs:10` `integratedOn`) and the integrated figures are used.
   Refused when quantity is above KIS's quantity or `quantity × limit × 1.02` is above KIS's amount →
   `INSUFFICIENT_CAPACITY`.
6. The day's order history and the open-order guard → `OPEN_BROKER_ORDERS`.

`place` (`:135-137`): the regular `order` endpoint (also used for pre- and after-market); the KIS daytime session has
its own endpoint, live accounts only. `revise` (`:140-145`) works only while the regular session is open
(`SESSION_CLOSED` otherwise).

U.S. order history: live accounts query `NASD` only and the worker maps the daytime and three-letter exchange codes
back to the regular ones; rows of other markets are dropped and counted (`kis-overseas.cjs:3-7`, `:66-71`).

### 2.7 The 15-second ticket — `order-tickets.cjs`

The check stores `{command, session, expiresAt: now+15 s}` under a random ticket id (`kis-worker.cjs:37`, `:57`).
`takeTicket` deletes the ticket and refuses one that is missing, of the other market, or older than 15 s, with
`TICKET_EXPIRED` marked `notSent` (`order-tickets.cjs:6-10`). So the placement always sends exactly the command that
was checked, once. The ticket's age is returned (`ticketAgeMs`) and kept on the order's `timings`.

At placement of an extended-session order the worker checks that the same session is still open, else
`SESSION_CLOSED` (`kis-worker.cjs:38`, `:63`). A Korean regular-session order is **not** re-checked for the session at
placement by the worker (`kis-worker.cjs:63` only covers non-regular sessions); the U.S. client does re-check
(`kis-overseas.cjs:135`).

### 2.8 Sessions, hours and calendars

**Regular windows the app trades in**

| Market | Exchange hours | App's order window | Source |
|---|---|---|---|
| Korea | 09:00–15:30 Seoul | 09:00–15:20 | `kr-hours.cjs:18` `OPEN`, `APP_END`; `market-sessions.cjs:25` |
| U.S. | 09:30–16:00 New York (13:00 on early-close days) | until 10 minutes before the close | `kis-overseas.cjs:23` (`<(early?780:960)-10`); `market-sessions.cjs:34` |

**Extended sessions** (all off by default; live accounts only — `market-sessions.cjs:42` `tradability`):

| Session | Hours (local) | Setting | Route | Automatic? |
|---|---|---|---|---|
| NXT pre-market | 08:00–08:50 | `sessionKrNxt` | NXT limit | yes, with the size cap |
| NXT after-market | 15:30–20:00 | `sessionKrNxt` | NXT limit | yes, with the size cap |
| U.S. pre-market | 04:00–09:30 | `sessionUsPre` | regular order endpoint | **no: always waits for approval** |
| U.S. after-market | 16:00–19:00 in standard time, 16:00–20:00 in summer time, to 09:00 KST (13:00–17:00 early) | `sessionUsAfter` | regular order endpoint | **no: always waits for approval** |
| KIS daytime (Nasdaq or Blue Ocean, routed by KIS) | from 2026-12-07: 20:00 (previous day)–04:00 in standard time, 21:00–04:00 in summer time (10:00–18:00 / 10:00–17:00 KST); before: 20:00–04:00 in both seasons | `sessionUsDaytime` | daytime endpoint | yes, with the size cap |
| KRX pre-open, KRX after close | 08:30–08:40, 15:40–16:00 | none | — | shown, "Not supported by the app yet" |

Sources: `market-sessions.cjs:22-41` (`KR_SESSIONS`, `US_SESSIONS`, `TOGGLES`, `ROUTES`), `automation.cjs:244`
`sessionOptions`, defaults `automation.cjs:15`. Extended orders stop 5 minutes before their session ends; when several
sessions are open the regular one wins, then Nextrade (`market-sessions.cjs:64-72` `tradableNow`). The KRX after-hours
single-price session ended on 2026-09-14 and is kept only so screens can say so (`ENDED_SESSIONS`, `:29-30`).

**KIS's U.S. hours from 2026-12-07** (`F-KIS-US-HOURS-2026-12`, KIS's Open API notice of 2026-12-02; found when U.S. venues
began a 21:00–04:00 New York overnight session on 2026-12-06). The U.S. after-market ends at 09:00 KST, so 19:00 New York
in standard time (before, the app said 20:00 in both seasons and could try to send an approved after-market order in an
hour KIS no longer accepts). The 19:00 end is not dated: KIS's notice gives no date it began, so the app shows 19:00 for
past winter days too. The daytime session is 10:00–18:00 KST in standard time and 10:00–17:00 KST in summer time
(21:00 New York start), a dated row from 2026-12-07 (`market-sessions.cjs` `US_SESSIONS`; the season is the evening the
session starts, `usSummer`). KIS routes each daytime order to Nasdaq's overnight session or Blue Ocean, so the venue label
names neither for certain, and the Home Markets card says so under the daytime row (`note`). Nasdaq's own overnight
session is not a row of its own: through KIS it is reached by the daytime route. Nothing else about what the app may
trade changed.

**KIS's U.S. quotes across the Korean morning** (observed once, 2026-12-09, read-only reads of one stock at 07:30, 10:05,
10:30 and 11:30 KST through the price and price-detail endpoints; facts, not yet used by the app):
- the regular-venue quote (NAS and the other three-letter codes) carries after-market prices: its last is the
  after-market last, not the regular close;
- between 10:00 and 11:00 KST the daytime venue (BAQ) already shows the new daytime session (its base the regular
  venue's after-market last), while the regular-venue quote still shows the previous after-market last against the
  previous regular close;
- by 11:30 KST the regular-venue quote has rolled to the new day: its base is the after-market last, not the regular
  close, and its last follows the daytime trading.
Not known: the exact time the regular-venue quote rolls (between 10:30 and 11:30 on the one day seen), whether the
ranking endpoints roll the same way, and which U.S. day KIS files a daytime order or a revision of it under. So a change
computed as last / base − 1 is not "today's regular session against the previous regular close" in the Korean daytime;
where the app does that is listed for a later design.

**A daytime order's lifetime** (`market-sessions.cjs` `usDaytimeSession`). KIS cancels an unfilled daytime order before
pre-market starts, so an order sent in the daytime session can fill until that session's end (04:00 New York) and no later.
The order is dated the New York day it was made, which for one made after 20:00 New York is the day before its session's
U.S. trading day. Before 2026-12-08:
- the reconcile (`live-engine.cjs` `reconcile`) read only the order's own day and closed it as "expired at the session
  end" once that New York day was past, at New York midnight (14:00 KST in standard time, 13:00 in summer time), while KIS
  could still fill it for up to 4 hours. From then until the end, the app counted the order closed: its funding released,
  the open-order and extended-size caps and the buy-back block no longer counted it, the tracker and the reconcile no
  longer read it, so a fill in those hours reached the app only through the balance (as an outside change);
- the nightly-read guard (`screen-wiring.cjs` `activeUntil`) counted it open until 20:00 New York of the next session
  day, about 16 hours past its end, which only held the nightly history reads back.
Now:
- the reconcile reads a daytime order's history on its own day and on its session's day, both from the start (which day
  KIS files it, and a revision of it, under is not confirmed; a fill filed under the session's day is seen at once, not
  after New York midnight). Only the own days of open orders are required reads, as before: a failed read of any other
  day never counts as a failed check, which blocks every new U.S. order, stops included;
- the rule (planner review B2): a daytime order is closed (cancelled, rejected, nothing left, expired) only in a pass that
  read both its days, or at the fallback time. A day that could not be read, for whatever reason and at whatever hour,
  means it is not closed in that pass: settling it from one day could close an order KIS still has open (one revised
  in KIS's app, whose revision is filed under the other day while the original row shows nothing left). If KIS refuses
  a date not yet begun on every pass, the order stays open until the first pass after New York midnight that reads it,
  or the fallback: the accepted cost. The console says once that the order is kept open;
- fills are booked from any day that was read, and a filled figure never goes down (a row that showed more filled may
  be missing from a later read);
- a row from the session's day is taken only when it names the same stock and side and, for the order's own number, its
  original quantity (KIS may give a number again the next day); when both days hold a matching row with one number, the
  one showing more filled is taken;
- it expires after a pass that read both days, past its session's end plus a 10-minute margin (`DAYTIME_GRACE_MS`: KIS's
  history may show a fill made just before the end a little later, and the PC clock may run fast). The fallback, when
  the session's day cannot be read, is the end of that day's after-market (19:00 New York in standard time, 20:00 in
  summer time), so it never spans a second daytime session; the console says so. Limit: from the margin's end (about
  04:10 New York) to the fallback, such an unread order counts in the open-order and extended-size sums;
- every close of a daytime order sets `expiredAt`, from which its history is read again 1, 5, 15, 60 and 180 minutes
  after and once at the next daytime session's start (when later than those), then never. A slot is used up only by a
  pass that read every day of the order; a failed one is tried again on the next pass, at most 10 times. A fill KIS
  lists later is booked on it (filled, fill price, costs), its funding commitment follows the fill, its reason becomes
  "filled; KIS reported it after the session ended" (or "expired at the session end; KIS reported fills after it ended"
  when some shares stayed unfilled), and the console says so once; a row with nothing new never reopens it. Korean
  orders and other U.S. orders are not read again: with nothing open the reconcile makes no call, as before;
- days are read in order and each order settled once all its days are read, so a failing later required read does not
  hold back orders whose days were already read (as before the change);
- `activeUntil` ends a daytime order at its session's end plus the margin, and any other U.S. order at the after-market's
  end, 19:00 New York in standard time and 20:00 in summer time (it said 20:00 in both).
Also (follow-up): while a day is unread, a revision known from it is kept (its order number and price), so the
commitment for the remaining shares stays at the revised price; a reread that read both days takes KIS's own final
status and reason (a rejection releases the funding as when read in time; a KIS cancellation ends the app's "expired at
the session end"), never reopening the order and never lowering a fill; and the "Daytime order kept open" note is also
written, once, when an unread session day holds open an order the rows read would have closed, before New York midnight
too.
Limits:
- while KIS's order history for a daytime order's session day cannot be read, an order KIS has already cancelled or
  rejected stays counted as open, with its money held, until the read works or the end of that day's after-market;
- a correction by KIS that lowers a fill is not applied to a daytime order;
- an open daytime order costs two history reads a pass;
- when rereads keep failing they stop after about a hundred calls in a day.
Every other order is as before (tests/us-daytime-lifetime.test.cjs).

**Orders KIS refuses for a price.** KIS's notice says orders priced far outside the order book may be blocked without
notice. The app sends only limit orders within 2% of the session's own quote (`kis-overseas.cjs` `prepareNow`). An order
KIS refuses in its reply ends Rejected with KIS's reason (`BROKER_REJECTED`); one whose reply is unclear is Uncertain until
the reconcile finds it in KIS's history, where a blocked order shows as refused or cancelled and closes so; one KIS never
lists stays Uncertain, counted as open (it blocks the same stock and counts in the caps), until it is found or you confirm
on the order that KIS never took it (\`live-engine.cjs\` "not taken", Rejected \`ORDER_NOT_SENT\`); it is never counted as filled. Nasdaq's order book
stops for about 5 minutes at 17:55–18:00 KST; the app already stops extended orders 5 minutes before a session ends.

**Dated exceptions.** `kr-hours.cjs` holds Korean days with other hours, kept by hand. One entry: 2026-11-19 (college
entrance exam day), everything one hour later: regular 10:00–16:30, the app's last order 16:20, no NXT pre-market
(`kr-hours.cjs:9-16`). `krWindow(day)` and `sessionOn(day,row)` are read by `market-hours.cjs:7`,
`market-sessions.cjs:47` and `kis-client.cjs:252`, so the scheduler, the session list and the order-time guard agree.

**Calendars.**
- Korea: `calendar-worker.cjs` holds a live key for one purpose, KIS's holiday calendar; `main.cjs:83-89` stores it in
  `kr_calendar(day, open, fetchedAt)`; the comment at `main.cjs:83` says every 6 hours. Without it: weekdays, plus days
  the app learns are closed when KIS says so during a session check (`automation.cjs:259-260` `noteSessions`).
- U.S.: holidays and early closes are computed in code (`kis-overseas.cjs:12-25` `usSession`; the same rules in
  `business-days.cjs:12-18`).
- `market-hours.cjs` is the scheduler's clock (which markets accept orders now, the next open, the pre-open review 10
  minutes before; `PRE_OPEN_MS`, `:4`).

### 2.9 The open-order guard — `broker-open-orders.cjs`

From the day's KIS order history (any channel, the user's own orders in KIS included):

- "Several open orders" **off**: any open order in that market refuses the check (`OPEN_BROKER_ORDERS`).
- **On**: only an open order of the **same stock** refuses it; the others are returned so the engine can count them
  (`broker-open-orders.cjs:13-16`). A U.S. stock is compared by ticker, whatever exchange code it is filed under
  (`sameStock`, `:11-12`).

### 2.10 Quotes and the feed — `kis-stream.cjs`, `kis-market.cjs`

- Korean prices stream over a WebSocket (`H0STCNT0` trade frames) for up to 20 symbols: holdings first, then the
  symbols open on Charts (`kis-worker.cjs:6`, `kis-stream.cjs:42-48`). Frames are validated and de-duplicated
  (`parseTradeFrame`, `TradeDeduplicator`).
- No message for 120 s, an error or a close → reconnect with a delay doubling from 1 s to 60 s; status
  `reconnecting` (`kis-stream.cjs:70`, `:92-98`).
- `buildKisMarket` builds the Market view: a quote is stale when it is over 60 s old; the feed is `error`, `stale` or
  `connected`, and on error names the request, the time and KIS's code (`kis-market.cjs:6-12`).
- U.S. prices are not streamed; they come with each `us-context` read. How often that runs is in `main.cjs`
  (`automation.refreshUS`, `main.cjs:291`); `trailing-stops.cjs:14` says "about once a minute". Exact timer: not
  determined.

---

## 3. The engines

### 3.1 One engine per market — `electron/live-engine.cjs`

`main.cjs:249` creates the Korean engine (`live`) on `kisService`; `main.cjs:266` creates the U.S. engine (`usLive`)
on `usBroker` with `{market:'US'}`. Differences set in the constructor (`live-engine.cjs:12`): the trading day (Seoul
date for Korea, New York date for the U.S.), the symbol format, and the price grid (whole won; cents).

Two switches per engine, both in memory only, so both are **off after every app start**:

- `enabled` — trading for this market is on. Set by `configure(limits, 'ENABLE LIVE'|'ENABLE MOCK')`
  (`live-engine.cjs:29-47`), cleared by `stop()` (`:61`) and, with several open orders off, by an unclear order reply
  (`:236`).
- `autoEnabled` — automatic sending is on. Set by `enableAuto('ENABLE AUTO LIVE'|'ENABLE AUTO MOCK')` (`:62`).

"Start auto trading" on Home (`auto-launch.cjs:10-29` `start`) runs `configure` and `enableAuto` for each engine in
scope with the saved limits, and saves `enabled:true, autoSubmit:true` in the app's settings. "Stop"
(`auto-launch.cjs:45`) turns everything off; existing broker orders stay.

### 3.2 The order record (table `live_intents`, one JSON payload per order)

Written by `save()` in one transaction with the funding commitment (`live-engine.cjs:27`).

| Field | Meaning | Set at |
|---|---|---|
| `id`, `accountKey`, `market`, `currency`, `environment`, `source:'kis'` | identity | `propose` `:126` |
| `symbol`, `side`, `quantity`, `limitPrice`, `notional` | the order; `notional` = quantity × price, raised by a revision | `:126`, `:529`, `:536` |
| `status`, `reason` | see 3.3; `reason` is the refusal code | throughout |
| `createdAt`, `expiresAt` (= created + 120 s), `day` | times; `day` is the market's trading day | `:126` |
| `costPerShare`, `costSettings`, `costEstimate`, `resultCosts`, `reportedCosts`, `fillPrice` | cost estimate, then KIS's figures | `:114`, `:196`, `:426-428`, `refreshCharges` `:459-494` |
| `product`, `requiresApproval`, `approvalReason` | product class (leveraged, inverse, unclassified) and the hold | `:126`, `holdForApproval` `:295-297` |
| `credit`, `restriction` | Korean credit kind, KIS credit type, loan date | `:126` |
| `session` | extended session id, when not regular | `:179` |
| `madeBy` | `'review'`, `'conditional'` or `'ticket'` | `automation.cjs:1171`, `:1507`; `main.cjs:334`, `:712` |
| `reviewId`, `conditionalId` | where it came from | same lines |
| `sentBy` | `'auto'` or `'you'`, written when it is marked Submitting | `:220` |
| `tracking` | the AI's bounds: `{bound, cancelAfter, cancelIf}` | `automation.cjs:1171`, `:1507` |
| `timings` | `otherMarketMs`, `aheadOfCheck`, `holdWaitMs`, `checkMs`, `checksMs`, `fundingMs`, `aheadOfPlace`, `placeMs`, `ticketAgeMs`, `holdReleasedByLimit` | `:152-231` |
| `brokerOrderId`, `organization`, `acceptedAt` | KIS's reply | `:222` |
| `brokerOrderIds`, `currentBrokerOrderId`, `currentOrganization`, `currentPrice`, `chain`, `revisions`, `cancelRequestedAt` | the order's chain of KIS numbers | `:428-429`, `:535-536` |
| `pendingRevision`, `unconfirmed`, `trackingStopped`, `handsOff` | a revision in flight; one whose reply was lost; tracking paused; the user took it over in KIS | `:529`, `:538-539`, `:429` |
| `filled`, `filledObservedAt`, `reconciledAt`, `closedReason` | fills from KIS history | `:428-429`, `:449` |
| `notSentCause`, `retryAt`, `notSentAt`, `brokerCode` | why it did not go out | `:232-233`; `automation.cjs:1600` |

`madeBy` and `sentBy` exist only on orders made from 2026-11-19; older orders make no claim (`order-origin.cjs:1-9`).

### 3.3 Order statuses

| Status | Meaning | Comes from | Goes to |
|---|---|---|---|
| `Ready` | A proposal. Nothing at KIS. Expires 120 s after creation | `propose` `:126` | `Submitting`; stays `Ready` when held for approval or refused before KIS; `Rejected` via `endUnsent` |
| `Submitting` | Saved just before the placement request | `:220` | `Accepted`, `Rejected`, `Uncertain` |
| `Accepted` | KIS gave an order number | `:222`; `linkUncertain` `:575` | `Partially filled`, `Filled`, `Canceled`, `Rejected` (reconcile) |
| `Partially filled` | Some shares filled, still open | `applyHistory` `:428`; `order-chain.cjs:31` | `Filled`, `Canceled` |
| `Filled` | All shares filled | `order-chain.cjs:31` | final |
| `Canceled` | Cancelled at KIS, expired unfilled, or left open from an earlier day | `order-chain.cjs:30-31`; `reconcile` `:449` | final |
| `Rejected` | KIS refused it (`BROKER_REJECTED`), or it never left the app (`ORDER_NOT_SENT`, `SESSION_CLOSED`, `CREDIT_PATH_UNVERIFIED`, or any refusal code via `endUnsent`) | `:232-233`; `automation.cjs:1599-1600` | final |
| `Uncertain` | KIS's reply was unclear; the order may be there | `:233` | settled by reconcile, or by the user with `linkUncertain` (`:571-576`, phrase `LINK BROKER ORDER`) |
| `Cancellation uncertain` | Listed as an open status in many checks (`live-engine.cjs:143`, `funding-ledger.cjs:20`, `credit-paths.cjs:27`) | **No code in `electron/` assigns it** (searched `status:'Cancellation uncertain'`); a cancellation with no clear reply is recorded as `trackingStopped` + `unconfirmed` instead (`:538-539`) | — |

How the screen words them (`activity-today.cjs:41-50` `stateOf`): Filled; "Rejected by KIS"; "Not sent" + reason;
"Partly filled (n of m)"; "Open"; "Waiting for your approval" (a `Ready` order not yet expired); a `Ready` order past
its 120 s reads "Not sent: it expired unapproved" (or its own reason); Canceled.

Paper statuses are separate: proposals `Ready`/`Rejected`/`Submitted`; orders `Pending`, `Partially filled`,
`Filled`, `Canceled`, `Risk stopped` (`paper-engine.cjs:69`, `:82`, `:100`, `:105`, `:119`).

### 3.4 `propose` — making the proposal (`live-engine.cjs:106-127`)

Refuses, in order: a malformed command (`INVALID_ORDER`); a credit order on a non-live account
(`FEATURE_UNAVAILABLE`); trading off (`KIS_TRADING_DISABLED`); a stock not on the allowlist when one is set
(`INSTRUMENT_NOT_ALLOWED`); notional above the order cap (`ORDER_SIZE_LIMIT`); the product rules (`exposure.check`:
`LEVERAGED_NOT_ENABLED`, `LEVERAGED_EXPOSURE_LIMIT`; a buy's base unreadable: `RISK_DATA_UNAVAILABLE` from
`exposureBase`, `:412-413`); a credit path that cannot be sent (`CREDIT_PATH_UNVERIFIED`); a closing order larger than
its lot (`EXCEEDS_LOT`, `NO_SUCH_LOT`); the credit rules (`MARGIN_*`, `SHORT_*`).

It records whether the product rule requires approval (`requiresApproval`) and saves the order `Ready`. No KIS request
is made here.

### 3.5 `send` — the checks at sending (`live-engine.cjs:132-240`)

`submit(id, phrase)` is the user's send (`automatic:false`); `autoSubmit(id)` is the automatic one (`:131`, `:565`).
Both call `send`. One order at a time per engine: a second call gets `KIS_ORDER_BUSY` (`:133`).

In order:

1. Not `Ready` → returned as it is (no error) (`:136`).
2. Credit path not executable → `CREDIT_PATH_UNVERIFIED` (`:138`).
3. Wrong confirmation phrase (`PLACE LIVE ORDER` / `PLACE MOCK ORDER`) → `APPROVAL_REQUIRED` (`:140`).
4. Trading off, or more than 120 s since the proposal → `DISABLED_OR_EXPIRED` (`:141`).
5. Other open orders: with several open orders **off**, any order of this account that is Submitting, Uncertain,
   Accepted, Partially filled, or any Uncertain/Submitting order in the database → `RECONCILIATION_REQUIRED` (`:143`).
   **On**: only `openBlock` (`:249-255`) — order history unreadable while something is open, or an order of the same
   stock whose state is unknown.
6. Allowlist or order cap changed → `LIMIT_CHANGED` (`:144`).
7. Daily turnover: today's orders in the statuses Submitting, Uncertain, Accepted, Partially filled, Filled **and
   Canceled**, each at its full notional, plus this one, above the limit → `DAILY_TURNOVER_LIMIT` (`:145-146`).
8. For a buy, the **other market's balance** is read now, before the KIS check (`:153`).
9. The order takes the **hold** on the KIS queue (`:155-156`).
10. **KIS check** (`prepare-order`, 2.5/2.6). Its refusals: `SESSION_CLOSED`, `INVALID_ORDER`, `PRICE_MOVED`,
    `INSUFFICIENT_CAPACITY`, `OPEN_BROKER_ORDERS`, `FEATURE_UNAVAILABLE`.
11. Lot re-check on the fresh balance (`EXCEEDS_LOT`); another account connected → `ACCOUNT_CHANGED` (`:161-162`).
12. KIS's capacity answer is recorded (`broker_capacity`), never blocking (`:168-169`).
13. **Extended session**: U.S. pre/after-market + automatic → `EXTENDED_APPROVAL_REQUIRED`; this order plus the app's
    other open extended-session orders above `extendedMaxOrderPct` % of the base → `EXTENDED_SIZE_LIMIT` (`:175-179`).
14. The balance is observed for the loss check; the day's policy must be today's → `DAILY_SESSION_SETUP_REQUIRED`
    (`:183-185`).
15. Credit re-check (`LIMIT_CHANGED`, `FEATURE_UNAVAILABLE`) (`:186`).
16. **Product approval as the rules are now** (`approvalNow`, `:280-286`): an automatic send that needs approval is
    held (`holdForApproval`); a manual one only runs the check for its refusals (`:190`).
17. **Company share**: (held + the stock's other open buys + this order) × limit ÷ base above `maxCompanyPct` →
    `CONCENTRATION_LIMIT` (buys only) (`:193-194`).
18. Stopped or expired meanwhile → `DISABLED_OR_EXPIRED` (`:195`).
19. **Cash**: the cost with fees above available cash → `INSUFFICIENT_CAPACITY`. Korea: the smaller of deposit and
    settled (D+2) cash. U.S.: `buyingPower(...).usd` (section 4.2) (`:199-200`).
20. **Funding ledger** `admit` (section 4.1): `ACCOUNT_CHANGED`, `FUNDING_BALANCE_STALE`, `FX_STALE`,
    `FUNDING_OVERCOMMITTED`, `INSUFFICIENT_CAPACITY`; on success the amount is reserved (`:206`).
21. Last synchronous re-checks, releasing the reservation when they fail: `notSendable` (`DISABLED_OR_EXPIRED`,
    `ACCOUNT_CHANGED`, `LIMIT_CHANGED`, `:300-304`); approval again (`:211-212`); for an automatic **opening** order the
    loss restriction (`DAILY_LOSS_RESTRICTED`, `:218`, `:291-293`).
22. Saved `Submitting` with `sentBy` (`:220`).
23. **Placement** (`place-order` with the ticket) (`:222`). Outcomes:
    - order number → `Accepted`;
    - `ORDER_NOT_SENT`, `TICKET_EXPIRED`, or a local `RATE_LIMITED` → `Rejected`, reason `ORDER_NOT_SENT`,
      `notSentCause` `'ticket-expired'`, `'token-expired'` (KIS had ended the sign-in: the token fix) or `'rate-limit'`; trading stays on (`:232`);
    - `SESSION_CLOSED`, `CREDIT_PATH_UNVERIFIED` → `Rejected` with that reason (`:233`);
    - `BROKER_REJECTED` → `Rejected`, with KIS's code (`brokerCode`);
    - anything else → `Uncertain`, reason `ORDER_UNCERTAIN`. With several open orders off this also turns the
      market's trading **off** (`:236`).

Sales are never held back by the funding ledger, the loss restriction or the company-share rule.

### 3.6 `autoSubmit` and `holdForApproval`

`autoSubmit(id)` (`live-engine.cjs:565` at `9c89338`):

- automatic switch off → `AUTO_KIS_DISABLED`;
- a U.S. buy is treated as any other order: the market's automatic switch governs buys and sales alike (the block on
  automatic U.S. buys, `INTEGRATED_MARGIN_AUTOMATION_BLOCKED`, was removed in 1.5.69; see 9.1);
- the proposal already needs approval → returned with reason `APPROVAL_REQUIRED`, nothing sent;
- otherwise `send(..., {automatic:true})`. `EXTENDED_APPROVAL_REQUIRED` and `PRODUCT_APPROVAL_REQUIRED` are caught and
  returned as an order waiting for approval; every other error is thrown to the caller.

`holdForApproval` (`:295-297`) writes `requiresApproval:true`, `approvalReason` and reason `APPROVAL_REQUIRED` on the
`Ready` order and throws `PRODUCT_APPROVAL_REQUIRED`. It does **not** extend `expiresAt`. The user's approval is
`submit`, which refuses anything older than 120 s with `DISABLED_OR_EXPIRED` (`:141`). So an order "waiting for your
approval" can be approved only within two minutes of its creation (audit item 7; confirmed). `approvalReason` is stored
but not shown (implementer note, item 8: no reference in `src/`; not re-read).

### 3.7 `reconcile` — bringing orders up to date (`live-engine.cjs:442-455`)

- `main.cjs:240` runs it for each market at most every 30 s when the KIS queue and the engine are idle; a review runs
  it first (`automation.cjs:561`, `:294-296`).
- For each day with an open order it reads the day's history, stores every row in `broker_orders`
  (`recordHistory`, `:438-439`), and applies it to each open order through `order-chain.resolve`.
- **Chain** (`order-chain.cjs:15-35`): a revision at KIS gets a new order number linked by the original number; the
  chain follows every link, sums fills across them, and takes the status from the last link. Numbers are compared
  without leading zeros.
- A link the app did not create means the user changed the order in KIS: `handsOff` is set and the tracker leaves it
  alone (`:429`; `revise` refuses with `ORDER_TAKEN_OVER`, `:505`).
- An order still `Accepted`/`Partially filled` from an **earlier day** is saved `Canceled`, "expired at the session
  end" (`:449`).
- `reconcileHealth` counts failed reads. After 3, one alert: "Order status could not be confirmed with KIS…"
  (`automation.cjs:304-309`). While it has failures and something is open, the review context says so
  (`orderReconciliation`, `:431-435`) and, with several open orders on, no new order is sent (`openBlock`, `:250`).
- An order whose placement was unclear cannot be matched by reconcile, because it has no KIS number
  (`order-chain.cjs:16` returns null without `brokerOrderId`). It stays `Uncertain` until the user links it with
  `linkUncertain`, which demands the same symbol, side, quantity and price (`BROKER_ORDER_MISMATCH` otherwise)
  (`:571-576`) (inferred from the two functions).

### 3.8 `revise` and cancel (`live-engine.cjs:502-541`)

Refusals: not open (`ORDER_NOT_OPEN`), taken over (`ORDER_TAKEN_OVER`), paused (`TRACKING_STOPPED`), an
extended-session order (`FEATURE_UNAVAILABLE`), a bad price (`INVALID_ORDER`).

Raising a buy's price is new exposure, so `revisionStop` (`:543-564`) applies the saved limits again:
`DISABLED_OR_EXPIRED`, `ACCOUNT_CHANGED`, `DAILY_SESSION_SETUP_REQUIRED`, `INSTRUMENT_NOT_ALLOWED`,
`ORDER_SIZE_LIMIT`, `DAILY_LOSS_RESTRICTED`, `DAILY_TURNOVER_LIMIT`, `CONCENTRATION_LIMIT`, the product rule
(`APPROVAL_REQUIRED`), and the ledger checks the increase (`admitRevision`). Lower prices, sale revisions and
cancellations are never held back.

Before the request a `pendingRevision` marker is saved, so a lost reply leaves the higher price committed. KIS
refusing, or the request limit refusing before sending, restores the order. Any other failure pauses tracking
(`trackingStopped`, `unconfirmed`) until history shows the link (`applyHistory`, `:416-424`). At start-up, a revision
interrupted by a restart is treated the same way (`:21`).

There is no user-facing "cancel" call on the engine other than `revise(id,{cancel:true})`; whether a screen calls it is
not determined (no `live:revise` or `live:cancel` IPC handler appears in the list at `main.cjs:708-717`).

### 3.9 The order tracker — `Automation.trackOrders` (`automation.cjs:1206-1236`)

Runs every 3 seconds while the app runs, auto trading on or not, unless `orderTracking` is off
(`automation.cjs:1964`; default on, `:15`).

- Every 60 s while a market's session is open it reads and stores the day's KIS order history.
- For each of today's open, regular-session app orders (not taken over, not paused, not cancelling):
  - its stop time passed or a cancel condition is met → cancel. A stop time from the app's session end (15:20 in Korea,
    `appEndAt`; the tracker stops there) up to, not including, the market's close (`closeAt`, both from market-sessions
    via `Automation.sessionEnds`; the review sees the app's end as `marketSession.session.ordersTrackedUntil`) is acted
    on in the last 90 seconds before the app's end; before 2026-12 such an order
    ran into the closing auction uncancelled (found in live use). A stop time at or after the close, or on a later day,
    is left to KIS's end of the day, as before. Such an order is therefore cancelled up to 90 seconds before the time it
    named, and an order first seen inside those 90 seconds is cancelled at first sight.
    A cancel KIS refuses is tried again 15 seconds later, not every tick; its reason is said at the first failure only;
  - **your own order's price mode** (order ticket, the user: "Fixed price" as the default; artifacts/reviews/
    2026-12-22-order-ticket). An order from your ticket (`propose(command,{ticket:true})`, main's `live:propose` and
    `us:propose`) carries `priceMode`: `'fixed'` (the default, also when the form sends no mode) is never moved in
    price; its stop time, fills and the session end still apply (the buy-back block never applies to your ticket). The
    engine holds it too: `revise` with a price on a fixed order is refused (`PRICE_FIXED`; a cancel is allowed), and
    `annotate` cannot change or remove a price mode or a follow order's bound (`INVALID_REQUEST`). The AI's open-order view
    shows it `tracked:false` with `fixedPrice` "fixed price: the app does not move it". A fixed short sale
    is held the same way, with no uptick floor raise (the user, 2026-12-22: "Never move it"); the floor is still checked when
    it is placed, and if KIS refuses or cancels it later that is shown as KIS's answer. `'follow'` is tracked as below, never past `tracking.bound` (a buy's most, a sale's least),
    which is required: `propose` refuses follow without a valid bound on the right side of the starting price
    (`PRICE_BOUND_REQUIRED`), a bound with fixed, an unknown mode, and a mode on any order that is not your ticket
    (`INVALID_ORDER`); a follow order saved with no usable bound is held like a fixed one. Orders with no `priceMode`
    (the AI's, conditional entries, stops, and yours placed before this change) are tracked as before until they close.
    Before this change your own order followed the market with no bound while order tracking was on (step 1 of the
    design, confirmed by test). Extended-session orders are not tracked either way;
  - otherwise read the order book; move the order to the best bid (sale) or ask (buy) when that is **0.2% or more**
    from its price, never past the AI's bound (`order-pricing.cjs:6`, `:17-21`). In Korea the best price is KIS's book
    price, whole won on the instrument's own tick, used as it is; in the U.S. it is rounded to the cent (quotes can carry
    fractions of a cent); no rounding passes the bound, and the best price is compared with the bound itself. Found in live use: a
    Korean ETF's ask lay inside the bound on a finer tick than the stock tick table, and compared with the bound
    rounded to that table it looked beyond it, so the order was "held at your bound" below the ask all day.
    A book is usable only with finite numeric prices, and in Korea whole won (`usableBook`; a string or half-won price
    is no book).
  - an order that cannot fill where it is (a purchase below the ask, a sale above the bid) moves, 60 seconds after it
    became so, to the target of that moment however small the step; a target that changes meanwhile does not restart the
    minute (a flickering ask would otherwise hold it forever). After such a move the next is at least a minute later, so a
    gap under 0.2% costs at most one revision a minute. The clock is kept per order in memory (`strandedSince`) and
    dropped when the order is no longer tracked.
  - a refused price revision is tried again no sooner than 60 seconds later (`reviseRetryAt`) and counts as a try
    (`failedRevisions`); its reason is said at the first failure only, later refusals only read the order's status. Every
    refusal counts, including those where nothing reached KIS (its request limit, an expired sign-in) and the app's own
    holds (the daily loss check, a price that needs your approval, a session KIS will not revise in). An unclear reply
    (`ORDER_UNCERTAIN`) pauses the order as before and is not counted; another order being sent (`KIS_ORDER_BUSY`) just
    waits, not counted. A short's uptick floor raise does not wait on a refused move: it has its own 60 seconds after its
    own refusal (`floorRetryAt`).
  - no cap on how often one order is revised (the user, 2026-12-01: "No cap"). A 60-revision cap was built with this
    item and removed before release; the one-a-minute move for a small gap and the 60-second wait after a refusal bound
    the pace instead.
- Failures (`trackFailed`, `:1227-1234`): a logged note at most every 5 minutes; KIS refusing a change triggers a
  reconcile.

### 3.10 Order pricing — `order-pricing.cjs`

Review and conditional orders are never sent at the AI's price. They are priced from a fresh order book: read by the
app within the last 10 s and two-sided (`usableBook`, `:9-10`). The limit is the best ask for a buy and the best bid
for a sale, held at the AI's bound when the market is beyond it (`target`, `:17-19`). Without a usable book the app
retries every 3 s for a minute, then places nothing and asks for a review (`automation.cjs:1198-1204`
`placementPrice`). Korean prices sit on the exchange tick (`agent-desk.cjs:221` `krTick`); U.S. prices on cents.

### 3.11 Several open orders and batches

**The switch.** `severalOpenOrders` (Engine settings, default off; `automation.cjs:15`; `main.cjs:273`). Off: one open
order per market, and the KIS check refuses when anything is open. On:

- only the same stock blocks (`openBlock`, the open-order guard);
- every limit counts the other open orders: the app's own at their unfilled shares and highest possible price, and
  the user's own orders at KIS at their full quantity (`pendingOrders`, `:270-277`; `othersOpen`, `:259-264`);
- the user's own open buys must also fit the funding check beside the new order (`alsoOpen`, `:204-206`);
- an unclear reply no longer stops the market (`:236`).

**Orders per review.** `ordersPerReview` (default 1) applies only when the switch is on in every engine in scope; it
is capped by the model's ceiling and by 20 stocks per market (`automation.cjs:1057-1065`).

**`placeBatch`** (`automation.cjs:1078-1105`): closing orders first (sales, repayments, covers), then openings, each
through `placeOrder`. Before each order it checks for a stop: settings or account changed (`STALE_DECISION`), the
switch turned off (`SEVERAL_OPEN_OFF`), auto trading stopped (`AUTO_TRADING_STOPPED`), or more than 5 minutes since the
decision (`BATCH_LIMIT`; `BATCH_LIMIT_MS`, `:13`).

**ORDER vs STOP** (`order-outcomes.cjs`): every code the order path can throw is in one of two sets.

- **ORDER** (`:12-16`): a refusal of this order only. In a batch the rest go on. For a single order the review
  **completes** and records "Not sent: … reason" or "Rejected by KIS: …" (`automation.cjs:844-847`, `refusedNote`
  `:10-12`). Exceptions: `ORDER_UNCERTAIN` and `BROKER_ORDER_MISMATCH` still fail the review (`UNKNOWN_AT_KIS`, `:9`).
- **STOP** (`:17-21`): the account, settings, engine or broker is in question. The rest of the batch is not sent and
  the review fails; its failure line names the code in words (`automation.cjs:867`).
- A code in neither set stops the batch and fails the review as unknown (`classOf`, `:23`).
- **A batch uses the same words as a single order** (since 1.5.69): an order refused for itself reads "Not sent: …:
  <reason>" or "Rejected by KIS: … (KIS code)" (`refusedNote`); one whose state at KIS is unknown reads "Not
  confirmed: …: <reason>"; a STOP reads "Not sent: …: <reason>; the orders after it in this review were not sent",
  and each later order "…: an earlier order in this review failed (<reason>)". The Console titles are "Order not
  sent", "Order rejected by KIS", "Order not confirmed" and "Order not sent · batch stopped". Only the follow-up
  review's request keeps the codes. `tests/order-outcomes.test.cjs` pins the words for every ORDER and STOP code.

After a failed batch or an unpriced order, one follow-up review is requested, at most one per symbol every 15 minutes
(`automation.cjs:1101`, `:1260`).

### 3.12 Limits (the "policy") — table `live_policy`

Per account and market, set with `configure` (`live-engine.cjs:29-47`; validated by `optional-caps.cjs` and
`loss-policy.cjs`):

| Setting | Field | Unit | Default | Refusal |
|---|---|---|---|---|
| Allowed stocks | `symbols` (≤ 20; empty = any stock) | — | any | `INSTRUMENT_NOT_ALLOWED` |
| Largest order | `maxOrderKRW` | the market's currency, despite the name (inferred: compared with `notional`, `:113`) | none | `ORDER_SIZE_LIMIT` |
| Daily turnover | `maxDailyTurnoverKRW` | same | none | `DAILY_TURNOVER_LIMIT` |
| Per-company share | `maxCompanyPct` | % of the base | none | `CONCENTRATION_LIMIT` |
| Daily loss limit | `lossLimit {mode: off / amount / percent, value}` | | off | see 5.3 |

Each cap is optional: blank means no limit (`optional-caps.cjs:1`). `configure` also needs a funded account
(`NO_FUNDED_BALANCE`; a U.S. account with no dollars counts as funded when won can fund it, `:59-60`).

The row also carries the day's loss basis (`day`, `baseline`, `baselineHigh`, `valuation`, `baselineAt`,
`dayPeakEquity`, `baselinePending`, `baselineLate`, `baselineSnapshot`), which editing limits never changes
(`LIMIT_FIELDS`, `:9`; `:37-46`).

**The base for percentages** (`exposureBase`, `:408-413`): the smaller of KIS's total and the app's own valuation low
bound; for the U.S., plus the won that can fund U.S. buys (`integratedFunding`, `:59`). A buy whose valuation cannot be
read is refused (`RISK_DATA_UNAVAILABLE`); a sale falls back to KIS's total.

### 3.13 What the AI is given — `context()` (`live-engine.cjs:79-92`)

Per market: `environment:'kis'`, `executionEnabled`, `automaticExecutionEnabled`, `market`, `currency`,
`marketSession` (open, status, the session and when it ends, `session.endsAt`; for the regular session also
`session.ordersTrackedUntil`, when the app stops tracking and revising orders today, the tracker's `appEndAt`), `equity`, `cash` (settled cash where known),
`depositCash`, `pendingSaleProceeds`, `positions` (quantity and total cost), `universe` and `quotes` (≤ 20), `orders`
(open ones with status and last confirmation), `orderReconciliation` (when open-order statuses are unconfirmed),
`risk` (the policy, with the baseline adjusted for deposits and withdrawals), and `productRisk` (leveraged-product
switches and exposure; for Korea the credit paths' real state, `:95-102`).

U.S. only: `buyingPower` (`usd`, `integratedMargin`, `fromKRWUSD`, `brokerUSD`, `basis`), `unsettledKRW`,
`unsettledUncertainKRW`, and `buyingPower.wonRule {rule, roomUSD, asOf}` (`wonRule`, text `WON_RULE`): the shared won
rule a U.S. buy must fit, in words, and the room it leaves, the ledger's U.S. capacity worked from readings already held
(`FundingLedger.capacityFrom`, no KIS request; `roomUSD` null without a Korean reading or a rate). Whether orders go out
automatically is `automaticExecutionEnabled`, for buys and sales alike.

The balance the AI sees is the *accepted* one: while KIS is moving a settlement, the last consistent reading stands in
(`:84-90`; `settlement-check.cjs`).

Not in the context (audit items 9, 12, 14; the first two confirmed by reading `context()`): the 120-second expiry, the
2% price band, the 2% cash cushion, the order window's end time, `lossAction`, and the daily automatic-order count.

### 3.14 The paper engine — `electron/paper-engine.cjs`

A practice account with ₩10,000,000 of simulated cash (`:16`). It shares nothing with KIS.

- Fixed rules (`POLICY`, `:3`): fee 10 bps, slippage 10 bps, price tolerance 50 bps, quotes at most 5 s old, a
  proposal lives 30 s, an order 60 s, fills come 2 shares per new quote. Its `maxOrderKRW`, `maxDailyTurnoverKRW`,
  `maxConcentrationBps` and `maxDailyLossKRW` constants are overridden by the user's optional caps and loss policy in
  `getState` (`:126`); the checks use `caps()` (`:52-58`).
- Refusal codes (returned as the proposal's `reason`, not thrown): `PAPER_PAUSED`, `INSTRUMENT_NOT_ALLOWED`,
  `INVALID_QUANTITY_OR_SIDE`, `STALE_QUOTE`, `STALE_PORTFOLIO_QUOTES`, `PRICE_MOVED`, `ORDER_SIZE_LIMIT`,
  `DAILY_TURNOVER_LIMIT`, `INSUFFICIENT_CASH`, `CONCENTRATION_LIMIT`, `INSUFFICIENT_SHARES` (`check`, `:41-61`); at
  submit `PROPOSAL_NOT_READY`, `PROPOSAL_EXPIRED`, `PORTFOLIO_CHANGED` (`:80`).
- It starts paused after every app start and cancels pending orders ("Restart recovery", `:17`).
- Tables: `paper_account`, `paper_loss_policy`, `paper_caps`, `paper_proposals`, `paper_orders`, `paper_fills`.

---

## 4. Funding and settlement

### 4.1 The funding ledger — `electron/funding-ledger.cjs`

Plain words: Korean won can pay for U.S. buys (KIS "integrated margin"), so the two markets draw on one pool. The
ledger makes sure the app never promises the same won twice. Every buy writes a **commitment** before it is sent, and a
new buy is admitted only if all commitments plus the new one fit the cash.

**Commitment states** (`commitment`, `:51-72`):

| State | When | Amount |
|---|---|---|
| `reserved` | admitted, not yet sent | quantity × per-share cost |
| `open` | Accepted / Partially filled | filled amount + unfilled shares × per-share cost |
| `uncertain` | Submitting, Uncertain, Cancellation uncertain | the whole order |
| `filled-unpaid` | Filled, or Canceled/Rejected with some filled | filled amount **plus the unfilled remainder** |
| `cancel-reported` | Canceled/Rejected with nothing filled (but see `released`) | the whole order |
| `released` | Rejected with nothing filled; or stopped before sending | 0 |

- Per-share cost = the highest price the order may carry × a fee factor from the cost estimate (1% when there is no
  estimate) (`feeFactor`, `perShare`, `:46-47`).
- Sales, and margin buys (funded by the loan), are not in the ledger (`:52`).
- "Committed shares never fall except by a conclusive rejection" (`:66-67`). More shares filled than committed marks
  the account **over-committed**: one alert, and every later buy in both markets is refused with
  `FUNDING_OVERCOMMITTED` (`:68`, `:77`, `:157`). Nothing in the code clears the mark (audit item 11; confirmed: no
  writer sets `overCommitted` back to false).

**Regimes** (`REGIMES`, `:21`; `check`, `:176-186`):

| Regime | Rule | In use? |
|---|---|---|
| `unknown` | won commitments + (U.S. commitments + KIS's reported unsettled U.S. buys + a new U.S. buy) × rate × 1.02 ≤ Korean cash. **Dollar cash is not counted** | **Yes — the only one the app runs** |
| `integrated-usd-first` | only the dollar shortfall is charged to won | no |
| `separate` | each market against its own cash | no |

`main.cjs:277-288` constructs the ledger without a `regime`, so `regime()` is always `'unknown'`
(`funding-ledger.cjs:29`, `:39`). No setting changes it.

**The capacity rule in the user's terms**: a buy in either market must fit in **Korean won cash** (the smaller of
deposit and settled cash, `:143`). A U.S. buy is converted at the rate plus 2% (`BUFFER`, `:19`). This is true even
when the account holds dollars (audit item 4; confirmed at `:183`).

**Inputs** (`inputs`, `:134-147`): both balances must be of this account and environment (`ACCOUNT_CHANGED`) and read
within two minutes (`FUNDING_BALANCE_STALE`); when a rate is needed it must be read within two minutes (`FX_STALE`,
`:178`).

**Cash reading retry** (found in live use: a buy was refused for an old cash reading while the next buy of the same review,
five seconds later, passed; the user: "Yes, design it"; artifacts/reviews/2026-12-22-cash-reading-retry). The other
market's balance a buy reads before its broker check (`readOther`), and a balance the check reads itself (a revision's),
is tried once more, after 1 second and bounded at 8 seconds, when it is not usable (the Korean read, both attempts
and the pause, ends 10 seconds after it was asked, review 1): the read threw, gave nothing, came
back marked failed or skipped, or is older than two minutes. Not retried: `ACCOUNT_CHANGED`, `TOKEN_EXPIRED`,
`TOKEN_NOT_HELD`, `KIS_NOT_CONNECTED`, `BROKER_UNAVAILABLE`, and a wait that timed out. The Korean balance read before
the broker check waits its turn at KIS (funding-read.cjs) instead of being skipped while KIS is busy with other reads (the
periodic and manual refreshes still skip): a read asked for this that has not begun, or began after the new ask, is shared;
one that began before is not used. The wait is bounded at 8 seconds; then the stored reading comes back and the two-minute
rule decides. It is queued in line before the order's own hold, never inside it. A failed U.S. read gives the stored
reading marked failed. The rule is unchanged: whatever comes back is measured just before the check, and a reading over
two minutes old is still refused; no stale or guessed cash is used. A refusal keeps `FUNDING_BALANCE_STALE` and its words
name the cause, each attempt as it went: "the Korean cash reading failed twice (KIS: CODE)" (twice only for the same
failure), "the U.S. cash reading failed (KIS: CODE); the stored reading was N seconds old", "the Korean cash reading was N
seconds old, then failed (KIS: CODE)", "the Korean cash reading waited N seconds for KIS and timed out; …", "… got no
answer from KIS within N seconds", "the Korean cash reading was skipped twice (KIS busy); …", "the U.S. cash reading was N
seconds old". A reading that came back marked (a failure, a skip or a wait) keeps its cause and attempts even when it was
inside two minutes at the read, so a refusal at the check, moments later, still names it; only the attempt whose reading is
used counts, so a clean retry after a marked first attempt carries no cause. Waits and bounds are said in whole seconds,
rounded up (never "0 seconds"), and "1 second" is singular. The attempts (time, outcome, age)
go on the order record (`timings.otherAttempts`, only when there was a second attempt or a cause) and on the refusal (the
review's `notSentTimings`, a batch row's `outcome.timings`). A read that throws is already in KIS's failure records
(operation `refresh` or `us-balance`). A good first reading is used as before: one read, no pause.

**Korean cash from KIS's own parts** (item A2, the user, 2026-12-01: "Yes inside 1.6.2."; `FundingLedger.krCash`, settlement-check.cjs `expectedCash`). For every Korean reading the check and the room use, Korean cash is the smallest of the deposit, settled cash and the D+2 cash the reading's own parts add up to (deposit − previous-day and today's buys + sales − fees; a missing fee field counts as 0), so a reading whose settled cash is higher than its parts (D+1 netted and D+2 not, the state with a trade today) never funds the difference; it only ever lowers the figure. A live reading whose raw fields lack a CORE field refuses buys (`FUNDING_BALANCE_STALE`, "KIS's balance is missing a figure the cash check needs") and gives no room, and a raise of an open buy's limit is refused the same way (the order stays as it is; the tracker tries again no sooner than 60 s later; a lower price or a change needing no more cash is not checked). A mock reading without the parts keeps the smaller of deposit and settled cash (KIS's mock balance may not give them; never checked against a live mock call), and so does a reading with no raw fields at all (a stand-in; KIS's client always gives them). The reviews' room and the Korean context's `buyingPower.fundingCashKRW` show the figure with its `cashBasis` whenever it is lowered or taken from a mock reading without the parts. Sales, stops, covers and margin buys never reach this check. It lowers only when the parts fall more than ₩1 below (krCheck's own tolerance for fee rounding); a live reading missing a figure gives the reviews the line "KIS's live balance is missing a figure the cash check needs: buys wait for a complete reading". Limits: the live rule rests on kis-client always attaching raw and environment to a reading (a reading without raw, or without an environment, keeps the smaller of deposit and settled cash); and `capacityFrom` (the reviews' room) can show room for a reading with no environment that the check itself would refuse. The refusal's plain words name its cause (activity-today.cjs `reasonText` with the refusal's detail: a missing figure, KIS's overnight balance, or a reading too old); without the detail, "the cash check could not use KIS's balance". KIS's buy totals may include the loan-funded part of a margin buy, which KIS does not take from cash, so on a day with one the parts could understate cash and refuse or shrink buys (never raise them; no stored reading has had a loan, 724 readings to 2026-12-01). Limit: while the relation is off, the parts already subtract the day's buys and a commitment still holds them, so a purchase counts twice until a consistent reading (item B gives no evidence from such a reading); accepted, since the reading is not trusted.

**KIS's overnight state** (item A, the user, 2026-12-01: "Allow on the smallest figure." and "Buys are held to the
smallest cash figure."; settlement-check.cjs `holdCash`, `fundingReading`; `FundingLedger.krCash`). Just after midnight
a Korean reading can show a previous-day trade while KIS's D+1 and D+2 cash still equal the deposit (not netted). Before
item A the app held the evening's reading for the account value, and the funding check, reading it, refused every buy,
Korean and U.S., as `FUNDING_BALANCE_STALE` until KIS netted it; after 3 hours (or with no earlier reading) the reading
was used provisionally and counted the deposit, the un-netted settlement, as cash. Now, in that state, held or
provisional, the check reads the fresh reading (its own time) and Korean cash is the smallest of: its deposit
(`dnca_tot_amt`); the D+2 cash expected from its own parts, `dnca_tot_amt − bfdy_buy_amt − thdt_buy_amt + bfdy_sll_amt +
thdt_sll_amt − bfdy_tlex_amt − thdt_tlex_amt` (a missing fee field counts as 0); and, when there is one, the last
consistent reading of the account's own Korean cash (min of its cash and settled cash). The un-netted D+2 and D+1 figures
are never used. A figure missing or not a number, or an earlier reading of another account: no figure, and the check
refuses as before (`FUNDING_BALANCE_STALE`, "KIS's overnight balance could not be checked"), with no room given. Everything
else is unchanged: account and environment, the U.S. reading's and the rate's freshness, commitments, the hold-back for
losing shorts. A Korean reading that reaches the check on its own (an engine's prepared balance for a Korean buy) gets the same figure through the ledger's `krHold` (paired with the last consistent reading of the account), so Korean buys take the same rule. The U.S. buying power (`buyingPower.usd`, `fromKRWUSD`) also reads Korean cash this way. The reviews read the same figure: the U.S. `wonRule.roomUSD` is worked from it and carries `cashBasis`
("KIS is netting last night's settlement: the smallest of the deposit, the cash expected once KIS has netted it, and the
last reading before"); the Korean context gets `buyingPower: {fundingCashKRW, cashBasis}` while it applies. The account
value, the record and the graph keep the hold's rules (settlement-check.cjs D4).

**The account value in that state** (found in live use; `estimateKr`, applied where the reading is accepted, `BalanceHold.accept`). With no earlier reading to hold (the app restarted or reconnected), or after 3 hours, the reading in use is provisional (`settlementProvisional`) and its Korean cash is worked out from its own parts (the expected D+2 cash above): `settledCash` and `reportedTotal` (holdings plus that cash) carry it, and every reader (the value, the reviews, the scout, the loss check, the order proposal's base) reads the same figure. With a sale listed it is one figure. With a purchase listed whether KIS has already taken it from the deposit is not known, so it is a range (`settlementEstimated`): the low end as if it had not, which every reader of a single figure gets, the high end as if it had. It is not worked out (the reading is used as KIS gave it, marked) when a trade or fee figure is missing, not a number or negative, or the account has a margin loan or a short, which is valued from KIS's net assets. The valuation built on any provisional Korean reading is not exact and says why. KIS's raw fields, the deposit and KIS's own two figures (`settlementEstimated.reported`, which the Connections page shows as KIS's) are kept, and the stored broker readings are unchanged. The funding check, the won room, the U.S. buying power, the daily record, the graph and the flow detector keep their own rules. Not covered: the fresh reading an order's send checks use, and the U.S. settlement debit first seen after a restart.

**An order's limits in that state** (found in live use; `limitReading`, settlement-check.cjs and live-engine.cjs; Korea only). KIS's total as read is off by the whole unsettled trade: too high after a purchase, too low after a sale. While the reading is in the overnight state (as read at the send, or the provisional reading in use at the proposal), the base of every percentage limit comes from the account's own parts instead: company share, leveraged products, the extended-session size, the margin-loan and short caps, a raise of an open buy, and the `capUsedPct` / `capLeftPct` the review reads.
- An order that opens or adds exposure: the smaller of the low end (a purchase listed: as if KIS had not yet taken it from the deposit) and KIS's own total. The worked-out figure assumes the deposit already holds every earlier settlement, which is not proven, so it can lower a limit and never raises one: after a sale the limits stay on KIS's lower total until it has finished. If the figure cannot be worked out (a missing field, a margin loan, a short): KIS's own total less what its projected cash holds above its own parts, so an unsettled purchase never raises a limit. A base of 0 or less refuses a buy as `RISK_DATA_UNAVAILABLE`, said as "KIS is still updating last night's trades, and the account value the limits use is zero or less for now, so a buy cannot be checked against them" (`LIMIT_BASE_REASON`).
- An order that closes exposure: the high end, never below KIS's total as read, so this never refuses a sale or a stop that would have passed before; after a sale it can let a sale through the extended-session size limit that KIS's lower total would have refused.
- The send reads KIS's fresh reading, not an earlier one held for the account value, so a withdrawal since then counts. The proposal reads the last consistent reading while there is one.
- An armed buy's size cap (`conditionalMaxOrderPct`, `capEquity`) is a share of the review's equity, or of the figure the other limits use when that is smaller and the review's equity is itself provisional (the rejection then says "the account value the limits use while KIS is updating last night's trades"). While an earlier reading is held it is a share of the review's equity, the held figure; the send can then refuse a buy the cap let through.
- What the review reads as its equity is not changed. While an earlier reading is held that is the held figure, and the send measures on the fresh low end: it can refuse a buy the review sized, never the reverse.
- Not changed: the lots and quantities (KIS's reading), the cash check (above), the U.S. market.

**Limits of the funding check in that state.** With no earlier reading the figure is min(deposit, expected cash); whether KIS has already debited a settling buy from that night's deposit is not known (not seen in a live reading), so the expected cash, which subtracts the listed buys from the deposit, is the bound that matters then. A reading that is not netted but not in the narrow overnight state (only the relation off, a trade today, or a CORE field missing) is not covered: it funds buys from the reported figures as before (the user is asked separately). The Korean review context's cash stays the engine's figure (the account value; also used for sizing and planGap) beside buyingPower.fundingCashKRW while the state lasts.

**Releases** — what frees a commitment:

1. `Rejected` with nothing filled (`:60`).
2. Stopped between admission and sending (`release`, `:163`).
3. Start-up: a reservation whose order is still `Ready` ("reserved but never sent", `init`, `:81-89`).
4. **Settled filled part.** U.S.: when the settlement tracker closes a fill by KIS evidence or by age
   (`releaseSettled`, `:101-105`; called from `main.cjs:477`). A buy matched to a report KIS made before its fill was listed (early report, 4-data-platform.md) keeps its commitment until KIS's reported buys fall by that report or to zero, which can be a reading before the payment shows (as for an ordinary buy), or the age rule (`RELEASE_AT_ATTACH` false in `valuation.cjs`; true would release it at the match). Korea: by age, 3 Korean business days after the trade
   day, at each balance reading (`releaseAgedKR`, `:110-119`; called from `main.cjs:504`; `business-days.cjs:35-40`).
   Each release is an append-only row in `funding_releases`.
4b. **Korean filled part, by KIS's evidence** (item B, the user, 2026-12-01: "Fix the double count"; `releaseEvidenceKR`;
   called from main.cjs `evidenceKR` at each Korean balance reading, beside the release by age, and right after each
   recorded history read of today, `live.onHistoryRead`, with the Korean reading in use, at most 5 minutes old). Korean cash (kCash) reads KIS's D+2
   cash, which nets a day's filled buys once KIS lists them, so keeping the commitment as well subtracted the purchase
   twice for three business days (U.S. room 0 after a purchase near the cash left). One reading R releases the filled
   part of every app Korean buy of a trade day together, or none, when: R is consistent (no `settlementCheck`: neither
   the overnight state nor the relation off, checked by the ledger itself as well; not held or provisional; every CORE
   field present); R was taken on a Korean business day (on another day KIS's "today" is still the last business day, so
   no evidence release then; age covers it); R's buy total for that day (`thdt_buy_amt`, or `bfdy_buy_amt` for the Korean
   business day before) is at least the gross amount of every Korean buy fill of that day in KIS's order history, the
   app's and outside ones (a purchase made in KIS's app never stands in for an app fill KIS has not counted), every such
   amount above 0, each app order found there with its filled quantity (through its revisions), and also at least the
   app's own fills of that day from its order records (filled × fill price; an unknown fill price gives no evidence
   release); that history was read at or after R's time (an earlier day: after its 20:00 KST close; a Monday release for a Friday buy needs Friday's history read after 20:00), so a purchase made
   after the read cannot stand in for an app fill, and the release waits for the next history read otherwise; R was
   taken at least 60 s after each fill was last seen (`lastFillSeenAt`, which the engine refreshes whenever an order's
   fills grow; else `filledObservedAt`), and the ledger's filled quantity equals the order record's; R is of the
   account. Limits (independent review): the proof assumes KIS's daily order history lists every buy its balance counts
   (a purchase the balance counts but the history leaves out would act as an unseen outside purchase; it would need
   KIS's balance to lag its own history by a minute or more); and R's day is R's Seoul date, so a reading taken before
   KIS rolls today's buys into the previous day's would cite the wrong field (the release is still right: the relation
   proves D+2 cash is netted). Otherwise release by age only.
   Only the filled part, never more than filled and never the unfilled remainder (U8); a later fill releases the
   difference; age and evidence never double-release. The row's reason is "settled by evidence" and its `citationId`
   names R (time, the buy total used, D+2 cash, deposit) and the history (time, fills, gross). A later inconsistent
   reading takes nothing back: the release records that KIS had netted the purchase, and a bad reading has its own
   guards.

**Known limit (audit item 2; confirmed).** The **unfilled remainder** of a cancelled or expired buy is never released:
`filledCents` excludes it (`:91`) and every release path covers the filled part only. An unfilled day order is saved
`Canceled` on the next day's reconcile (`live-engine.cjs:449`), so its whole amount stays committed until someone
edits the database. Later buys in both markets would be refused "not enough buying power" without saying why. The
fix is designed (implementer note, item 2) and waits for the user's answer.

### 4.2 U.S. buying power — `buying-power.cjs`

KIS reports two figures: foreign currency only, and integrated. Integrated margin is "on" when the integrated figure
is larger by more than $0.01 (`integratedOn`, `:10`). The app's figure (`usBuyingPower`, `:12-19`):

- real cash = dollars + (when integrated) settled Korean cash ÷ rate;
- `usd` = the smaller of KIS's figure and real cash (so a mock account's virtual funds are never used);
- `fromKRWUSD` = the part of it that comes from won.

Wired at `main.cjs:274`. Used at `live-engine.cjs:199` (the cash check), in the percentage base, and in the context.
The decision document calls this check "R17" and the ledger rule "R3".

### 4.3 The exchange-rate source

- First choice: the rate on the U.S. balance — KIS's first published rate on the dollar cash row, else the base rate
  on the holding rows, stamped with the read time (`kis-overseas.cjs:29-35` `usdRate`).
- `automation.fx()` = that rate from the stored U.S. snapshot, else the user's own indicative rate from cost settings,
  which has no timestamp (`main.cjs:297`).
- The ledger accepts a rate only when it is under two minutes old (`funding-ledger.cjs:144-145`), so the user's
  indicative rate never passes a funding check (inferred: its timestamp is null).
- Daily reference rates for tax records come from ECOS and are stored in `fx_rates` (`main.cjs:660`;
  `trading-costs.cjs:89`) — a different use; owned by the costs part.

### 4.4 Settlement modules (what each is for)

These decide what the account is worth while trades settle. Only two of them touch the order path: the loss check
reads their values, and the tracker's "settled" event releases ledger commitments.

| Module | Purpose | Tables |
|---|---|---|
| `integrated-settlement.cjs` | How much of KIS's "U.S. buys awaiting settlement" (reported in won) is known to be won-funded (`FundingTracker`, `fundingStep`). The amount is KIS's unsettled U.S. buys in full (`ustl_buy_amt_smtl`), never less the unsettled sales: the sales are counted once, as the U.S. receivable (`pendingSaleProceeds`). Until 1.5.71 the buys were netted against the sales, so a buy beside a larger unsettled sale was deducted nowhere; whether a U.S. buy may be awaiting settlement while the U.S. balance cannot be read | `settlement_funding` |
| `settlement-check.cjs` | Detects a Korean balance read while KIS is moving last night's settlement; holds the last consistent reading for up to 3 hours. "Order checks never read the held value" (`:16-17`) | none found in the lines read |
| `valuation.cjs` (`InFlight`) | U.S. fills KIS's balance does not reflect yet; each leaves on KIS evidence or after 3 U.S. business days | `inflight_settlement` |
| `settlement-evidence.cjs` | The append-only evidence ledger behind `InFlight` | `settlement_events`, `settlement_evidence`, `settlement_allocations`, `settlement_k_groups` |
| `settlement-baseline.cjs` | A snapshot of the tracker with each U.S. day's loss baseline, so a cash-free settlement change moves baseline and value together | `settlement_baselines` |
| `funding-transfers.cjs` | Books the won part of each U.S. buy once, as a transfer between the markets, when KIS's figures show it. Its reported amount is KIS's unsettled U.S. buys in full since 1.5.71; its stored state carries the rule mark `rule: 'gross'`. At the first reading without that mark, a rise in the reported amount is first matched to groups the old rule ended by a report fall (awaiting-krw, nothing paid): each goes back to its reported state, with no booking, flow or System line. **Exchange evidence** (found in live use; awaiting-kr-design.md): a settled K1 group (all KRW) is also marked `exchanged` (`exchange: {F, at, evidence:'us-exchange'}`) from KIS's stored U.S. readings (`broker_balances`; the mid-settlement readings never reach the recorder): two consecutive stored U.S. readings at most 30 minutes apart where the USD deposit rises by exactly the group's dollars (±$0.01, or one set's exact sum) back from below zero and the won deposit (`tot_dncl_amt`) falls by F within [R, R × 1.015] (KIS's FX spread over the first published rate, seen at 0.77%; never below R), after the group's report and before it ages three Korean business days by date (a report read in the U.S. evening session before Korean midnight is dated a day early, and KIS may exchange on the second Korean morning after it: Mon 23:36 to Wed, Fri 23:36 to Tue), with no Korean reading inside the pair (a stored changed one, or the recorder's last Korean read time) and only one fitting set; every fitting pair is taken, each group once. Otherwise nothing is marked and one System line says why (ambiguous, outside the band, a Korean reading in between). An `exchanged` group is still deducted (as `awaiting-kr`) until the first Korean reading after its exchange, which books it (`booked`, `via:'krw'`, `exchangedKRW` F, KIS's F split by reported won with the parts totalling F) with a `kr-adjust` leg that brings the group's Korean legs to exactly −F (the transfer totals what KIS exchanged; KIS's spread is not a loss), R − F added to `explainedKR`, and the falls of the groups booked there taken off what S3a-2 and P1 may still match. So the Korean value moves once, at that reading, by the Korean cash change, and the flow detector sees only what is not the payment. Before this, a deposit or other rise landing in the same Korean interval as the payment hid the fall: the group stayed `awaiting-kr`, the Korean value deducted it a second time, and it expired into nothing booked. **kr-adjust** (kr-adjust-note.md): when a K1 group is booked paid, by its exchange or by the Korean fall (S3a-2, plain groups included; the fall kept on the row as `paidKRW`, split across a set by reported won), the adjust is −F − (the sum of the group's Korean legs already booked, from its own flows), nothing within ₩1, and its sentence names the won booked before; a group with no Korean leg (stored by an older version) gets none. The report's leg keeps that day's figure when KIS later re-rates the reported total (the rescale step moves `reportedKRW` only): in between, the Korean value moves with KIS's re-rated amount (a currency effect on the won owed, shown as Korean return), and the adjust at the payment settles the transfer once, at the fact. What the flow detector leaves out is unchanged (R − F on the exchange path; a split group paid alone keeps `krBookedKRW` − fall). 1.6.4 computed the exchange path's leg from the re-rated `reportedKRW`, with the wrong sign; a **one-time repair at start** (`repairAdjusts`, in the recorder's transaction, idempotent) replaces such a leg, under the same id and day, by the right one for every group whose won KIS took is on its row (`exchangedKRW` from an exchange, or `paidKRW`), with one System line "U.S. buy funding corrected"; groups paid before the fall was kept on the row are left as they are. Flows only: the value series, the detector and the funding check do not read these legs. **Expiry** of `awaiting-kr` (one Korean business day) now also adds the KRW to `explainedKR` (`releasedExplained`), so the end of the deduction is never detected as a deposit; its System line says the app saw no Korean fall and no exchange. **Catch-up at start**: the same scan over the stored readings for groups still `awaiting-kr` or `unmatched` with nothing booked (a group it books leaves those states; one it cannot book stays a candidate for a later start); when a Korean reading after the exchange is already stored or known the group is booked at once (an `awaiting-kr` one's deduction ends then, its R added to `explainedKR`; an `unmatched` one's already ended, `explainedKR` untouched); a finished day's value is never rewritten (that is a valuation correction with the user's preview). Limits: the catch-up books the `kr-adjust` leg on the exchange's own day, which may be a finished day: that day's flows change by KIS's spread while its value row is not rewritten. Not settled without the live account: whether KIS's Korean D+2 cash falls at the same moment as the won deposit in the U.S. reading; if it lagged, the first Korean reading after the exchange would book the group before the fall shows, and the Korean value would read high by the payment until it does (to be checked on the first real case). "the funding check before an order never reads this" (`:16-17`): the ledger, the settlement check and buying power take nothing from it; the Korean daily-loss value does (its deduction ends with the booking) | `funding_transfers` |
| `broker-raw.cjs` | KIS's own figures as reported: balances (stored when a figure changed; 30 days / 3,000 rows) and its orderable answer at each order check | `broker_balances`, `broker_capacity` |

I read only the header comments and table definitions of `valuation.cjs`, `settlement-evidence.cjs`,
`settlement-baseline.cjs` and `funding-transfers.cjs`; their internal rules belong to the valuation part and are not
determined here.

---

## 5. Risk rules

### 5.1 Leveraged and inverse products — `exposure.cjs`

- **Classification** (`classify`, `:38-46`), first match wins: the user's override (`product_overrides`); a list of
  known U.S. tickers (`US_KNOWN`, `:4`); the security master (a non-ETF/ETN row is standard); the name (Korean
  "레버리지"/"인버스", English "2x", "ultra", "inverse", "bear", "short" but not short-term bonds).
- **Unclassified**: no override, not in the list, no master row and no name → a **buy waits for approval**
  (`check`, `:78`). `propose` passes no name (`live-engine.cjs:117`), so any symbol missing from the security master is
  held (audit item 8; confirmed).
- **Policy per account** (`DEFAULT_POLICY`, `:9`; table `exposure_policy`): leveraged products off; automatic off; cap
  20% of equity; holding-period warning after 10 days; `brokerEligible` not confirmed; single-stock products off
  (`singleStock`).
- **Single-stock products** (since 1.5.72): a Korean leveraged or inverse ETF or ETN on one company. Recognized by
  name (`singleStockName`): the word 단일종목, or a name that, with spaces, the product words (레버리지, 인버스, 선물,
  합성, ETF, ETN, (H), the multiple) and an issuer's brand removed, is a listed stock's name in the security master. A
  name the rule cannot place counts as an index or sector product, since sector and index names are no company's
  name. The user's setting (`product_kinds`, Product classification → "Single-stock product") wins either way.
- **Holding period**: products may be held up to the user's `maxHoldingDays`. It stays a warning (the user's
  choice): `productRisk.warnings` names each product held for the limit or longer ("held N of M days"). The app
  sells nothing at the limit.
- **At an order** (`check`, `:73-84`): switch off → `LEVERAGED_NOT_ENABLED`; a single-stock product with its own switch
  off → `SINGLE_STOCK_LEVERAGED` ("single-stock leveraged or inverse products are turned off in Short & leverage");
  held leveraged value + open leveraged buys
  + this order above the cap → `LEVERAGED_EXPOSURE_LIMIT`; automatic off → the order needs approval. Sales always pass.
- **For the AI** (`leveragedAccess`, `:13-14`): allowed only when the switch is on **and** the user confirmed that KIS
  lets the account buy them. `productRisk.leveragedEtps` also carries `singleStockAllowed` and `roomPctOfEquity`
  (the cap less the leveraged share held); a single-stock row in `products` carries `singleStock`, `allowed` and,
  when not allowed, its reason. The scout's `products.leveragedOrInverseEtps` carries `singleStockAllowed`. Conditional buy orders are refused otherwise, when armed and again when fired
  (`automation.cjs:1392-1394`, `:1413`, `:1505`).
- U.S.-listed leveraged funds: the review instructions tell the AI they "cannot meet this standard here"
  (`review-instructions.cjs:8`, `:192`), so the U.S. switch has no effect on AI orders (audit item 6, not re-read).

### 5.2 Margin and short selling (Korea, live accounts) — `exposure.cjs`, `credit-paths.cjs`

- Four credit paths: margin buy, margin repayment sale, short sale, cover (`credit-paths.cjs PATHS`).
  - **Margin buy and margin repayment are `executable:false`**, waiting on unconfirmed KIS fields (U4, U5): no such
    order can be proposed (`CREDIT_PATH_UNVERIFIED`, `live-engine.cjs propose`), sent, or placed
    (`kis-client.cjs placeCreditOrder`), whatever the switches say. A review that decides one gets "Draft only: …".
  - **Short sale and cover are executable** since shorts on (the user's word, 2026-11-25, replacing the earlier gate of
    one real short first; no real short has been sent by the app yet). The short path's own `automatic` is true, so
    whether an app short is sent by itself is the user's "Submit automatically" switch for short selling
    (`exposure.checkCredit`, `requiresApproval:!short.auto`); off, it is proposed for approval. The cover path is
    automatic as a protective close (`autoClose`), without the Stage 3 approval that a margin repayment still needs.
  - **A switch saved on before shorts on** (the user's "Stay on as saved", 2026-11-25): it stays on; the update writes
    no setting, so such a switch is live at once without a new confirmation. Home shows one notice until dismissed,
    once per live account (stage 4: never on a mock account, where credit orders are not offered; recorded at a balance
    reading, never on Home's read) (1-ui.md, AttentionPanel, "Short selling can now be sent"), and one Activity line.
  - The review is told about shorts only while short selling is switched on (`shortPathsOpen` is now true, so the
    switch alone decides; 3-ai.md).
  - **With the switch off** (stages 1b-1c): `pathStatus` answers for the short and cover paths exactly as in 1.5.74
    (`closedReason`, executable false), unless `shortsOn` is given. The engine gives it (`shortsOnFor`) when the switch is
    on, or for a cover of a short the app itself opened (`appLots`, below). So with the switch off: no new short; a short
    opened in KIS's app is not bought back by the app (refused `CREDIT_PATH_UNVERIFIED`, as in 1.5.74); the app's own
    short keeps its cover stop, its loan-end cover, your ticket's cover and a review's cover, for no more of the lot than
    the app's own shares left there less the unfilled shares of its other open covers of that lot (`appCoverLimit`, stages 2a-2c;
    `EXCEEDS_LOT` "With short selling off, the app buys back only the N shares it sold in this lot."). The review's context shows both paths as in 1.5.74 when no app short is
    held; while one is (`holdsAppShort`) only the cover path reads open, so the review may buy back that short but never
    open one. The worker checks the code's paths (`shortsOn:true`), the switch being the engine's.
  - **The app's own short lots** (stage 2c: a tie recorded once on each short's order record, never re-derived from
    dates; the engine and automation both read it, automation at most once a second per balance reading and order write):
    - **the tie** (`short-stops tieShorts`, at each Korean balance reading in `LiveEngine.observeBalance`): an app short
      with shares filled and no tie, once a balance read after its fill is in hand, is tied to a lot of its stock only
      when the tie is unambiguous. Its own dates are KIS's date on its order row (`lotLoanDate`) and the date sent
      (`loanDateSent`, else the plan's first date); lots held by an open tie of a short with other own dates are not
      candidates (shorts of one own date share one lot at KIS), nor is a lot the stock already had at this short's send
      that did not grow by its fill (`shortLotsAtSend`, stage 2d, in both passes), unless an open app short of the same own
      date already holds it (stage 4: shorts of one date share one lot, and a cover may have shrunk it before the reading). First every short with exactly one candidate at an own
      date (`exact`); then the rest: one candidate at a counterpart date, two Korean business days before or after
      (`counterpart`); else the one candidate that newly appeared or grew by at least the filled quantity since the
      stock's lots recorded on the order at its send (`shortLotsAtSend`; `grew`). Oldest short first, so the result is
      the same for any order of orders and lots. The tie is written on the order (`lotTie`: loanDate, at, how);
    - **an ambiguous tie** is not guessed: its candidates are recorded (`lotTieAmbiguous`) and those lots are listed on
      Home as unprotected (cause `ambiguous`): "the app sold a short of this stock and cannot tell which of its lots is
      the app's, so none has the app's cover stop; buy it back in KIS's own app", until a reading settles it;
    - **a closed tie** (stage 2d): only a reading newer than the tie and than the short's last fill counts, with the
      short rows read (complete); an older or stale reading changes nothing. The tied lot absent and the app's covers of
      it filled the shares: closed `covered` at once. Absent otherwise: the first such reading records `absentSince`, and
      the tie is closed `gone` only when the lot is still absent in a reading at least 10 minutes later (`ABSENT_MS`);
      the lot seen again clears it. A tie closed `gone` reopens when its lot is seen again with the same loan date, unless an
      app short of that date sent after the close explains it (stage 4). While
      closed `gone`, Home lists "The app's short of <stock> is no longer in KIS's balance" until dismissed (detail: "The
      app sold N <stock> short (loan <date>) <and did not buy it back | and its covers bought back C>, but KIS's balance has
      not shown that lot for over 10 minutes, so U shares are not accounted for. If you bought <it | them> back in KIS's
      app, nothing more is needed; otherwise check it in KIS's app. The app arms its stop again if the lot comes back.",
      stage 4: the app's covers of that lot since the short was sent counted), with one Activity line "Short no longer in the balance". A closed tie is
      never unmatched;
    - **the app's shares in a lot** (`appLots`): its tied shorts' fills less the app's covers of that lot (a cover's
      lot is its `credit.loanDate`, a balance date) filled since the first tied short was sent, at most the lot's
      quantity; and the unfilled shares of its open covers of the lot, the order being sent or approved not counted;
    - false-match risk: a short of the same stock opened in KIS's app on one of the short's dates, with no other
      candidate, is taken for the app's lot; with the switch off its buy-back and stop are limited to the app's shares;
      with it on the stop covers the whole lot (as before);
    - used by the cover stop (with the switch off for min(lot, the app's shares left less its open covers); a stop armed
      larger is reduced to it, `lotChanges` `capOf`; at 0 it is closed "Not needed now: the app's shares in its short lot
      are already being bought back by an open cover; it is armed again if that cover does not take them."), a cover's
      result and cash (`short-result`, `flow-detector cashEffect`, by the tie, else `lotLoanDate`), the loan-end cover, its alarms, Short positions' "opened in the KIS app" mark and the
      unprotected list.
  - **A short the app cannot tie**: an app short with no tie and no candidate in a balance read after its fill: the
    stock's lots not tied (`leftovers`) are listed on Home as unprotected (cause `unmatched`): "the app sold a short of
    this stock but cannot tie it to this lot's loan date, so it has no cover stop; buy it back in KIS's own app". Never
    silently without a stop. Shorts sent before stage 2c have no tie; none was ever sent (the paths were closed), so
    there is no other path for them.
  - **With conditional orders off** (stage 3): the app's cover stop and loan-end cover are conditional orders, so none
    is armed; every app lot is listed as unprotected (cause `conditional-off`, in place of its own record's): "conditional
    orders are off, so it has no cover stop and no loan-end buy-back; turn them on in Engine settings or buy it back in
    KIS's own app", on Home, in Short positions and in the review's `coverStop`. With them on and not sent automatically, a
    hit stop is proposed for approval (as for a long's stop). Nothing the app may send changes.
  - **What a hit cover does now** (`automation.coverStopsNow`, stage 3b; the review's `coverStops`, the confirmation and
    the Short & leverage line): by the fire's own rule. While Korean auto trading runs: `sent` when conditional orders
    are sent automatically, "Submit automatically" is on and the engine's automatic is on; otherwise `proposed`. While
    stopped: the engine's permit (`start-notice permitState`): `sent`, `proposed`, or `not` when it holds none or the
    orders are not kept working while stopped. Words for `not`: "Conditional orders are on, but they are not watched now,
    so a stop or buy-back that is hit is neither sent nor proposed until you press Start (or keep them working while auto
    trading is stopped)."
  - **Turning short selling on while auto trading runs on Claude is refused** (`automation.shortsSwitchRefusal`,
    `CLAUDE_SHORTS_RUNNING`): "Stop auto trading first: turning short selling on changes what Claude is sent, so Start
    asks one new dry run." A review checks the dry run only at a settings save, so without this the next reviews would
    be sent the short part with no dry run under its fingerprints. Turning it off is never refused: the fingerprints in
    force go back to those without shorts, so the dry run made without shorts counts again. OpenAI, a stopped app and a
    U.S.-only scope (the short text is sent only with a Korean or combined scope): not refused. The refusal saves
    nothing of that save (the screen says "Nothing was saved.").
- The switches still exist and can be on (`exposure.cjs:9`): margin (cap 30% of equity as loans, collateral floor
  140%), short (cap 20% gross, stop 15%, 90 days). Their limits (`MARGIN_NOT_ENABLED`, `MARGIN_LIMIT`,
  `SHORT_NOT_ENABLED`, `SHORT_LIMIT`, `checkCredit`) are unreachable for margin (its paths are closed) and reached
  for shorts since shorts on.
  `main.cjs:322` refuses saving margin or short settings for the U.S. account (`FEATURE_UNAVAILABLE`).
- **Lots** (`credit-paths.cjs:18-39`): a closing order may take only what is free in its lot after closing orders
  already waiting on it (`EXCEEDS_LOT`, `NO_SUCH_LOT`). This also applies to plain cash sales, so two orders never sell
  the same shares.
- `effectOf` (`:12-15`) says whether an order opens or closes exposure; the loss rules and the daily order cap use it.
- Screen text beside the switches: quoted in the implementer note, items 5–6 (`src/ShortLeverage.tsx:39-46`; not
  re-read).
- **The rules a short sale must pass** (`short-rules.cjs`, B3b; pure, called by the engine and the client on the short
  path, which can be sent since shorts on). Every rule fails closed: a figure, time or input it cannot read
  refuses.
  - instruments: KOSPI and KOSDAQ stocks; ETF short sales are refused ("ETF short sales are not yet enabled.") until
    KRX's ETF tick table is confirmed from its own rules; a stock whose kind is unknown is not shorted;
  - borrowable: KIS's per-stock lending list (CTSC2702R, EXCG_DVSN_CD 02 KOSPI, 03 KOSDAQ), read just before the
    order and used for at most a minute, for this stock and this market only; lending open (psbl_yn Y) and the
    tradable quantity (trad_psbl_qty2) at least the order's, a positive whole number;
    the stored whole list (item 7c, below) is never read here;
  - **KIS's whole lending list** (item 7c, stage L1; the user, 2026-12-01: "Reads the whole list once a day and update
    per stock when needed."; lend-list.cjs, main.cjs): with short selling on and KIS connected, on a Korean trading
    day (the KIS calendar's closed days), on the live account only, from 08:40 KST but never starting between 08:55 and 09:10
    (the opening rush), the app reads CTSC2702R with no stock given
    (EXCG_DVSN_CD 00, THCO_STLN_PSBL_YN Y, INQR_DVSN_1 1), one page at a time, each page its own request in the KIS line
    (behind orders and stops; an order's check-to-placement is never split by a page), pages at least 2 seconds apart;
    a page refused for KIS's request limit ends the day's tries (the limit's cooldown holds every request, stops
    included); another account connected mid-read ends it partial;
    following KIS's continuation keys (whichever ctx_area_fk*/ctx_area_nk* the body carries, sent back as
    CTX_AREA_FK200/CTX_AREA_NK100, tr_cont N; their names logged once per read, never their values). It ends partial
    when KIS says more with no keys, when the keys do not change, when a page fails, past 100 pages or 5 minutes; a read
    the app's close cut short is marked partial ("interrupted") at the next start. At most 3 tries a day, 10 minutes
    apart; none once a read is complete; a failed store is recorded partial ("store failed"); rows that do not parse are
    said in the Console; before each page the quiet time, short selling, the live connection and the trading day are
    checked again (a read that reaches them ends partial); a page has its own 5-second timeout and no retry, so a stop
    waits at most about that behind one, and a page never signs in: with no valid token held it fails at once, and an ended sign-in at a page is not renewed
    inside it (the page fails, the read ends partial, and the next ordinary request signs in, as today); a read with no rows is partial ("empty") and never replaces the list; keys that
    repeat any earlier pair end it, and so do two empty pages in a row; a quantity that is not a whole number from 0 to
    10^12 skips its row; a complete read says its count beside the count stored before. At today's size (2 pages) this is up to 15 whole reads a day (3 daily tries and 12 refreshes), two
    requests each. A dry run builds the review's context like a review, so it can start a refresh too (read-only, within the
    same limits). The scout's screen scripts get lendable(S) from the stored list (KIS's tradable shares; 0 when a complete
    read is stored and the stock is not on it (a later partial read only updates figures of that list); unknown when no complete read is stored ("read only in part") or short selling is off, said once in the line; an
    unknown value is kept by filter() and left unsorted by rank()); a review's screens do not. Limit: a page refused for KIS's
    request limit puts KIS's cooldown on every request, stops included, for 60 s or more; the read then ends for the
    day, and at one request every 2 s or slower the list is an unlikely trigger; no lending call at all with short selling off. Rows are parsed by
    `parseBorrowable`; a repeated symbol: the last wins, counted; a row that does not parse is counted and skipped. A
    complete read replaces the stored list in one transaction; a partial one updates only its own rows. bass_dt and
    output2 are stored as returned and shown to no one (their meaning is not known). **Refresh** (stage L2; the user,
    2026-12-01: "Yes, whole list"; the first live read was 2 pages): when a trading review's Korean context lists short
    candidates (`automation.askLendRefresh`; a fired armed order's context never asks, so a stop never queues behind a
    list page) or the order ticket is set to Short sell (`lending:refresh`), the app starts the same
    whole read (kind "refresh") and never waits for it: that context uses the stored figures with their read time, the
    next one gets the fresh ones; one read at a time. Only during the Korean regular session after the quiet time (09:10
    to 15:30 KST; outside it no short can be sent, and the 08:40 daily read covers the scout's pre-open run), with the
    same gates, not within 10 minutes of the last read's start of any kind whatever its outcome, at most 12 refreshes a
    day (apart from the daily read's 3 tries), none after a request-limit refusal that day. The exact per-stock read a
    short makes before it is sent writes that stock's row (`putOne`, from the prepared order's CTSC2702R figures; a
    refused short carries no figures and writes nothing, so its stored row may still say lendable until the next whole
    read; nothing is written while a whole read runs). A daily try is also 10 minutes after the last read of any kind. No other per-stock call. The list is read and stored only:
    nothing in the order, stop, sizing or credit paths reads it, and it never sends, blocks or sizes an order.
  - the cap: all shorts together (open obligations, waiting short orders, this one) at most 20% of the account value,
    the low bound when it is a range; no value, no short; an open short or waiting order whose amount cannot be read
    refuses; no per-stock cap. The waiting short orders are one list (`exposure.shortWaiting`), used by the check and by
    the review's `capUsedPct` (B3e): the app's open short orders, its filled shorts the balance does not show yet, and
    your own open short orders in KIS, recognised by KIS's kind name 유대신규 on the order row (`yoursRow`, its open
    remainder at its listed price, the filled part being in the balance): from the preparation's open-order read at the send, and from the stored order
    history at the proposal and for the review. A row whose kind name cannot be read is not counted as a short;
  - freshness: a time more than 5 s ahead of the clock, or no readable clock, is not fresh;
  - the price: the uptick rule as the smallest valid price above the last trade on the Korean grid (the band's tick at
    each edge; an off-grid last trade too), never a market order; in the opening auction above the previous close by a tick; a new short goes at its placement price
    raised to that floor; an open short is revised only to prices at or above the floor read then, raised when the
    floor passes its price, not moved because the floor rose while its price still meets it, and not repriced on a
    last trade older than 60 s or during the auction;
  - KRX only; the regular session or the opening auction only: no short in the closing auction (15:20-15:30), pre-
    or after-market, on NXT or through SOR, where no price is given;
  - exposure: with exposure.cjs's factor (negative for inverse products), a short flips the sign, so a short of an
    inverse product counts as long exposure;
  - a refusal (KIS gives no reason): "Short of N <stock> at <price> refused by KIS (no reason given). The app checked:
    <what passed>. Not checkable here: the exchange's short-sale ban list for today, and your KIS stock-loan limit."
- **The short and cover order path** (B3c; executable since shorts on; a path closed again is still refused by
  `placeCreditOrder` before any request):
  - preparation: an order on a credit path that is not confirmed is refused after its fields are checked and before
    any request; a short's capacity is KIS's lending list for the stock, read then (`getLendable`, CTSC2702R
    lendable-by-company, the stock's market code), checked by `borrowable`; TTTC8909R is no longer used for a short
    (it answers new margin loans only). A short's command carries its market (KOSPI or KOSDAQ; the engine accepts that
    key for a short only);
  - the request: every credit order sends EXCG_ID_DVSN_CD KRX;
  - the loan date (`short-loan-date.cjs`, shorts on, stage 1b): the engine gives each short or cover a plan, a first
    date and at most one alternate, from the forms in use and the app's Korean calendar (`loanDatePlan`):
    - a new short: 'trade-day' (today) or 'settlement' (T+2 Korean business days); first the form in use,
      `SHORT_LOAN_DATE_RULE` ('trade-day') by default;
    - a cover: 'balance', the lot's loan date as KIS's balance reports it (loan_dt; every cover names a lot read from
      the balance, so the rule constant is not used for a cover), or 'trade-day', two Korean business days before it;
      first 'balance' by default;
    - the calendar unreadable: no alternate that day (the first date counted on weekdays);
    - no cover date other than the lot's own balance date, first or alternate, may be the loan date of another short
      lot of the stock in the balance read at the preparation; when one is, or the short rows cannot be read, the lot's
      own balance date is sent first and nothing else (`guardPlan`, stage 1c; with 'trade-day' in use this replaces the
      first date). The ticket carries that plan and the order records it (`credit.send` as placed);
    - a cover with no plan from the engine is sent with its lot's balance date and no alternate;
    - the plan is checked in the worker (`validPlan`: the kind's forms, real dates, two different ones; a copy);
      otherwise the order is refused `INVALID_ORDER` before any request;
    - KIS's codes for a wrong loan date are not known. A refusal the app can name as not about the date sends no
      alternate (`notAboutDate`): for both, no rt_cd, a gateway code (EGW…), no credit agreement (APBK1617), or KIS
      words about the session; for a short also words about the credit account or agreement (신용약정, 약정이 없…),
      quantities (수량, not 수량단위), amounts, balances, limits, the lending pool, a halt, the price or a short-sale ban.
      For a cover, balance, quantity and repayable words never suppress it: they are how a wrong date is likely worded
      (no lot with that date). A word about a date always allows it. Any other refusal sends the alternate once; never a
      third request. An unclear first reply is the order's outcome
      (Uncertain), with no alternate;
    - the forms in use are learned with care (`LoanDateForms.accepted`, `short_loan_forms`, one row, across restarts):
      the default taken on the alternate is put back at once; the other form taken on the alternate counts once and is
      used first only when it happens again on a different order within 10 days (an older count lapses; the count is read
      strictly, a whole number); a first-attempt acceptance of the form in use clears the count, so one accident is kept
      nowhere;
    - accepted with the alternate: the order keeps `loanDateSent` (date, form, the first refusal's code and words), and
      one Activity line "Short loan date": "<Short sale|Buy-back> N <stock>: KIS refused the loan date <date> (<form>)
      ("<KIS words>") and accepted <date> (<form>)." followed by " The app sends <form> first from now on." or " Kept
      as once only: the app still sends <form> first, and changes only if KIS takes <form> this way again.";
    - refused twice: Rejected with both attempts (`loanDateTried`: date, form, KIS's code and words), the order's code
      and words being the first refusal's; the alternate unclear: Uncertain with the first refusal and the date that may
      be at KIS (`unclear`); the alternate not sent: not sent, saying so. The record crosses the worker and the service
      (`worker-codes errorReply`, `kisErrorFields`). A margin buy sends today and a margin repayment its loan's date,
      with no alternate;
    - KIS's record of a cover: a KIS loan date that is another short lot of the stock is kept in words even when it is
      the date sent (`creditCheck`: "KIS may have bought that one back: check both lots in KIS's app"); a date matching
      neither the lot nor the date sent is kept too; one Activity line "Short order at KIS" the first time. The lots'
      stops follow the balance (`lotChanges`);
  - a refused, lapsed or cancelled cover stop or loan-end cover is never re-armed: the short is listed as unprotected
    with its cause followed by "; buy it back in KIS's own app" (`short-stops.lotDecision`), on Home and in the
    review's facts;
  - the tracker: an open short sale is revised only by `reviseShort` (at or above the uptick floor read then, raised
    when the floor passes its price, not moved because the floor rose while its price meets it, not on a last trade
    older than 60 s, not in the auction or outside the regular session: `krShortSession`, from the app's Korean
    hours and calendar, special days included; a weekend or a closed day is no session); your ticket's short at a fixed price is never
    revised (3.9);
  - the balance lag: a filled cover keeps its quantity reserved until a balance read after the fill shows its lot
    lower by it, and a filled short counts toward the cap (`laggingShorts`) until the stock's short rows read higher by
    it (`balanceShows`, against the quantity read at sending, `lotAtSend`, and every fill sent on the same or a later
    reading); what stays reserved is only what the balance has not shown yet (`unshownQuantity`); time never releases
    it, and an unknown time or lot keeps every fill; after 10 minutes unseen the lot says "waiting for KIS's balance to show the cover";
  - reconcile: KIS's order-row names and loan date for the app's short or cover are checked against its record, and a
    mismatch is kept on the order in words (`creditCheck`), naming only KIS's known kinds ("an unknown kind" otherwise).
- **Before a short is proposed and sent** (B3d-1; still behind the path):
  - the engine (`propose`): the stock must be a KOSPI or KOSDAQ stock in the security master (`instrumentOf`; ETF short
    sales refused, an unknown kind or a stock not in the master refused); its market is the master's (one given must
    match); the session must be the regular session or the opening auction (`shortSession`, the app's Korean hours and
    calendar; refused `SHORT_SESSION_CLOSED` otherwise or when it cannot be read);
  - the cap (`exposure.checkCredit`, through `capCheck`): open shorts by their obligation, every open short order of the
    app whatever the several-open switch (`openShortOrders`), filled shorts the balance does not show yet
    (`laggingShorts`), your open short orders in KIS, this one, at most 20% of the account value's low bound
    (`shortCapBase`, never KIS's total); an amount or value that cannot be read refuses (`SHORT_CAP_UNKNOWN`). The same
    inputs at the proposal, at the send's re-check and in the send's approval check (`shortCapInputs`, stage 2b: the
    send used KIS's reported total and no waiting shorts before), from the preparation's reading at the send (its
    balance, and your open orders from its open-order read), the order itself not counted twice;
  - the price: a review's short goes at its placement price raised to the uptick floor from the polled last trade
    (`shortLimit`); in the opening auction without the previous close it is not priced or sent
    (`SHORT_AUCTION_NO_CLOSE`, it waits for the regular session); at the send, KIS's price read then sets the floor again and a lower limit is refused
    (`SHORT_BELOW_UPTICK`);
  - buys while a short is open: every Korean cash buy is checked against KIS's orderable cash (`nrcvb_buy_amt`, the
    lower figure applies, as before); while the balance shows an open short and that figure cannot be read, the buy
    waits (`SHORT_OPEN_CASH_UNKNOWN`; a conditional buy stays armed, "a short is open and KIS's orderable cash could not
    be read", with one line per episode and Home's "Buys wait: …"; while a buy of that market waited on it within 5
    minutes and a short is open, a cash buy waits before any pricing, proposal or request, and is tried once each 5
    minutes, without an "Order priced" line); with no short open, exactly as before. It holds a review's buy and a
    conditional buy (sent by themselves or approved by you); your own order ticket keeps today's check and codes with
    a short open (above KIS's figure INSUFFICIENT_CAPACITY, unreadable INVALID_RESPONSE), and its record carries the
    fact for its screen ("a short is open; KIS's orderable cash is N").
  - Each refusal has words in Activity (`activity-today.cjs`).
- **The shortfall held back** (the user's answer, 2026-11-24: "Yes hold it back"): for every open short in the Korean
  balance (the app's or one opened by hand), the shortfall is max(0, quantity × price − the proceeds KIS holds), from
  the balance's own rows (`short-rules.shortfall`). A winning short does not offset a losing one. The sum is taken off
  Korean cash in the shared funding check (`FundingLedger.holdBack`, at `admit` and `admitRevision`), for the app's
  own buys: reviews' and conditional buys, in Korea and U.S. buys paid from Korean cash (the integrated regimes; with
  separate funds the U.S. cash is not touched). The room the reviews read (`capacityFrom`) is the same.
  - **Not held back:** sales, covers and margin buys (they never reach the check), and your own order ticket
    (`holdShortfall:false`, `madeBy:'ticket'`).
  - **Unreadable** (a short open with no price or no proceeds figure): the app's buys are refused with
    `SHORT_SHORTFALL_UNKNOWN`, which only stops that order. Unknown holds only what a known shortfall would hold:
    Korean buys and U.S. buys paid from Korean cash; a U.S. buy paid from separate USD is not refused
    (`drawsKorean`). A conditional buy waits, armed, by the orderable-cash wait's rule: the wait is kept per account
    and market (`shortfallWait`), checked before any read, pricing or proposal, with one quiet attempt per 5 minutes
    and one waiting line per episode. The reviews' room is not given.
  - **The price** is the balance row's own, so it is as old as the Korean balance (read within two minutes for a
    send); a short filled but not yet in the balance holds nothing; the buy-back's fee is not counted.
  - **No short open, or only winning ones:** nothing changes.
  - **Home:** "₩N of your cash is held back from the app's buys: your short of <stock> costs more to buy back than
    its sale brought in." When unreadable, the red line says "Buys wait: a short is open and what buying it back
    costs beyond its proceeds could not be read (<stock>)." (`shortfallLine`, from `deskState().shortfall`).
  - The review gets the figure as a fact in B3e.
- **A cover's cash and the loan's end** (B3d-3): a cover is paid from the short's collateral (its proceeds), so like a
  margin buy it reserves no cash in the funding ledger and has no cash check at the send. A short is lent for
  `short.maxDays` (90) calendar days from its loan date, with no extension; until a real short shows KIS's own figure, the last
  day a cover can be made is taken as the last business day strictly before the end (`loanEnd`, the app's calendar), and
  the countdown is in business days to that day. For the app's own lots: from `short.coverBeforeDays` + 5 days before it
  the app writes one "Short loan ends soon" line a day (the day kept on the lot's record, `short_loan_warnings`, so a
  restart does not repeat it); from `coverBeforeDays` (5) before it, or once past it, a cover of what is left (the lot
  less unshown fills) is armed to go at once (purpose exit, the cover-stop pricing, automatic, not held by the daily
  cap), decided from the lot's own exit-cover record as a stop is (`lotDecision`, purpose exit): live, at KIS or
  awaiting approval adds nothing (awaiting approval is named on Home); filled with shares left or expired arms again;
  a lasting rejection or your cancel is not re-armed and Home says "The short of <stock> ends its loan on <day> and is
  not being covered (<cause>)." The cover's own words name it "its loan-end cover". When the cover is armed but orders
  are not watched (stopped without the setting, Stop everything, or KIS not connected), the line says it "is armed and
  is sent once orders are watched", and Home says "<stock> short ends its loan on <day>: its cover is armed but not
  watched until auto trading is started." `coverBeforeDays` is a whole number. The warnings table is made only once
  there are shorts, and a lot's row is removed when the lot is gone. A short you opened gets no automatic cover. A short sale left unfilled at the close lapses at KIS; the app records it ended (Canceled, "expired unfilled")
  from the order history, never tracks a day order of another day, and its cap no longer counts it.
- **The cover stop and unprotected shorts** (B3d-2, `short-stops.cjs`, `Automation.syncShortStops`): each desk step,
  when the app's short has filled and its lot (KIS's loan date) shows in the balance, a cover stop is armed for the lot:
  an armed conditional Buy of kind cover, purpose stop_loss, for the lot's quantity, fired by a rise to the entry x (1 +
  the short policy's stopLossPct, 15%), up to the grid. An app short lot with shares left and no live stop-loss cover
  is always armed, listed as unprotected, or covered, never neither, decided from the lot's own record (`lotDecision`,
  its cover stops by account, stock and loan date, `desk.lotStops`): armed when it never had one, the last expired, its
  sent cover ended with shares left, its proposal ended unapproved, or the app closed it as not needed and the lot is
  back; listed ("<stock> short", with the cause) when the last was rejected, its sent cover ended at KIS with nothing
  filled, or you or the AI cancelled it, and named as held ("its stop was hit and waits for your approval") while its
  proposal awaits your click, armed again once that proposal is past its time; covered while one is armed or firing or
  its cover is open at KIS; a stop is armed only for the lot less the cover fills the balance does not show yet, none
  when nothing is left; only a stop_loss cover is
  the lot's stop (a take-profit cover does not replace it); raised (keeping its level, said in its line) and reduced with the lot (any armed cover is reduced,
  one the AI armed on a short you opened included) and closed ("Not needed: its short lot is covered.") when it is gone; not armed (one Activity line) when the entry cannot be read or
  the desk refuses it; a short you opened outside the app gets none from the app. A short lot whose cover stop was
  rejected or lapsed and not replaced, or whose cover stop was hit and is held by the one-open rule, is listed with the
  unprotected holdings as "<stock> short" (Home, the Agent Desk) and, when held, given to the review as a fact ("The
  cover stop for the short of <stock> was hit and is still armed; …") only while short selling is enabled, with B-4's live
  and episode rules; the Agent Desk's entry for a short makes no claim about a review. The list reads only the newest
  rows (`recentRows`). Under orders
  while stopped a cover stop is watched as any armed order, counted as a closing order at the loss limit, halted by
  Stop everything, and held behind its own short sale while that is open. The short's trail (`short.trailingStop`,
  off by default; `trackShortTrails`): each stop-loss cover the app armed for its own lot (`armedBy` app; not one the
  AI armed on a short you opened) follows the low of fresh prices (the watch's view, at most 60 s old, the regular
  session) from its entry; the low moves only on two consecutive distinct fresh quotes (distinct by the quote's time stamp,
  exactly as the holdings' trail: trailing-stops `stamp`), to the higher of the two, so
  one bad print moves nothing; its level is that low plus the short's own stop distance (`stopLossPct`) and only moves
  down; at most one "Cover stop trailed" line per stop per 10 minutes; a stop re-armed for the same lot keeps the low
  and level only when the lot's newest stop was the app's, trailed, and its cover filled with shares still open (a lot
  gone and back starts fresh from its own entry); a stale price or another session moves nothing (no catch-up of a gap).

### 5.3 The daily loss limit and its responses

**Measuring** (`live-engine.cjs:287-407`):

- The day's **baseline** is taken from the app's valuation at the first reading of the trading day
  (`observeBalance`, `:70-78`; `basisFrom`, `:342-344`), adjusted for deposits and withdrawals (`adjustedBaseline`,
  `flows`, `:309-325`) and, for the U.S., for cash-free settlement corrections (`settlement`, `:354-361`).
- `lossOf` (`:365-407`) evaluates the loss under several scenarios (low bounds, high bounds, uncertain money changes
  counted). Result: `breached` (every scenario), `ambiguous` (some), `unavailable` (something could not be read),
  `late` + `restrictedForDay` (the baseline was taken after the day's first reading failed, with a limit set),
  `waiting` (KIS has not finished settling last night's trades, below), with `unopened` while the engine's day is still
  an earlier one.
- **While KIS settles last night's trades** (Korea only; found in live use; `settlement-check.cjs` `estimateKr`,
  `settling`; `live-engine.cjs` `lossNow`, `lossWaiting`, `basisFrom`). The loss check and the day's baseline take
  consistent readings only. A provisional reading, its cash worked out or not, never decides either: the worked-out figure
  takes the deposit to hold every earlier settlement already, which is not proven for trades on consecutive days. While the
  only figure is such a reading, or a new day has had none but such readings (held ones included), the check waits: no
  breach is claimed, so it never stops auto trading or refuses Start. Start then opens the day without a baseline
  (`baselineWaiting`), and the first consistent reading gives an ordinary baseline: not late, nothing restricted
  afterwards. A loss between midnight and that reading is not measured, and a limit reached while waiting is not noticed
  until then; a wait of 3 hours, or in the market's session, is put on Home's attention list. A day already pending (its
  opening could not be read) stays pending and then late. A baseline an earlier version took from such a reading is left as
  it is; it lasts that one trading day.
- **What is sent while waiting.** With the day opened: sales, stops and covers as usual; automatic openings wait. With the
  day not opened (`unopened`: the app has run past midnight and KIS has not finished), every Korean order is refused at the
  send, yours and stops included (`DAILY_SESSION_SETUP_REQUIRED`, as before this rule), until a consistent reading or a
  Start opens the day; this holds with the limit `off` too. With the limit `off`, a
  Start in this state leaves the review's risk baseline empty until KIS has finished. The three hours before Home names a
  long wait count again after an app restart, unless a Start recorded the wait.
- **An armed order that is hit while the day is not opened** (both markets, whatever the limit; `dayWait`,
  `dayWaitOrders`, `syncDayWaits`, automation.cjs; `dayNotSet`, `dayUnopened`, live-engine.cjs). The send is refused before
  anything reaches KIS, and the order, of any kind (stop, trailing or linked stop, take-profit, exit, cover, entry buy),
  stays armed: "the trading day is not opened yet". It was closed as rejected before. It is checked again in full every 30
  seconds (a fresh read, its condition, the shares held), with no new proposal while the day stays unopened, and at once
  (within 5 seconds) when the day opens; a condition no longer met leaves it armed and unsent, as at any check. Expiry and
  cancel apply as usual. While it waits a stop takes back none of the app's own sales. One Activity line per order and day,
  one when it expires waiting; one notice (desktop and phone) per market and day, however many orders wait, also across a
  restart; the five-minute "hit and waiting" notice is not said on top. An entry buy the loss check refuses first
  (`waiting`, a limit set, Korea) is still rejected. A stop that expires while waiting also gets a notice. A cancel already
  sent to KIS for a stop is still followed: once confirmed, the shares are covered by neither order at KIS until the day
  opens. The AI's review context does not say that an order is waiting.
- With the limit `off`, none of the restrictions below applies, waiting included (`:369`, `:379`, `:404`).

**Responses** — setting `lossAction` (Engine settings → Guardrails; `guardrails.cjs:3`; default `review`;
`src/Guardrails.tsx:11`):

| State | `review` ("Review more often, keep trading") | `block-buys` | `stop` |
|---|---|---|---|
| Breached | Emergency mode: reviews every 60 s (`automation.cjs:274`, `:1984`). Orders are **not** blocked | Same, plus AI opening orders are recorded but not proposed: "Guardrail: new buys are blocked…" (`:1140`); conditional buys rejected (`:1499`) | Auto trading stops for the day (`:1934` → `trip('auto-stopped')` → `auto-launch.stop`); Start refuses to restart (`auto-launch.cjs:13`) |
| Ambiguous | no restriction | openings restricted (`:1143`, `:1500`) | openings restricted |
| Unavailable | **openings restricted whatever the response** (`:1142`, `:1501`; engine `DAILY_LOSS_RESTRICTED`, `live-engine.cjs:218`) | same | same |
| Waiting (KIS is settling) | **openings restricted whatever the response** ("Guardrail: KIS has not finished settling…"; engine `DAILY_LOSS_RESTRICTED`), only until KIS has finished. An armed buy that triggers is rejected; the switch `ARMED_BUY_WAITS_FOR_KIS` (automation.cjs, off) would keep it armed and check again every 5 minutes | same | same |
| Late baseline | **automatic openings restricted for the rest of the day** (`:1141`, `:1502`) | same | same |

Sales, repayments and covers are never held back. The user's own manual submissions are not held by
`DAILY_LOSS_RESTRICTED` (`live-engine.cjs:213-218`: automatic only).

The review instructions say the threshold "is not an order prohibition" while `lossAction` is not in the context
(audit item 9; the instruction line not re-read).

### 5.4 Guardrails — `guardrails.cjs` (tables `guardrail_events`, `review_failures`, `auto_order_slots`)

| Setting | Default | Effect |
|---|---|---|
| `maxAutoOrdersPerDay` (0–100; 0 = no cap) | 0 | Each automatic send takes a durable slot first (`reserveSlot`, `:23-24`). At the cap an opening order is not sent: "Proposal awaits manual approval" (`automation.cjs:1178`, `:1513`). Closing orders are admitted at the cap. A slot is released only when the engine's record shows nothing was sent (`settleAutoSlot`, `automation.cjs:1542-1544`). Counted per Seoul day across both markets and both routes |
| `maxConsecutiveFailures` (0–20; 0 = never) | 0 | After that many failed reviews in a row, auto trading stops (`automation.cjs:887`) |
| `lossAction` | `review` | 5.3 |

A guardrail event is recorded and alerted once per kind per day, except stops (`trip`, `automation.cjs:320-325`).

### 5.5 Extended-session limits

- U.S. pre- and after-market orders are never automatic (`EXTENDED_APPROVAL_REQUIRED`; `market-sessions.cjs:41`
  `approval:true`). The order stays `Ready` — and expires after 120 s like any other (3.6).
- Every extended-session order is capped: it plus the app's other open extended orders must be within
  `extendedMaxOrderPct` (default 5%) of the base (`EXTENDED_SIZE_LIMIT`; `live-engine.cjs:178`; `main.cjs:271`).
- Extended-session orders cannot be revised or cancelled by the app (`live-engine.cjs:506`) and are not tracked
  (`automation.cjs:1216`).
- Trailing stops move only on regular-session quotes (`trailing-stops.cjs:27-28`).

### 5.6 Fixed constants (no setting)

| Constant | Value | Where |
|---|---|---|
| Proposal lifetime | 120 s | `live-engine.cjs:126` |
| Ticket lifetime | 15 s | `order-tickets.cjs:6` |
| Queue hold limit | 30 s | `kis-service.cjs:59` |
| Price band at the KIS check | 2% from the quote | `kis-client.cjs:274`; `kis-overseas.cjs:133` |
| Cash cushion at the KIS check | 2% | `kis-client.cjs:288`; `kis-overseas.cjs:133` |
| Ledger rate buffer | 2% | `funding-ledger.cjs:19` |
| Balance and rate freshness for funding | 2 minutes | `funding-ledger.cjs:19` |
| Shares per order | 1–10,000 | `live-engine.cjs:111` |
| U.S. minimum price | $1, whole cents | `live-engine.cjs:12` |
| Last order before the close | KR 15:20; U.S. 10 minutes before | 2.8 |
| Tracker revise threshold | 0.2% | `order-pricing.cjs:6` |
| Order book age | 10 s | `order-pricing.cjs:6` |
| Batch limit | 5 minutes from the decision | `automation.cjs:13` |
| Settlement age | 3 business days | `business-days.cjs:8` |

---

## 6. Conditional orders and stops

### 6.1 What they are — `agent-desk.cjs` (table `conditional_orders`)

A conditional order is an instruction the AI arms with the tool `set_conditional_order`: "when these conditions are
met, place this order". Conditions are formulas compared with numbers (at most 4; `all` or `any`). Purposes:
`stop_loss`, `take_profit`, `entry`, `exit`, `other` (`ORDER_TOOL`, `:10`). It is **not** an order at KIS: nothing
exists at the broker until it fires. While the app is closed or auto trading is off, it is not watched.

**Settings** (`COND_DEFAULTS`, `:5`; Engine settings):

| Setting | Default | Meaning |
|---|---|---|
| `conditionalOrders` | off | The AI may arm them |
| `conditionalAutoSubmit` ("Submit them automatically", `src/EngineSettings.tsx:103`) | off | A fired order is sent without asking. Off: it becomes a proposal that waits for approval — for 120 s |
| `conditionalMaxOrderPct` | 10 | Largest buy, % of equity |
| `conditionalMaxSlippagePct` | 2 | Furthest the placement price may be from the quote |
| `conditionalMaxHours` | 168 | Longest life |
| `trailingStops` | off | Trailing stops allowed and tracked |

**Statuses**: `armed` → `firing` → `submitted` (sent), `proposed` (waits for approval), `rejected`, `cancelled`,
`expired`. An order stuck in `firing` for over two minutes goes back to `armed` (`expire`, `:39-42`).

### 6.2 Arming (`setOrder`, `agent-desk.cjs:104-168`)

Refused with a sentence the AI reads: the feature is off; the symbol is outside the review's universe; bad side or
quantity; a limit more than 50% from the price; an expiry outside 1–`conditionalMaxHours`; too many armed; a sale that
would put more shares under armed orders of that purpose than are held (plus those being bought). Sending the identical
order again **renews** it (its expiry moves). `replaces` swaps one armed cash-share stop loss for another in one
transaction, so the position is never without a stop in between (`:119-135`, `:163-167`). Credit-lot orders need an
executable and automatic credit path, so none can be armed today (`automation.cjs:1424-1432`). Paper accounts cannot
arm any (`automation.cjs:1412`).

### 6.3 Plan-linked stops (`followPlan`, `automation.cjs:1613-1636`)

When a review's Buy carries a plan with a stop price and conditional orders are on, the app arms a stop loss
`price("SYM") <= stopPrice` for the bought quantity **when the purchase is proposed**, linked to it (`linkedBuy`). The
plan itself is saved as a note. Rules:

- while its purchase is open it sells at most what that purchase filled, never shares held before
  (`automation.cjs:1464-1469`); once the purchase has ended it is an ordinary stop (below);
- when the purchase ends unfilled or is refused before sending, the stop is cancelled at once ("Not needed: the
  purchase was not sent / did not fill"); partly filled, it is resized (`syncLinkedStops`, `:1603-1607`, every 5 s;
  `endUnsent`, `:1599-1600`);
- **The link caps a stop only until its purchase ends** (found in live use: after a second purchase, every replacement
  of the stop for the whole position was cut back to the first purchase's shares, though the tool had answered
  "armed"). When the purchase ends with shares bought, the stop is sized once to what was bought if it asked for more,
  and its link is marked `settled` (`syncLinkedStops`). A settled link caps nothing more: not in the sync, not at
  firing, and a replacement of a settled stop (`replaces`) is an ordinary stop, limited only by the shares held (plus
  the shares an open purchase is still to buy) less what other armed sell orders of the same purpose cover. A replacement of a
  stop whose purchase is still open keeps the link and the cap: asked for more than that purchase buys (and within the
  shares held plus being bought), it is armed for the purchase's shares and the answer says so ("Armed for N, not M:
  it is tied to purchase …, which is still open…"). Every `set_conditional_order` answer names the `quantity` armed. A
  settled stop is no longer shown to the review as `protectsPurchase`. Links made since carry `v: 2`; at the first
  sync after the update, every armed stop linked by an earlier version whose purchase has ended with shares bought was
  marked settled as it stood, its quantity unchanged (`settleEndedLinksOnce`, once per account scope, never while
  disconnected, recorded in `app_once` when every such purchase could be read; it also clears a stale "cannot read its
  purchase" mark, as settling at a purchase's end does).
- a later purchase of a stock already held with a stop gets its own plan stop, linked to it, for the shares it buys, at
  its own plan's level; the first stop is not touched, and both settle when their purchases end (the user's direction,
  2026-11-26: "one for the first two and the other one for the last one"). Its arming is refused, and said, when the
  holding could not be read at the proposal (until 2026-11-26 also when the armed-order limit was reached); the purchase is proposed and sent first
  and is not held back, the refusal is logged ("Stop-loss NOT armed from the plan"), sent as a phone alert, listed on
  Home and told to the next review (`planStopsNotArmed`).
- **No limit on how many conditional orders are armed at once** (the user, 2026-11-26, after a purchase's own plan
  stop was refused at the limit, found in live use). The setting `conditionalMaxActive` ("Armed at once", 1–10, default 5)
  is gone; a saved value is dropped (`LEGACY_SETTINGS`), and the review's context no longer carries `maxActive`. Every
  order still passes every other check.
- **Several orders of one purpose on one stock** (stop losses, or take profits; fixed or trailing) are armed side by
  side while together they cover no more than the shares held plus the shares an open purchase is still to buy:
  shares it has filled are in the holding and are not counted again (the cover check
  in `agent-desk.cjs setOrder`); the other purpose is counted apart. Each fires for its own shares. Hit at the same
  moment under one open order at a time, the first sells and the others stay armed until its sale is done, then fire
  for their own shares. Replacing one (`replaces`) leaves the others exactly as they were, and a replacement still
  cannot cover shares another one covers.
  A refusal of the cover check says the shares held, being bought and covered, and "Cancel one first, or send the
  identical order again to extend it". When nothing is held, nothing is being bought under a link and nothing is
  covered (found in live use: a review asked a stop for a stock it was buying in the same review), it says
  instead that there is nothing to cover: for a stop loss, that a cash Buy's plan `stopPrice` is the stop, armed by the
  app for the bought quantity when the purchase is proposed (not in the local paper account), listed by the next
  review with any failure, and that the refusal is no reason to report the position unprotected; for another purpose,
  that it can be armed once shares are held and that the app arms only a stop loss by itself.
- if the stop could not be armed, the purchase still goes ahead; the failure is logged, alerted, stored in
  `plan_stop_failures` and shown to the next review for a day (`:1633-1635`; `agent-desk.cjs:172-181`).

### 6.4 Trailing stops — `trailing-stops.cjs`

A trailing stop is an armed cash-share Sell (`stop_loss` or `take_profit`) with the single condition
`price("SYM") <= floor` and a `trail`. Its level follows the price up and never comes down:
`level = max(floor, previous level, high − distance)`, where the distance is a percentage (0.5–50) or a multiple
(0.5–10) of the 14-day ATR fixed at arming (`rawLevel`, `:23`; limits `agent-desk.cjs:17`, `checkTrail` `:91-103`).

- The level is written into the condition's value, so every reader sees the current level (`:6-7`).
- The level is rounded down to the price step: U.S. 0.01; a Korean stock the stock steps (`krTick`); a Korean ETF
  (security master type `etf`, `AgentDesk.etp`) 1 won below 2,000 and 5 won above. Unknown kind: the stock steps; an ETN is
  unknown, as the security master holds none (its parser keeps 6-digit codes only).
  The callers pass the kind (`etp`), so trailing-stops.cjs reads no database. The level is the app's own trigger, never
  an order price (the order is priced from the order book with `limitPrice` as its bound). Before R5 (2026-12-16) ETFs
  used the stock steps, so an armed ETF trailing stop can rise by less than one stock step once after the update, at app
  start (the catch-up, with no quote needed) or else at a tracking step, and sell slightly earlier than before. A level
  that rises with the high and activation unchanged writes one Journal line, once: "Trailing stop level corrected ·
  <symbol>" ("Stop now X, was Y: the ETF price step; the high Z is unchanged."). Entry limits, `onTick`, order-pricing.cjs and shorts keep
  `krTick`.
- The high moves only on fresh **regular-session** quotes (≤ 60 s Korea, ≤ 90 s U.S.) and only after **two consecutive
  distinct quotes** at or above it; the lower of the two counts (`usable`, `step`, `:27-28`, `:50-72`).
- `activateAt`: the trail starts only once that price is reached.
- A plan stop with a trail starts trailing from its purchase's fill price (`startFromFill`, `:43-45`).
- The price a plan trail is checked against when it is armed: the review's own quote for the stock, then the price the
  purchase was placed at, then the app's live quotes (`followPlan`, `automation.cjs`). The live quotes hold only stocks
  already held, so before 1.5.70 a first purchase of a stock had its trail refused ("The current price of … is not
  known"), found in live use.
- A plan trail that still cannot be used arms the fixed stop, with the reason (`trailNotUsed`). A stop linked to its
  purchase keeps the plan's trail (`trailWanted`). When the purchase fills and its fill price is known, the trail is
  checked again against the fill price and added from it ("Trailing stop armed · <symbol>", "At the fill of its
  purchase: …"; `trailAtFill`, `automation.cjs` and `agent-desk.cjs`). If it still fails, or the purchase ended without
  a fill price, the stop stays fixed with the new reason ("Plan stop stays without trailing"). Until a trail is added,
  Home's "Needs you" lists the stop ("Stop for <symbol> has no trailing"; `plannedTrailsMissing`).
- **Catch-up** after a gap of over 2 minutes (the app was closed, auto trading was off): daily highs since tracking
  stopped are applied, never the arming or fill day's bar; unreadable bars → retry in 5 minutes; a Korean capital change
  filed in the gap → no catch-up, with the reason (`catchUp`, `:96-110`; `automation.cjs:1577-1591`).
- **U.S. catch-up: completed days only** (R6, 2026-12-16). KIS's U.S. daily bar of the current New York day holds
  pre-market and after-hours prices, so a U.S. catch-up uses only bars dated before that day, before the open, in the
  session and after the close alike. The days of gap catch-ups (only U.S. trading days, `usSession`; not before
  `catchUpFrom`) are stored as due, `catchUpDue` {day: the earliest, last: the latest}, and caught up at the first check
  on a later New York day with no new gap needed (`due`, `trackTrailing`); a gap whose read fails marks its day at once.
  With the earliest day's bar there, the days through yesterday are covered and only today stays due, except a later
  trading day of the range whose bar is still missing, which stays due; without it the range is retried every 5
  minutes and its earliest day dropped after 5 calendar days. A due catch-up does not make its own day due, except the
  retry of one whose read failed; a restart while due still starts from the earliest day (`catchUpStart`). A
  replacement with the same trail, active or not, carries the due days, an unfinished catch-up and the days counted by
  their close (`carried`: those days count although they are before the new `catchUpFrom`; the old stop was armed on
  them); a different trail starts afresh. Trailing switched off and on clears the due days, and a day before
  `catchUpFrom` is not due unless carried. A stale research answer (the fresh read failed, the cache was kept) is not a
  read: `dailyBars` gives null and the catch-up retries (`freshBars`, `main.cjs`). Korea changes in two ways only: a
  stale answer is retried, and a stop whose fill had no price can start from a completed day's high at a catch-up.
  Otherwise Korea is unchanged: its daily bars are KRX's (`FID_COND_MRKT_DIV_CODE` `J`, `kis-client.cjs` `getDailyHistory` → `dailyPage`),
  without NXT prices. ATR(14) already leaves out today's bar (`trailAtr`; it can read a cached bar of yesterday that was
  unfinished when read, six-hour cache: left as is). Effect: a U.S. trailing stop can sit slightly lower and sell later
  than before; a high made while the app was closed counts from the next trading day; a stop armed outside the session
  counts that day's own close once the day is complete.
- **Arming a U.S. trail** (R6). The high starts at the review's quote when it is a regular-session price of the regular
  venue by its own time (`regularPrice`: the app's session test, or within the 10 minutes before the close the test
  leaves out). Otherwise (a KIS daytime-venue quote, or one from outside the session) it starts at the lower of that
  price and the last completed day's close, read after that day ended (`trailLastClose`, the cache row's time;
  `startedFrom` `close`): never above a regular close, never above the price, so it does not fire at once because of an
  old close. Replacing an active trail with another distance: the lower of the price and the higher of the old high and
  that close. From 16:00 to midnight New York the last completed close is the day before's, so the U.S. trading days
  that close does not cover, through the arming day (at most 5), are kept (`closeDue` {days, cap: the arming price}):
  once such a day is complete, the lower of the cap and that day's CLOSE may raise the high or start the trail, never
  that day's high (it was before the arming); each day dropped after 5 calendar days, also when it is due for a gap.
  Not for an activateAt trail or one waiting for its purchase. Before arming, the bars are read fresh when the cached
  read is from an earlier New York day (`warmTrail`); if that read fails, the days the cached close does not cover are
  kept the same way. With no such close it starts at the first accepted quote or completed day's high (`startOnQuote`; the level
  is the floor until then; the review's `trail.notStarted`, the tool reply and the desk say so; position memory says "the
  trail had not started; the floor applied" for any trail with no high, activateAt not reached included). Daily bars are
  read before arming any U.S. trail (`warmTrail`). A replacement with the same trail keeps its carried high
  and ignores a price from outside the session. The trail's checks (distance, activateAt) still use the quote's price.
  A plan stop starting from its fill price is unchanged, also a fill in the daytime session (the price paid). A level
  already raised by such a price stays (it never falls).
- With `trailingStops` switched off later, existing ones stay armed at their current level as fixed stops
  (`trailView`, `agent-desk.cjs:28-33`).

### 6.5 Watching and firing

**Watching** (`Automation.tick`, `automation.cjs:1955-1962`): every 5 seconds, only while conditional orders are on,
auto trading is on and armed for this run, and the scope is not paper (`conditionalMonitoringActive`, `:534`), or while
they are watched while stopped (below). Trailing levels move first; then each armed order's conditions are checked on
live quotes; the first one met fires. One fires at a time.

**Watched while auto trading is stopped** (orders while stopped B-3; `electron/watch-while-stopped.cjs`,
`Automation.watchingWhileStopped`, `syncConditionalPermits`). Off by default; with it off everything is as in 1.5.73.
- **The setting and its consent.** Kept in a row of its own (`conditional_watch`), never in the saved settings, so it
  reaches no review, settings revision or start token. Turning it on (`setWatchWhileStopped(true, 'WATCH WHILE STOPPED
  LIVE|MOCK')`, the phrase naming the connected environment; not while disconnected) is the consent for the KIS
  account and environment connected then. Another account or environment connected later makes it void: the row is
  removed, the setting reads off, and it is turned on again for that one ("Conditional orders · not watched while
  stopped" in Activity). A dropped connection with the same account back is not a switch. Off removes it.
- **The rule.** Watched whether or not auto trading runs while: the setting is on for the account and environment
  connected now, Stop everything is not in force, conditional orders are on, and the scope is a broker scope. A restart
  needs no Start: the watch resumes once the account is connected. Nothing else runs because of it (no review, no AI
  call).
- **The switches record.** The switches as they were when auto trading stopped: taken at Start, when the setting is
  turned on while running, on every change of a switch while running (Engine settings, and each market's trading and
  automatic switches, `refreshWatchRecord` from main.cjs's handlers), and by Stop and every automatic stop before they
  are cleared (written only when they differ). A market's entry is refreshed only while its engine is trading; an engine
  stopped by a reconnect or the unclear-order halt leaves that market's entry as it was. It holds: "Submit them automatically", auto trading's automatic
  submission, and per market whether it was in scope with its trading and automatic switches on. Whenever auto trading
  is not running, or a market's engine is stopped while it runs (after a restart or a reconnect, the halt, a hand stop;
  `recordDecides`), a fired order of that market is sent by itself only if the
  record says so and "Submit them
  automatically" is still on (it can turn sending off, never on); with no record (never started since the consent), or
  for a market not in scope at that Start or no longer in scope, it is proposed for your approval. While auto trading
  runs with the engine enabled, the live switches decide, as before, refreshed or not.
- **The permits.** Every 5 seconds (and at each change) each engine in scope is given the engine permit (below) for the
  connected account with `auto` from the record, or has it revoked when the rule no longer holds. A market with an
  unclear order (one open order at a time) gets none until KIS order history settles it, and then only if the consent
  still matches (question C).
- **Stop everything** (`stopEverything`): stops auto trading as Stop does and pauses the watch while stopped, kept across
  a restart, until Start or until the setting is turned on again.
- **Passing holds** (B-4 review): with one open order at a time, an armed order of a market with another app order open,
  or an unclear one, waits armed (checked every 30 s from the engine's own records, with no KIS request), running or
  stopped; Home counts it as waiting, not as sent. A stop loss held this way leaves its holding without a working stop.
  Held is decided live (`stopHeldNow`: its conditions met on the watch's prices now and the rule holding it now); each
  tick stamps when a hold began and, once it ends (the price recovered, the other order done), clears its words and
  checks it again at once (`syncHolds`), so no line goes stale. A hold that resumes within 5 minutes of ending is the
  same episode (a price hovering at the stop): its stamp, gate key and single Activity line are kept. While held it is listed with the unprotected holdings
  (`unprotectedNow`, `held`, with its cause), Home says "<stock> has no working stop loss: its stop was hit and is
  waiting (<cause>).", and the review context lists it as facts beside the unprotected holdings
  (`agentDesk.conditionalOrders.heldStops`: the stock, the stop, the shares, when the hold began, the order holding it
  and one `fact` sentence; no key when nothing is held, so no instruction text and no fingerprint change). The review
  gate asks one review per held episode ("<stock>: stop loss hit and waiting"), not again while it lasts; it is not a
  lost stop. A review's sale cannot double up with it: the shares a waiting sale takes are not sold again (the stop
  ends "Not needed" or sends what is left), and a review's own order is held by the same rule. A plan stop held only
  by its own purchase says "its purchase is still open" ("its purchase has not filled" while nothing has filled).
- **Words** (B-4): an order sent or proposed while auto trading is stopped says so in Activity ("Sent while auto trading
  was stopped." / "Proposed while auto trading was stopped.") and on the phone ("Stop for <stock> fired while auto trading
  was stopped: Sell N sent."); Home, the Stop reply, Stop everything, the setting and the install refusal are in 1-ui.
- **Every way auto trading stops without your Stop**, with the setting on: the daily loss limit with response "stop"
  (the watch goes on: Sells are sent as before; a Buy that opens or adds waits, "the daily loss limit is reached",
  checked again every 5 minutes while the limit applies, within its expiry, before any order book is read, with one
  Activity line; the same when the limit is reached while
  already stopped; the user's answer to question A); consecutive failed reviews (the watch goes on, as after Stop); a
  restart of the app or of Windows (the watch resumes once connected); an unclear order (that market waits, as above);
  a connection change (permits revoked at once, given again when the consented account is back). Closing the app and
  Stop everything halt every order. A market whose trading was never set up on the account (no limits saved: auto
  trading never started on it) cannot propose: its orders stay armed, "auto trading has not been started on this
  account", never closed as refused. A restart on a new day needs no Start: the engine takes the new day from the
  balance it reads at sending. Start is refused while an order is being sent; Stop everything during a fire stops it
  before it is placed, unless it is already being placed. With the setting off each of them ends the watch, as in 1.5.73.

**The quotes the watch reads.** The app polls quotes for other reasons, the same running or not: Korea every 30 s
(`pollKisQuotes`, one request of at most 20 codes: watches, the allowed list, holdings, discovery), the U.S. every 60 s
(`refreshUS`, one `us-context` of at most 20); those requests, every job's timing, `liveQuotes()` and `formulaData()` are
as in 1.5.73, and every reader of prices other than the watch (reviews, compute, agent triggers, the scout, the order
tracker, plan trails) sees only them. The watch (the 5-second check and trailing stops) reads its own view
(`watchQuotes`, `watchData`; `armed-quotes.cjs`, orders while stopped B-1): for each stock an armed order reads (its
own, and those its conditions name), the newer by time of the polled quote and a copy read for the watch, none older
than 2 minutes. A reader keeps those copies current from main.cjs's 1-second loop: one stock a step, at most one read
every 3 s per market (Korea `quotes` for one code, the U.S. `us-quote` with the session switches), always the stock whose
latest copy is oldest (never read first; ties in the order armed), for stocks with no usable copy or one older than 45 s
(Korea) or 90 s (U.S.); a stock whose last read failed waits a minute before the next try, and a failed try counts as a
read in that order, so it never holds up the others. A step reads only while that market is open, no order is being
sent, KIS's queue is idle, KIS's request limit and the service's cool-down are not being waited out, and none of the
app's jobs (the quote poll, the balance refresh, reconcile, the U.S. refresh) falls due within 2 s of its last actual
run; it never starts another job, and with nothing armed it does nothing. Capacity, with every job sharing the queue on
the live account: about 11 Korean reads a minute, so about 12 armed stocks outside the polls stay well under 2 minutes
and about 20 at the edge; past it every stock degrades evenly. On the mock account with full lists the queue is never
idle, so no copy is read. A copy dated more than 5 s ahead of the clock is not used. When an order fires, every stock the order
and its conditions read comes from a read made for that check (the engine's fresh read, or at most 8 read then, one
request each, while other orders wait for that fire, as before), at most 60 s old by its own time; otherwise "no fresh
quote" and no order, never a stored or polled copy. Before this, an armed order on a stock outside the polls had no
price and could never fire. Home names the stocks with no price in the watch's view while their market is open, on
checks at least 30 s apart and after their first read was due (45 s Korea, 90 s U.S.), each by its own cause, one
sentence per cause (`desk.stalePrices`, `desk.staleWhy`): while KIS's request limit or the service's cool-down is waited
out, "Orders not watched: prices wait for KIS's request limit until HH:MM KST (<stocks>)."; a stock whose last read
failed, "No price from KIS for <stocks>: orders that need it are not watched."; when the reader has had a backlog in
that market for over 2 minutes and more stocks need reads than it read in that time, "Too many stocks to price (N):
these orders are not watched: <orders>."; otherwise "Orders not watched: no fresh prices (<stocks>)." A stock of a closed market named in an order of
an open market has no price (the condition is not met) and the order's own row says "no live price for <stock> while
its market is closed".

**The engine's permit for the watch's orders** (`LiveEngine.permitConditional`, `revokeConditional`, `admits`; orders
while stopped B-2). Separate from the engine's trading switch (`enabled`) and off by default: with no permit, a stopped
engine refuses every order as in 1.5.73. A permit names one account and whether the watch's orders may be sent by
themselves (`auto`). While the engine is stopped and the permit's account is connected, only an order the watch makes
(`propose(command,{conditional:true})`, which marks it `madeBy:'conditional'`; that mark comes from nowhere else:
`annotate` refuses to set it or to change it with `INVALID_REQUEST`) is proposed, approved by you, sent, revised and
cancelled; whenever the market is not trading automatically (stopped, or enabled with its automatic switch off),
whether a watch order is sent by itself is decided by the permit alone (`auto`), whatever the market's
automatic switch was left at; a review's order and your own ticket are refused
with `KIS_TRADING_DISABLED`, and an order made by anything else, even one proposed while running, is never sent under
it. Every limit of the engine applies as when running: the size and daily turnover limits, the allowed list, one open
order at a time (unless several are allowed), the buy-back block at proposal and at sending, the daily-loss restriction
on an automatic order that opens exposure, approvals, funds and expiry. An unclear order that stops the market (one open
order at a time) also revokes the permit, and so does every connection change (connect, forget, disconnect in
main.cjs), so a permit never outlives the connection it was given for; Stop auto trading leaves it. While running, the
permit changes nothing. Setting and revoking it belongs to
the app: `syncConditionalPermits` (above). The conditional order an order belongs to (`conditionalId`) is set once.

**Firing** (`fireConditional`, `automation.cjs:1433-1539`):

1. Fresh account read through the engine's `context`. Market closed → stays armed, checked again in 5 minutes.
2. Conditions re-checked on the fresh quotes; no longer met → stays armed.
3. A linked stop whose purchase is still open: capped at what its purchase filled; waits while that is open. A settled
   link caps nothing: the stop sells up to the sellable quantity, as any stop.
4. Priced from the order book with `limitPrice` as the bound; no book for a minute → stays armed, a review is asked.
5. Placement price more than `conditionalMaxSlippagePct` from the quote → **rejected**.
6. A sale: nothing held → cancelled as "Not needed"; quantity capped at shares held and free.
7. A buy: above `conditionalMaxOrderPct` of equity → rejected (while KIS settles last night's Korean trades, of the low end); cash below notional × 1.005 → rejected; the loss rules
   of 5.3; the leveraged-entry rule.
8. `engine.propose(…,{conditional:true})`, which marks it `madeBy:'conditional'` (running or stopped); `annotate` adds
   its `conditionalId` and bound and can never set or change that mark.
9. Sent automatically only when `conditionalAutoSubmit` **and** `autoSubmit` are on, the market's automatic switch is
   on, the proposal needs no approval, and a daily slot is free. Otherwise status `proposed`: "Not executed: proposal …
   awaits your approval" (`:1509-1513`).
10. Outcomes: `submitted`; unclear reply → `submitted`, marked unconfirmed, never retried; KIS refusal → `rejected`;
    a passing refusal before KIS (rate limit, timeout, expired ticket) → armed again, up to 3 attempts a minute apart,
    then `rejected`; another order being sent → checked again in 10 s.
11. **A stop loss tried again** (item 3; the user, 2026-12-01: "keep it armed and try again"; found in live use: a
    trailing stop's preparation failed once with a KIS gateway code KIS does not document, EGW00215, mapped to
    `REQUEST_FAILED`; nothing was sent, and the stop was closed).
    - **Which orders:** a Sell of cash shares with purpose `stop_loss`, and a short's cover stop (a Buy with credit
      `cover` and purpose `stop_loss`). No other Buy, whatever its purpose label. Other conditional orders keep the
      3-attempt rule above.
    - **Retried** when nothing of the stop can be at KIS (no proposal, or its proposal is still Ready; the step before
      the send only reads): at that step `REQUEST_FAILED` (an unknown gateway code), `NETWORK_UNAVAILABLE`,
      `REQUEST_TIMEOUT`, `SERVER_ERROR`, `RATE_LIMITED`, `INVALID_RESPONSE` and the other temporary codes
      (`STOP_PASSING`); at the send, a refusal the engine is certain never reached KIS (`ORDER_NOT_SENT`: KIS's request
      limit held back by the app, never before its `retryAt`; an expired check ticket, `TICKET_EXPIRED`).
    - **Not retried:** `AUTH_FAILED`, the app's own checks (limits, rules, `INVALID_ORDER`, `PRICE_MOVED`, `CREDIT_PATH_
      UNVERIFIED` …) and KIS refusing the order (`BROKER_REJECTED`): handled as before. Anything that may be at KIS
      (Submitting, Uncertain, an unclear reply) is never resent.
    - **Left to their own waits:** `SESSION_CLOSED` (the market closed), `KIS_ORDER_BUSY` (another order being sent), the
      holds (one open order at a time, buy-back list, shorts' cash), and an expired KIS sign-in (`ORDER_NOT_SENT` with
      cause `token-expired`: renewed and tried each minute with no end; for a stop, after 5 minutes of it, said once in
      Activity, in a phone alert and on Home's red line, "The stop for … cannot be sent: the KIS sign-in has expired").
    - **Schedule:** tried again 10 seconds later, then 30, then every 60, every try passing every check again at the
      price of that moment, for at most 5 minutes (`STOP_RETRY_MS`) of tries that follow one another. Tries more than
      90 seconds apart (`STOP_RETRY_GAP_MS`: an app restart, a Stop and Start) do not follow one another, and any fire
      that is not a failed try (a hold, a wait, a send, the condition not met) ends the run, so the next failure starts
      a fresh count and window. The tick ends a run as soon as it reads the stop's condition as not met (a missing price
      is not a reading).
    - **The episode** (second rerun, B): it starts at a stop's first failed try and ends only when a try is sent, or
      when the condition has been read as not met for 5 minutes on end (`stopUnmetSince`, `STOP_EPISODE_END_MS`). Waits
      and short recoveries do not end it and are not tries. After 7 failed tries in all within an episode
      (`STOP_EPISODE_TRIES`, what one uninterrupted run makes), whatever the gaps between them, the stop is rejected.
      Found by the rerun: with the run alone, a stop failing behind another order, a flickering price or the app's own
      rate hold was tried for an hour with no alert.
    - **Said:** one Activity line at the first failure of an episode ("… up to 7 tries"); the outcome line adds "It was
      tried N times." (the episode's tries); still failing, it is `rejected` "(temporary)", with the alert, and listed as
      unprotected for a passing reason. The row's "tried again shortly" text is cleared when the run ends.
12. **KIS's balance behind or ahead of the app's** (item 3a). The engine checks the order against KIS's balance read in
    the step before the send (`credit-paths.check`); `EXCEEDS_LOT` carries the shares free (`available`) and held
    (`held`) on it. For a fired stop loss on cash shares only (not a credit lot):
    - some free: tried again on the schedule of 11 for those (`freeCap`, for the very next try only);
    - none free and none held → `cancelled` as "Not needed: KIS's balance shows no … shares held now.", with no alert;
    - none free but shares held (all in another sale, the app's or yours at KIS) → it stays armed and waits, checked
      again in 30 seconds, said once, as behind another open order.
    - When a stop is sent or proposed for fewer shares than it wanted because fewer were free, every cash share held and
      not in this sale keeps a stop for the rest, whatever holds it (an app sale, or your own sale in KIS's app, which
      only KIS's orderable count shows): min(wanted − sent, cash shares held − sent), at the same level, trail and expiry
      (`armRest`, `restOf`), first checked 30 seconds later; margin-loan shares are not counted; never more than the
      original quantity in total; the outcome line names it (third rerun, N1).
    - **Cash shares held but none orderable, with no app sale taking them** (your own sale in KIS's app, seen on the
      app's balance): the stop waits armed, checked every 30 seconds, said once, with the words used at the send ("its
      shares are all in another sale"). Only a holding that really is all margin-loan lots keeps the refusal "No cash
      shares free to sell: the shares held are margin-loan lots…" (third rerun, N2).
    - **A hit stop takes back its shares from the app's own waiting sale** (item 9; the user, 2026-12-01: "The app cancels
      its own waiting sale and sends the stop at once."; `stopTakeBack`). For a cash stop short of free shares because
      open sales of the same stock hold them:
      - **Which orders, by who made them:** a sale or proposal a review made (`madeBy` review), and a conditional order's
        sale that is not a stop's (a take-profit's, an entry's exit). Never your own (a ticket through the app, any order you
        placed in KIS's app, or one you took over there), another stop's sale, an older order with no maker mark, an
        extended-session order, or one in an unclear state.
      - **What would still hold it is decided first** (review of item 9, F1): an open order at KIS holds the stop (any in
        its market under one open order at a time; one of the same stock when several are allowed, as KIS's guard does),
        whoever placed it, from the app's records and KIS's history of the day (your orders in KIS's app; `outsideOpen`).
        A history row is the app's when its number matches an app record's, compared without leading zeros (order-chain
        `norm`: KIS gives "0000000101" at the place reply and lists "101" in history; N1, found by the review: the app's
        own sale was read as yours and never taken), or when it descends from one (a revision or cancellation). KIS's
        numbers restart each day, so only the app's records of the engine's current trading day are matched (Seoul's date in
        Korea, New York's in the U.S., the day the history covers; P1); a wrong day can only make a row read as yours, so
        nothing is taken. If one that
        cannot be taken would still hold it, nothing is taken, not even a proposal, and the stop waits as before. Every
        takeable app sale at KIS that would hold it is taken in the same decision, needed for its shares or not. Under
        one open order at a time, a stop held only by takeable app sales of its own stock is not held before this
        decision (`holdReason`, N2), so a stop with enough free shares takes them too and sells.
      - **How much:** proposals only as far as the shares need: need = min(the stop's quantity, cash shares held) − free,
        from the highest-priced proposal; an order is cancelled whole (no partial cancel), and the extra shares stay held,
        the cancelled sale not placed again (the "fewer shares covered" line shows them when no stop covers them).
      - **How:** a proposal is withdrawn at once (`TAKEN_BY_STOP`, it can no longer be approved) and the stop sells in the
        same pass. A sale at KIS is cancelled; nothing is sent for its shares until the order's record shows it Canceled
        (or Filled); meanwhile the stop waits, armed, "waiting for the cancel of the app's sale (…)", checked every 10
        seconds, not a failed try. The order records `takenByStop`, and the next review's order evidence says it was
        cancelled for that stop.
      - **When not:** nothing is taken back unless the stop would be sent by itself now (auto trading's or the stopped
        watch's permission) with no KIS request-limit or service wait; the session, the holds and a busy engine are
        checked before. At most once per firing (`takeBack` on the stop, cleared when its condition reads as not met).
      - **A refused cancel** is tried once more after 60 seconds, only while the order is still open at KIS with no cancel
        pending; one that filled ends it; an unclear one (Cancellation uncertain) is never retried. A cancel in flight is
        followed from the orders' own records, also after a restart, never repeated. A cancel not confirmed for 5 minutes
        is said by the rule below.
    - **A hit stop waiting** (review of item 9, N3; one rule for every wait a hit stop can be in: behind another order,
      behind a sale that holds its shares, for a cancel, behind KIS's open-order guard, held but none free, no fresh quote
      or book): once it has been hit and waiting for 5 minutes on end (`hitWaitSince`), it is said once, with the reason of
      that moment, in Activity, a phone alert and Home's red line ("The stop for … was hit and is waiting: …";
      `deskState.hitWaits`), and it keeps waiting. The mark clears when it sells, is closed, or its condition no longer
      holds. Not this rule: the market closed (waiting for the session), a retry run (its own episode and alert) and an
      expired KIS sign-in (its own notice).
      - **The condition no longer holds** once the cancel is confirmed: the stop stays armed, and the sale stays cancelled
        and is not placed again, said in one line.
      - **Said:** one Activity line per order taken back, with the shares it had and the shares the stop takes; the stop's
        outcome adds "It took back the app's sale … (N of its M shares)."
      - **Not for a short's cover stop:** a cover stop behind an app cover order waits as before.
      - **A rest stop starts clean** (no take-back, no retry counters). An order's evidence for the review says it was
        cancelled for a stop only when it ended Canceled (not one that filled first).
    - **KIS's open-order guard** (`OPEN_BROKER_ORDERS`: an open order at KIS, any under one open order at a time, one of
      the same stock when several are allowed, yours in KIS's app included) refusing a stop's preparation: the stop waits
      armed behind it, checked every 30 seconds, said once, as under the one-open rule; it is not closed (F5; before, a
      stop with free shares was closed as rejected).
    - **An open app sale is subtracted from KIS's orderable count, on purpose** (`credit-paths.remaining`). For a sale KIS
      has already accepted this counts it twice, since KIS's count leaves it out, so a stop may wait behind it although
      a share is free. That stays: if KIS's balance ever lagged its own acceptance of a sale, counting it once would send
      a sale for shares already in another app sale, with KIS's refusal the only guard (a stop for 3 behind an accepted
      app sale of 2 was then sent for 3, refused and closed). Item 9 handles a stop behind an app sale.
    - **A sale already waiting never closes a stop** (second rerun, A and C). While an open sale (the app's) takes every
      free share of a stop on the app's balance, the stop stays armed and waits behind it, checked every 30 seconds, said
      once ("a sale already waiting takes its shares"); it sells what is free once that sale ends, and is closed as not
      held only when the balance then shows none held. With some shares free it sells those at once, and its rest stop
      covers the shares the other sale takes, waiting behind it the same way.
      Before, the stop was cancelled as "Not needed: a sale already waiting takes these shares", so a rest stop was closed
      5 seconds after it was armed, and a stop behind an app sale priced above the market was gone when that sale was
      later cancelled. Whether a hit stop should cancel the app's own waiting sale to sell at once is asked of the user;
      until then it waits.
    Found by the independent review: a share sold at KIS before the stop fired, and two stops on one stock with the
    second checked before the balance showed the first one's sale.

A rejected stop loss sends an alert ("The position is not protected until a new one is armed", `:1435`), and the
holding is listed as **unprotected** to the user and to every later review until stops cover it, the shares are gone,
or the user dismisses it (`unprotected`, `agent-desk.cjs:194-205`).

**Fewer shares covered** (item 3c; the planner's ruling, 2026-12-01). Home and the Journal also list a holding with at
least one live stop loss (armed or firing) whose stops together cover fewer shares than are held
(`automation.uncoveredHoldings`, rows `{symbol, heldQuantity, coveredQuantity, uncovered:true}` in `unprotectedNow`). A stop being fired counts as cover. A linked stop whose purchase record cannot be read makes that holding's cover "not known" (`coveredQuantity` null, `coverUnknown`), shown as "(cover of N not known)", never a number. A
purchase still open with its own linked stop: that stop's share of the purchase not yet filled is counted with what it
buys, not as cover of shares held, so a position being built is not short of cover and the new purchase's stop does not
hide older shares without one. A holding with no stop at all is not listed (the agents' and the user's choice). It is
information, not a fault, since stops may be split: Home's muted line "Stops cover fewer shares than you hold: <stock>
(3 of 5)." with More naming each and a Dismiss for each; the Journal shows the same row apart from the unprotected
alerts. A dismissal is kept per holding at its counts (`uncovered_dismissed`) and the row comes back once the shares held
or covered change. The review is not asked about it and its context is unchanged: it already gets each holding's
quantity and each armed order's quantity (`desk.unprotected`, which the review and its gate read, has no such row).

**Price checks past the reader's capacity** (item 3b). Armed orders on stocks outside the app's price lists are priced by
a reader that reads one stock per market every 3 seconds and keeps a price 2 minutes, so 40 at once per market
(`outsidePolls().capacity`). With no limit on armed orders, more than that rotate in and out of being checked; Home's
capacity line says how many are not being checked right now (see 1-ui), and the agent's tool answer for a newly armed
order on such a stock says so (`priceChecks`); for an order on a listed stock whose condition reads an outside
stock it names that price ("The price this order watches (…) is outside the app's price lists."). Stops on stocks you
hold are not affected unless their condition reads such a stock.

**Shares sold outside the app** (`closeStopsNotHeld`, at each Korean balance reading, monitoring or not). An armed Sell
order on a Korean stock acts only on evidence, shown on two balance readings at least 3 minutes apart, with no app order
to explain it (none open, none made in the last 10 minutes, no app sale filled since it was armed). A proposal counts as
open only while inside its approval time, as Home counts it; an expired one stays Ready in the record but explains nothing
(found in live use: it kept such a stop armed). The evidence is the
stock's outside sales less its outside purchases (`outside-fills.cjs`), placed after the last reading that showed the
higher count (`lastHeldAt` plus a minute for the difference between KIS's clock and this PC's; at least the order's arming),
covering the fall from that count (`lastHeld`). Orders are judged per purpose, as `setOrder` covers: a stop loss and a take
profit on the same shares are each judged against them. Nothing is judged while the order history is not ready. Each sale
explains a fall once: the count it explains becomes the new baseline. Then:
- none held → **cancelled**, "Stop for X (N shares) closed: you sold the shares outside the app (KIS order N); none are
  held.";
- fewer held, one stop on the stock → its quantity is **reduced** to the shares held, "Stop for X reduced from N to M
  shares: you sold K shares outside the app (KIS order N).";
- several orders of the same purpose that together cover more than is held → none changes, each is asked about ("Stops for X cover N
  shares together and M are held. The app cannot tell which stop …").

A fall no order explains (for example a balance that lists no holdings by mistake) never changes a stop. It stays armed
and you are asked, once for each count: "… the balance shows none held and no order explains it. It stays armed; cancel
it on the Agent Desk if you sold the shares." Each is logged and shown on Home until dismissed (`stop-notice-<id>`): a
question while the order is armed, the others for a day. Credit-lot orders, plan stops still waiting for their purchase,
U.S. stocks and the paper account are left out.

Known behaviour: a sale ordered within 60 seconds after the baseline reading is not evidence (the order is asked about);
several orders of one purpose are only asked about, also when every share is sold.

**Expiry and cancelling**: an armed order expires at `expiresAt` (`expire`, `:41`); the AI cancels with
`action:'cancel'`; the user with `desk:cancel-order` (`main.cjs:441`; `cancelOrder`, `agent-desk.cjs:208`).

Review triggers (`agent_triggers`) and notes (`agent_notes`, `agent_note_history`) live in the same file; they
schedule reviews and carry context but never trade (`agent-desk.cjs:8-9`).

---

## 7. Walk-throughs: from a decision to a filled order

### 7.1 Korea — an AI review buys 10 shares of 005930

1. **Decision.** The review ends with Buy 10 005930 and a plan (stop 68,000). `Automation.placeOrder`
   (`automation.cjs:1120`) runs for it.
2. **Guardrails first.** Loss state read live (`:1129-1143`); trading on for Korea (`:1148`); the market open
   (`:1152`, else the decision is kept as a pending decision); the AI's execution bounds valid (`:1156-1157`).
3. **Price.** The order book is read; the limit is the best ask, held at the AI's bound (`placementPrice`, `:1198`).
4. **Proposal.** `live.propose` saves a `Ready` order (3.4). It is marked `madeBy:'review'` with its bounds (`:1171`).
5. **Plan stop.** `followPlan` saves the plan note and arms a linked stop loss (6.3).
6. **Automatic?** Needs the app setting `autoSubmit`, the Korean engine's automatic switch, a `Ready` proposal, and an
   open session (`:1174`); then a daily slot (`:1177`). Otherwise the proposal waits: "Korea automatic execution is off.
   Proposal awaits manual approval." (`:1194`).
7. **Send.** `autoSubmit` → `send` (3.5): limits; the U.S. balance is read for the ledger; the order takes the queue
   hold; KIS check (session, tick, 2% band, KIS's buying power with 2% cushion, open orders) → ticket; product rule;
   company share; cash; ledger admits and reserves; loss restriction; saved `Submitting`, `sentBy:'auto'`.
8. **Placement.** `place-order` with the ticket → KIS returns an order number → `Accepted`. The "Order submission"
   event is logged with the timings (`:1185`).
9. **Tracking.** Every 3 s the tracker moves it to the best ask when that is 0.2% or more away, never above the bound.
10. **Fill.** Within 30 s a reconcile reads KIS history; `applyHistory` sets `Filled`, `fillPrice`, `filledObservedAt`
    and recomputes costs. The ledger commitment becomes `filled-unpaid`.
11. **After.** The linked stop now protects the 10 shares; if it trails, the trail starts at the fill price. KIS's own
    fee figure replaces the estimate within 15 minutes (`refreshCharges`). Three Korean business days later the ledger
    releases the commitment by age.

### 7.2 U.S. — an AI review buys 3 shares of NASD:NVDA

Steps 1–5 are the same with the U.S. engine (`usLive`), U.S. prices in cents and the New York trading day.

6. **Automatic?** Same conditions with the U.S. engine's automatic switch.
7. **Sending:** `send` runs as for Korea, with these U.S. specifics:
   - the **Korean** balance is read first for the ledger;
   - KIS check: regular session open (or an enabled extended session), limit within 2% of the quote, KIS's buying
     power (integrated when KIS shows it) with a 2% cushion, no open order (of that stock);
   - cash check against `buyingPower.usd` (KIS's figure capped at real cash);
   - ledger, `unknown` regime: won commitments + (U.S. commitments + reported unsettled U.S. buys + this buy) × rate ×
     1.02 must fit **Korean won cash**;
   - a pre- or after-market order stops here and waits for approval.

   A refusal at any of these is "Not sent" with its reason (for example `INSUFFICIENT_CAPACITY`, "there was not enough
   buying power"), and the review completes. (Before 1.5.69 every automatic U.S. buy was refused here with
   `INTEGRATED_MARGIN_AUTOMATION_BLOCKED`.)
8. **Placement** on the `order` endpoint → `Accepted`.
9. **Tracking** only while the U.S. regular session is open (KIS revises only then).
10. **Fill** found by reconcile from U.S. order history (`fillPrice` from `ft_ccld_unpr3`).
11. **After.** The fill enters the settlement tracker (`InFlight`); KIS's "awaiting settlement" amount rises; when
    KIS's figures show the won part it is booked as a transfer (`funding-transfers.cjs`). When the tracker closes the
    fill (evidence or 3 U.S. business days) the ledger releases the filled part (`main.cjs:477`). Fees are replaced by
    KIS's settled trade history when final (`refreshCharges`, `live-engine.cjs:464-484`; live accounts only).

A U.S. **sale** has always gone out automatically: neither the removed block, the ledger nor the cash check applies
to sales.

---

## 8. Every rule that can refuse or hold an order

Class: **O** = ORDER (this order only; a single order's review completes with "Not sent"), **S** = STOP (the rest of a
batch is not sent; the review fails), per `order-outcomes.cjs`. "Words" are from `activity-today.cjs:8-36`
(`NOT_SENT`), shown in Console, Home and Activity and told to the next review. "Setting" names what the user controls;
"fixed" means nothing does. The user's own ticket shows the code through `liveAction` / the `us:` handler
(`main.cjs:707`, `:334`); a code not on those allowlists reads `KIS_ORDER_FAILED` (Korea) or a `US_*` code (U.S.). How
`src/` words each code on the ticket: not determined.

### 8.1 Refusals

| Code | Class | Condition | Where | Setting | Words |
|---|---|---|---|---|---|
| `INVALID_ORDER` | O | Bad shape; off-tick or halted (KR); price < $1 (US); wrong credit side | `live-engine.cjs:109-111`; `kis-client.cjs:265,273`; `kis-overseas.cjs:133` | fixed | "the order was not valid" |
| `PRICE_BOUND_REQUIRED` | O | Your own ticket order set to follow the market without a valid bound (a buy's most at or above its price, a sale's least at or below it); never a review, conditional or stop order | `live-engine.cjs` `propose` (order ticket) | the bound | "following the market needs a price limit" |
| `PRICE_FIXED` | S | A price change asked for your ticket order at a fixed price (never from a send), a short sale's uptick floor raise included | `live-engine.cjs` `revise` | cancel instead | "the order is at a fixed price, so its price is not changed" |
| `BUYBACK_UNKNOWN` | O | The user's rule: an app buy (as above) in a market whose orders made outside the app cannot be known: its missed days not read for the connected account, its history not complete up to a recent time (Korea: `historyThrough` no older than 6 minutes while open and 11 in the 5-minute windows before the open and after the session; a read before 08:00 KST covers until 08:00, so the night after the day-change read stays ready; the U.S.: read in the last 4 minutes while open, or after its session closed; `buyback.cjs historyReady`), or its list could not be built (a check that throws counts so: fail closed, logged, on Home `buyback-unread`). One market never holds the other, and only markets in scope and connected count; your ticket, sales, stops and covers are never held. An armed conditional buy that fires then stays armed (one Activity line) and fires once the list is known. A failing read holds buys while it fails: it is retried after 1, 2, then at most 3 minutes while the session is open (30 when closed), and the missed days 5 minutes after a failure | `buyback.cjs` `blockFor`, `refusalFor`; the same check points as `BUYBACK_BLOCKED` | — (the user's rule) | "Not sent: the app has not yet read the orders you made outside the app in the <Korean|U.S.> account (KIS's order history), so it cannot tell whether you sold this stock there; its own buys wait until it can." ("could not read" after an error) |
| `BUYBACK_BLOCKED` | O | An app buy (review, conditional entry, margin buy) of a stock sold outside the app in the last 30 days, not lifted by your Remove or a later buy outside the app; never a sale, a stop, a cover or your own ticket (which shows the block as a line) | `live-engine.cjs` `propose` and `send` (a proposal made before the block); a review's order before pricing (`automation.placeOrder`); arming a conditional buy (the desk tool); `trackOrders` cancels the app's own open buy of a stock that becomes blocked and ends an unsent proposal, with words; `buyback.cjs` (each market built on its own; a row without KIS's kind name, or one an app order whose reply was lost could be, never blocks; a U.S. row without KIS's order time counts from the end of its New York day; U.S. symbols are KIS's exchange code and ticker, the app's own form). An open buy is cancelled, a proposal ended and arming refused only on a known block. The cancel is its own step (`automation.cancelBlockedBuys`, every 15 s, tracking on or off, also for an order you took over or whose tracking stopped), retried after 1, 2, 4 … 15 minutes, and said as it happened (the shares cancelled, those filled before); an extended-session order the app cannot cancel is named for you to cancel in KIS; a cancel whose reply was lost waits for KIS's history to settle it; an order you changed in KIS is tried once on the number KIS now lists, then named for you; once a block is lifted the tracker picks the order up again. Known behaviour: a row of the same stock, side, day and quantity within 10 minutes of an app order whose reply was lost is not taken as made outside the app until that order is resolved; a sale made outside the app since the last read is not known until the next read; an extended-session buy the app cannot cancel is told to you | Activity → Buy-back blocked → Remove | "Not sent: you sold X outside the app on <day>; app buys of it are blocked until <day + 30>, or until you remove it in Activity." |
| `KIS_TRADING_DISABLED` | S | Market's trading is off at `propose` | `:112` | the market's trading switch / Start | "trading for this market is switched off" |
| `INSTRUMENT_NOT_ALLOWED` | O | Stock not on the allowlist | `:112`, `:546` | allowed stocks | "this stock is not allowed for automatic orders" |
| `ORDER_SIZE_LIMIT` | O | Notional above the cap | `:113`, `:547` | largest order | "it is above the order size limit" |
| `LIMIT_CHANGED` | O | Allowlist/cap/day changed between proposal and send; credit type changed | `:144`, `:186`, `:303` | — | "its limits changed while it was being sent" |
| `DAILY_TURNOVER_LIMIT` | O | Today's orders (cancelled ones included, at full notional) + this one above the limit | `:145-146`, `:552` | daily turnover | "the day's turnover limit is reached" |
| `CONCENTRATION_LIMIT` | O | Stock would exceed the per-company share (buys) | `:194`, `:559` | per-company share | "it would go over the per-company limit" |
| `LEVERAGED_NOT_ENABLED` | O | Leveraged/inverse buy with the switch off | `exposure.cjs:80` | Short & leverage → leveraged ETFs | "leveraged and inverse products are off" |
| `LEVERAGED_EXPOSURE_LIMIT` | O | Leveraged value would exceed the cap | `exposure.cjs:82` | leveraged cap (default 20%) | "it would go over the leveraged-product limit" |
| `MARGIN_NOT_ENABLED`, `MARGIN_LIMIT`, `SHORT_NOT_ENABLED`, `SHORT_LIMIT` | O | Credit rules | `exposure.cjs:97-104` | margin / short settings | "margin trading is off" etc. Margin: unreachable (5.2); short: reached since shorts on |
| `CREDIT_PATH_UNVERIFIED` | O | A margin order; a short or cover with the short-selling switch off (except a cover of the app's own short) | `:121`, `:138`; `kis-client.cjs:297` | **fixed; the Allow switches do not control it** | "its credit path is not verified" |
| `EXCEEDS_LOT`, `NO_SUCH_LOT` | O | A closing order larger than what is free in its lot | `credit-paths.cjs:34,39` | fixed | "it is more than the shares free in its lot" / "its lot was not found" |
| `FEATURE_UNAVAILABLE` | O | Credit on mock or in an extended session; revising an extended-session order; daytime on mock | `:110`, `:506`; `kis-client.cjs:264,268`; `kis-overseas.cjs:136` | fixed | "this account does not offer it" |
| `RISK_DATA_UNAVAILABLE` | S | A buy while the app's valuation cannot be read, or while KIS settles and the figure the limits use is 0 or less (its own sentence, above) | `:413` | fixed | "the risk data could not be read" |
| `KIS_ORDER_BUSY` | O | Another order is being sent in this market | `:133`, `:443`, `:503` | fixed | "another order was being sent" |
| `UNKNOWN_ORDER` | S | No such order | `:135` | — | "the order was not found" |
| `APPROVAL_REQUIRED` | O | Wrong or missing confirmation phrase; a revision that now needs product approval | `:140`, `:563` | — | "it needed your approval" |
| `DISABLED_OR_EXPIRED` | S | Trading off, or over 120 s since the proposal | `:141`, `:195`, `:301`, `:544` | fixed (120 s) | "trading was switched off or the order expired (2 minutes after it was made)" |
| `RECONCILIATION_REQUIRED` | O | Another order is open or unclear (several open off); same stock unclear or history unreadable (on) | `:142-143` | several open orders | "open orders must be confirmed with KIS first" |
| `SESSION_CLOSED` | O | Outside the order window; the extended session ended before placement | `kis-client.cjs:253,259`; `kis-overseas.cjs:133,135,142`; `kis-worker.cjs:38,63` | extended-session switches | "the market was closed" |
| `PRICE_MOVED` | O | Limit more than 2% from the quote | `kis-client.cjs:274`; `kis-overseas.cjs:133` | fixed | "the price moved past its limit" |
| `INSUFFICIENT_CAPACITY` | O | KIS's buying power or orderable quantity (2% cushion); the engine's cash check; the ledger's rule | `kis-client.cjs:284-289`; `kis-overseas.cjs:133`; `:200`; `funding-ledger.cjs:158,171` | fixed | "there was not enough buying power" (one sentence for all four causes) |
| `OPEN_BROKER_ORDERS` | O | KIS lists an open order (any; or of the same stock) | `broker-open-orders.cjs:14-15` | several open orders | "another order for it is open at KIS" |
| `ACCOUNT_CHANGED` | S | Another account or environment connected | `:83`, `:162`, `:302`; `funding-ledger.cjs:139` | — | "another KIS account was connected" |
| `EXTENDED_SIZE_LIMIT` | O | Extended-session orders above the cap | `:178` | largest extended-session order (5%) | "it is above the extended-session size limit" |
| `DAILY_SESSION_SETUP_REQUIRED` | S | The saved policy's day is not today | `:185`, `:545` | — (switch trading on again) | "today's trading session is not set up yet (switch the market's trading on again)" |
| `FUNDING_BALANCE_STALE` | O | A balance for the funding check is missing or over 2 minutes old (after the one retry) | `funding-ledger.cjs` `inputs` | fixed | the cause when known ("the Korean cash reading failed twice (KIS: CODE)", see Cash reading retry), else "the cash reading was too old to check its funding" |
| `FX_STALE` | O | No rate under 2 minutes old | `funding-ledger.cjs:178` | fixed | "the exchange rate was too old" |
| `FUNDING_OVERCOMMITTED` | S | KIS once reported more shares filled than committed; never clears | `funding-ledger.cjs:157,169` | none; no screen to clear it | "KIS reported more shares filled than the app held funds for, so new buys stop until that is reviewed" |
| `DAILY_LOSS_RESTRICTED` | O | An automatic opening while the loss check is unavailable or the day's baseline was late | `:218`, `:291-293`, `:550` | applies only with a loss limit set | "the daily loss limit restricts new purchases" |
| `AUTO_KIS_DISABLED` | S | `autoSubmit` with the market's automatic switch off | `:565` | the market's automatic switch | "automatic orders are off for this market". `placeOrder` does not call `autoSubmit` when the switch is off (`automation.cjs:1174`), so this is a backstop |
| `INTEGRATED_MARGIN_AUTOMATION_BLOCKED` | O | No longer thrown (removed in 1.5.69); old records carry it | — | — | "automatic U.S. purchases were off then (integrated margin not verified)" |
| `BROKER_REJECTED` | O | KIS refused the placement | `kis-client.cjs:315`; `kis-overseas.cjs:137` | — | "Rejected by KIS: … (KIS code)" |
| `ORDER_NOT_SENT` / `TICKET_EXPIRED` / `RATE_LIMITED` | O | The request limit refused the placement before it left; the ticket was over 15 s old | `:232`; `order-tickets.cjs:9` | fixed | "the KIS request limit was reached" / "the check with KIS expired before it was sent". A review follows after `retryAt` |
| `ORDER_UNCERTAIN` | O (but the review fails) | Placement reply unclear | `:233` | — | "KIS's reply was unclear, so it is not confirmed" |
| `BROKER_ORDER_MISMATCH` | O (but the review fails) | Linking an unclear order to a KIS order that differs | `:574` | — | "KIS reported a different order" |
| `KIS_NOT_CONNECTED`, `BROKER_UNAVAILABLE`, `AUTH_FAILED`, `REQUEST_FAILED`, `INVALID_RESPONSE`, `INCOMPLETE_BALANCE`, `US_BALANCE_INVALID_RESPONSE` | S | KIS not connected, not answering, or a reply the app cannot read | `:23`; `kis-service.cjs:23,43,72`; clients | — | each has a sentence (`activity-today.cjs:24-33`) |
| `US_REQUEST_FAILED` and other `US_*` stage codes | **neither set → unknown** | A U.S. read failed for a reason not on the public list | `us-errors.cjs:7-8` | — | fails the review as an unknown error; KIS failures are named "KIS {code} on {request}" (`automation.cjs:868`) |
| `STALE_DECISION`, `AUTO_TRADING_STOPPED`, `SEVERAL_OPEN_OFF`, `BATCH_LIMIT` | S | Checked before each order of a batch | `automation.cjs:1082-1092` | — | "the account or saved settings changed during the review" etc. |
| `ORDER_NOT_OPEN`, `ORDER_TAKEN_OVER`, `TRACKING_STOPPED` | S | Revise/cancel of an order that is closed, taken over in KIS, or paused | `:505`, `:508` | — | sentences at `activity-today.cjs:35` |
| `NO_FUNDED_BALANCE`, `ACTIVATION_REQUIRED`, `INVALID_LIMITS`, `INVALID_LOSS_LIMIT` | S (the last is in neither set) | Switching trading on: no funds, wrong phrase, bad limits | `:32-34`; `loss-policy.cjs:1` | — | shown on the trading page; wording in `src/` not determined |

### 8.2 Holds (nothing is refused; the order waits or is not made)

| Hold | Condition | Where | Setting | What the user sees |
|---|---|---|---|---|
| Product approval | A leveraged/inverse buy with "automatic" off; an **unclassified** product | `exposure.cjs:78,83`; `approvalNow`; `holdForApproval` | leveraged "automatic"; none for unclassified | "Waiting for your approval" (`src/LiveTrading.tsx:79`); the reason is stored, not shown; expires after 120 s |
| Extended approval | U.S. pre/after-market + automatic | `:176` | fixed | same |
| Daily automatic-order cap | Opening orders at the cap | `automation.cjs:1178`, `:1513` | `maxAutoOrdersPerDay` | "Guardrail: the daily limit of N automatic orders is reached. Proposal awaits manual approval." |
| App `autoSubmit` off / market automatic off | — | `automation.cjs:1174`, `:1194` | Start / the switches | "… automatic execution is off. Proposal awaits manual approval." |
| Fired conditional without auto-submit | `conditionalAutoSubmit` off; while stopped, the switches record (§6.5) | `automation.cjs:1509-1513` | "Submit them automatically" | "Not executed: proposal … awaits your approval" |
| Conditional order under one open order at a time | Another app order open in its market, or an unclear one (several open orders off); running or stopped | `oneOpenWait`, `fireConditional` | "Several open orders" | the order stays armed, "another order in <market> is open" / "an earlier order in <market> is unclear", checked again every 30 s, before any order book is read (a sale whose shares are all in an open sale is still closed as not needed); 1.5.73 closed it as refused |
| Conditional Buy while stopped at the loss limit | Watched while stopped, response "stop", the limit reached in its market | `fireConditional` | loss limit + `lossAction` | the order stays armed: "the daily loss limit is reached" |
| Loss guardrails (not proposed at all) | 5.3 | `automation.cjs:1140-1143` | loss limit + `lossAction` | "Guardrail: new buys are blocked / restricted…" |
| Credit draft | Any credit decision | `automation.cjs:1146` | fixed | "Draft only: …" |
| Execution off | The market's trading is off | `automation.cjs:1148` | Start | "… trading session is off. Recommendation recorded…" |
| Market closed | — | `automation.cjs:1152` | — | "kept as a pending decision and reassessed when it opens" (`pending_decisions`) |
| Invalid or met restrictions | The AI's bound/stop time/cancel condition invalid or already met | `automation.cjs:1156-1159`, `:1242-1257` | — | "Execution withheld: …" |
| No order book | No usable book for a minute | `automation.cjs:1158`, `:1203` | — | "No usable order book … A review decides again." |
| Lot too small | A closing order above its free lot | `automation.cjs:1163-1165` | — | "Not proposed: …" |

In every hold that leaves a `Ready` proposal, the 120-second expiry applies: the user must approve within two minutes
of the proposal's creation or it reads "Not sent: it expired unapproved".

---

## 9. Recent decisions

### 9.1 Automatic U.S. buys

**Decided 2026-11-19** (`artifacts/reviews/2026-11-19-us-auto-buys/decision.md`; the user: "Yes"), **in 1.5.69.** The
block on automatic U.S. buys (spec R15, `INTEGRATED_MARGIN_AUTOMATION_BLOCKED` in `autoSubmit`, since 1.5.48) is
removed. The existing U.S. automatic switch, turned on by Start auto trading (`auto-launch.cjs`), governs buys and
sales alike. There is no separate setting, so automatic U.S. sales cannot be had without automatic U.S. buys.

- **The checks on a U.S. buy, automatic or manual:** KIS's buying power capped at real cash (R17,
  `buying-power.cjs`), then the shared ledger under the `unknown` regime (R3): Korean won cash at the rate plus 2%, together
  with Korean buys and unsettled U.S. buys. Dollar cash adds no ledger room. No regime is ever verified, and U6–U9 stay
  disabled. Pre- and after-market buys still wait for approval. A U.S. conditional entry goes through the same
  `autoSubmit`.
- **What the AI reads:** `automaticExecutionEnabled` per market (the one fact for whether orders go out), and on the
  U.S. account `buyingPower.wonRule {rule, roomUSD, asOf}` (3.13). The combined context's objective adds that every
  U.S. buy must also fit the won rule. The scout's accounts carry both, and its note (`opportunityNote`) names any
  market whose automatic switch is off. `automaticPurchases` and `AUTO_US_BUY_OFF` are gone.
- **What the user sees:**
  - The U.S. switch reads "Allow automatic … orders: buys and sales the AI decides are sent without asking you". When
    on, it reads "Automatic orders are on: buys and sales".
  - Under it: "U.S. buys are counted against your won cash. Limits: …", each U.S. limit as set or not set, with More.
  - Start adds "U.S.: buys and sales are sent automatically, each counted against your won cash; limits: …".
- **Old records:** `INTEGRATED_MARGIN_AUTOMATION_BLOCKED` stays in ORDER and reads "automatic U.S. purchases were off
  then (integrated margin not verified)".

### 9.2 Committed in `9c89338` and its parents (confirmed in the code)

- A single order refused with an ORDER code completes the review as "Not sent" (`automation.cjs:839-847`).
- A purchase refused before KIS ends `Rejected` with its code at once, and its linked stop closes (`endUnsent`).
- U.S. order refusals keep their codes (`us-errors.cjs:5-7`); every ORDER and STOP code has words
  (`activity-today.cjs`).
- Every failed KIS request is recorded (`kis_failures`).
- `sentBy` and `madeBy` on the order record.

### 9.3 Open items stated as current behaviour

From the audit, each confirmed above unless marked:

1. A cancelled or expired buy's unfilled amount stays committed for good (4.1).
2. Anything held for approval expires 120 s after it was made (3.6).
3. An unclassified product is held, and why is not shown (5.1).
4. Korean credit paths cannot place orders although their switches can be on (5.2).
5. U.S. leveraged funds are not bought by the AI, by instruction (audit, not re-read).
6. With the default `conditionalAutoSubmit:false`, a fired stop is a two-minute proposal, not an order (6.1).
7. `FUNDING_OVERCOMMITTED` never clears (4.1).
8. Daily turnover counts cancelled orders at full notional (`live-engine.cjs:145`).
9. The model is not told the fixed constants of 5.6, `lossAction`, or the daily order count (3.13).

---

## 10. Database tables this part owns

All are created with `CREATE TABLE IF NOT EXISTS` by the module named; most hold one JSON `payload` per row.

| Table | Created in | Holds |
|---|---|---|
| `live_policy` | `live-engine.cjs:19` | Per account+market: limits and the day's loss basis |
| `live_intents` | `live-engine.cjs:19` | Every app order (proposal to final), both markets |
| `broker_orders` | `live-engine.cjs:19` | Every order KIS lists for the account per day, whoever placed it |
| `funding_commitments` | `funding-ledger.cjs:30` | One commitment per buy |
| `funding_events` | `funding-ledger.cjs:30` | History of commitment changes and each admission's check (need, have, rate) |
| `funding_meta` | `funding-ledger.cjs:30` | `bootstrapped` marker |
| `funding_releases` | `funding-ledger.cjs:34-36` | Append-only (triggers refuse update/delete): what settled buys released |
| `exposure_policy` | `exposure.cjs:34` | Leveraged / margin / short settings per account |
| `product_overrides` | `exposure.cjs:34` | The user's product classification per symbol |
| `guardrail_events` | `guardrails.cjs:8` | Guardrail trips |
| `review_failures` | `guardrails.cjs:8` | Failed reviews per day |
| `auto_order_slots` | `guardrails.cjs:8` | One slot per automatic send (reserved / used / released) |
| `conditional_orders` | `agent-desk.cjs:35` | Conditional orders, with any trail |
| `plan_stop_failures` | `agent-desk.cjs:35` | Plan stops that could not be armed |
| `agent_triggers`, `agent_notes`, `agent_note_history` | `agent-desk.cjs:35` | Review triggers and notes (same module; they never trade) |
| `kis_failures` | `main.cjs:261` | The last 200 failed KIS requests |
| `kr_calendar` | `main.cjs:85` | KIS's Korean holiday calendar |
| `broker_balances`, `broker_capacity` | `broker-raw.cjs:19,42` | KIS's own figures; its orderable answer at each order check (30 days / 3,000 rows) |
| `settlement_funding` | `integrated-settlement.cjs:33` | Last U.S. reading's unsettled/won-funded amounts per account |
| `funding_transfers` | `funding-transfers.cjs:79` | The won part of U.S. buys booked as transfers (shared with the valuation part) |
| `inflight_settlement` | `valuation.cjs:238` | U.S. fills in flight (owned by the valuation part; listed because its close releases ledger commitments) |
| `settlement_events`, `settlement_evidence`, `settlement_allocations`, `settlement_k_groups` | `settlement-evidence.cjs:34-39` | The settlement evidence ledger (valuation part) |
| `settlement_baselines` | `settlement-baseline.cjs:28` | Tracker snapshot per U.S. day's loss baseline |
| `paper_account`, `paper_loss_policy`, `paper_caps`, `paper_proposals`, `paper_orders`, `paper_fills` | `paper-engine.cjs:10-15` | The practice account |
| `pending_decisions` | `pending-decisions.cjs:11` | Decisions kept for a closed market (read by `placeOrder`; internals not read) |

In memory only (lost at restart): each engine's `enabled`/`autoEnabled`, `reconcileHealth`, `riskBalance`; the
worker's tickets; the service's queue, cooldown and last-200 failures list; the trailing-stop two-quote memory
(`trailMemory`).

---

## 11. Not determined

1. How often the U.S. balance and quotes are refreshed (the timer around `automation.refreshUS`).
2. Whether any screen lets the user cancel or revise an open app order (no `live:revise`/`live:cancel` handler in
   `main.cjs:708-717`; the rest of `main.cjs` and `preload.cjs` were not searched for one).
3. Whether `Cancellation uncertain` is ever written by code outside `electron/` or by an older version; nothing in
   `electron/` assigns it.
4. The exact words each refusal code gets on the user's own order ticket (`src/`), and all screen text for limits,
   switches and the Short & leverage page — only `src/Guardrails.tsx` was read in full.
5. The review-instruction sentences cited by the audit (`review-instructions.cjs:8`, `:116`, `:192`): not re-read.
6. The internal rules of `valuation.cjs` (`InFlight`), `settlement-evidence.cjs`, `settlement-baseline.cjs` and
   `funding-transfers.cjs` beyond their header comments.
7. How the security master is loaded and how often a U.S. symbol is missing from it (decides how often the
   "unclassified" hold fires).
8. Whether the 6-hourly Korean calendar refresh interval is as the comment says (the timer was not read).
9. What `previousReview.sent/notPlaced` contains (built in `automation.cjs` near `:608`; not read).
10. `pending-decisions.cjs`, `review-orders.cjs`, `size-retry.cjs`, `trading-costs.cjs` cost estimation: used by the
    order path, not read.
11. The user's live settings and database state: taken from the audit (planner's reading of 2026-11-19 08:10 KST), not
    read by me.
12. Whether the unit of `maxOrderKRW` / `maxDailyTurnoverKRW` for the U.S. engine is shown to the user as dollars
    (the engine compares them with a dollar notional).

## The KIS sign-in ended early (the token fix, 2026-11-24)

Found in live use: every KIS request failed with EGW00123 for over an hour, until the app's own clock renewed the token.

- On a reply with `msg_cd` EGW00123 (expired) or EGW00121 (invalid), on any path but the token request, the client
  (`kis-client.cjs` `request`, `renewToken`; the code with HTTP 200 too) expires the token and signs in again through
  `authenticate`, which is single-flight for every sign-in (the first, the natural 24-hour expiry and a renewal) and keeps
  one token request a minute, counted from when a token request leaves (a failed one too); it requests one new token, never within a minute of the
  last token request (it waits out the minute once); requests that meet the dead token together share that renewal.
  The old one-retry with the same token is skipped for these codes.
- A GET is retried once with the new token. An order, revision or cancellation, in Korea and the U.S., is thrown at once (the renewal runs on) `TOKEN_EXPIRED` (not sent: the
  gateway refused it) and never repeated by the client.
- `TOKEN_EXPIRED` is a passing refusal: an order is recorded not sent (`notSentCause` `token-expired`) and a review is
  asked to decide again; a revision or cancellation changes nothing at KIS; a conditional order (a stop included) stays
  armed and is checked again in a minute, never counted towards the three-attempts close (one Activity line per
  episode). It is in the ORDER class: the rest of a batch goes on.
- Before such an order is sent again, its send reads KIS's open orders, as every send does; an open order for the stock
  that the app does not know stops it (`openGuard`: Korea in `kis-client` preparation, the U.S. in `kis-overseas` `prepare`).
- No send waits for a sign-in: an order, revision or cancellation, and its preparation's reads, run as a send (`SEND`);
  a sign-in that would have to wait (one running, or the minute not over) or a token KIS has just ended refuses it at once
  as `TOKEN_EXPIRED`, and the sign-in runs on. The minute is per app key: across every client in a process (Reconnect
  and an account switch build new ones) and, through `kis-token-clock.json` in the app's data folder, across the KIS
  broker and market-calendar workers. The file holds only a keyed hash of the key (HMAC-SHA-256, cut to 16 hex), keyed
  by a random value made once per install and kept beside it (`kis-token-clock.json.secret`). The value is read from
  that file at every use; a new one is written to a temp file and linked into place only where no file is (an invalid
  file is replaced), then the file is read again, so every worker ends on the file's value. Only when the file cannot
  be read is a random value for the process used. A waiting connect says "KIS allows one sign-in a minute; connecting
  in N s". The provider worker holds no KIS client.
- A stored time in the future (the file a day ahead, or the PC's clock set back) counts as now: a sign-in never waits
  more than a minute. The same holds for the request spacing (at most its own length) and a request-limit pause (at
  most its five minutes).
- A preparation refused `TOKEN_EXPIRED` (before anything was sent) is recorded like a refusal at the order request: not
  sent (`notSentCause` `token-expired`), so a stop stays armed and is checked again in a minute however often it is
  refused; it keeps no resend check (nothing reached KIS).
- After an order refused this way, before another order of that stock and side is sent, the preparation's read of
  today's KIS orders is checked (`tokenResendCheck`): an order the app does not know, placed since the attempt (a
  minute's margin) or with no time, whatever its status (open, filled, cancelled), refuses the send
  (`RECONCILIATION_REQUIRED`) and the refused order becomes Uncertain for you to link. With none, the attempt is cleared.
- The way out of an Uncertain order is always the user's: "It is this KIS order" (the existing link) or "KIS never took
  it" (`automation.markNotTaken` → the engine's `markNotTaken`, `live:not-taken` / `us:not-taken`, phrase `KIS NEVER
  TOOK IT`, only for an Uncertain order, refused `KIS_ORDER_BUSY` while a send, revision or cancellation is in flight),
  which records it not sent (`notSentCause` `user-confirmed-not-taken`): its funds are released, the orders it held are
  free and the app may send it again. The screen asks first, with what KIS listed when the order became Uncertain (the
  engine keeps the rows as `kisCandidates`: side, quantity, stock, status, time; up to three shown, "KIS shows: Buy 1
  990010, filled, 14:02", a row showing only the fields it has; "KIS showed no order like it." for an empty list after
  a real read; "The app has not checked KIS for this order. Look in KIS before you confirm." when there is no list, as
  for an order made Uncertain by an unclear reply, or a record of ids only), then "Only if you checked in KIS that it has no such
  order. The app then counts it as not sent and may send it again." While any is Uncertain, Home's Needs you says
  "Korean (U.S.) orders are held: an order's state at KIS is unknown", or "… orders of 990010 are held …" with several
  orders open (only that stock's orders wait), with Open to its tab (`uncertainHold`).
- A conditional order (a stop, a cover stop, any armed order) that sent the order marked not taken is armed again, as
  after a not-sent refusal: its tries not counted, one Activity line ("Conditional order · armed again"); one past its
  expiry is closed as expired. When the unclear reply had stopped the market's trading (one open order at a time:
  `enabled` off, the permit to send while stopped revoked) and no permit holds after it, the order waits armed and
  nothing is sent until you press Start; the app never restarts trading. The confirmation's message, the order's
  waiting words and Home's Needs you ("Stop for 990010 armed again: nothing is sent until you press Start") say so
  (`notTakenHeld`). With orders watched while stopped, the permit is granted again once nothing is unclear: the order
  is armed and still watched and may be sent before Start, as that setting says; the words then say so ("watched while
  auto trading is stopped") and never "nothing is sent". The line shown before the confirmation says what will hold
  after it, decided in the main process by that same rule, not from the present permit (which the unclear reply
  revoked): `automation.notTakenOutlook(market)`, in the engine's state as `notTakenOutlook` while an order is
  Uncertain — `running` (no line), `watched` (the setting on for this account, in scope, no other unclear order:
  "Korean (U.S.) auto trading is stopped, but orders are watched while stopped: a stop armed again may be sent right
  away."), `halted` ("… a stop armed again sends nothing until you press Start."); when it cannot be decided, the "may
  be sent right away" line. Armed again, an order keeps everything it had: a cover stop
  its credit and trail (the lot's decision sees it armed, so no second cover stop is armed), a trailing stop its level.
- Home says when KIS has not answered for more than 3 minutes while orders are armed or auto trading runs (1-ui).
- Known limits (accepted): with the PC's clock set forward, two sign-in requests can leave inside a real minute (KIS
  refuses the second; the app tries again after the minute). When the app's data folder cannot be written, the
  minute is not shared between the KIS broker and market-calendar workers (each keeps its own).

## Phone control (1.6.0)
Stage P1, the command core (`electron/phone-core.cjs` `PhoneCore`, no network; artifacts/reviews/2026-11-25-phone-control):
- Seven commands: `status`, `stop`, `stopall`, `start`, `orders`, `link` (options `order`, `number`), `nottaken`
  (option `order`). `start`, `link` and `nottaken` need the PIN.
- `accept(interaction)` takes what the phone worker hands over (`id`, `type` 2 command / 3 component / 5 form submit,
  `applicationId`, `serverId`, `channelId`, `userId`, `command`, `options`, `customId`, `pin`) and returns `{act}`, a
  fixed sentence `{reply}`, or `{silent}`.
- Who: the application, server, channel and user ids must all equal the allowed ones; otherwise no answer.
- Once: each interaction id once (`phone_seen`, kept an hour, survives a restart).
- Age: Discord's time from the id's snowflake; more than 60 s old or more than 60 s ahead of the PC's clock is refused
  with its sentence; three such in a row set `clockSuspect` (said once on Home in a later stage).
- At most 10 commands a minute are acted on.
- Start: the slash command gives step `summary` with a nonce held 2 minutes (the main process attaches its launch
  token); the confirm button gives `ask-pin`; the form submit with the right PIN gives `run` with what was held.
  `link` and `nottaken` go straight to `ask-pin`. A nonce is used once.
- PIN: set on the desktop only, 6 to 12 digits, a salted scrypt hash (N 2^15, r 8, p 1, 64-byte key) in `phone_pin`;
  5 wrong entries lock every PIN command until the desktop unlocks; a right PIN resets the count; Status and Stop work
  while locked. The PIN is compared and dropped: it is in no returned object, record or error.
- Record (`phone_commands`): the command name and the result only; never a PIN, a token, an id or anything typed.
- Stage P3 (Status, Stop, Stop everything; `electron/phone-commands.cjs`, wired in `main.cjs` behind the Phone control
  switch, `config.phoneControl`, off by default):
  - The switch: the service and the phone worker run only while it is on and a provider file is remembered; it is
    checked at start and after every settings save, and turning it off stops the worker at once. With it off nothing
    connects to Discord and no phone command can run.
  - Status (`statusText`): running or stopped (`autoTradingRuns`), the scope and whether the account is live or mock;
    the account value only with "Show amounts in snapshots" on (`config.phoneAmounts`; the combined value, else
    Korea's), followed by "KIS is still updating recent trades, so this value may be off for now." only while it is
    built on a provisional KIS reading; the last review (`lastRun`) and the next (`nextReviewAt`, "not while stopped" when stopped); the armed
    orders and whether they are watched (running: watched; stopped: `auto-launch.cjs watchedWords` while kept working,
    else "not watched until you start auto trading"); orders waiting for approval (status Ready and still inside their approval time, as Home counts them; an
    expired proposal stays Ready in the record but is not counted, found in live use) and with a lost KIS
    reply (Uncertain); provider waits (`providerWaitState`).
  - Stop calls `auto-launch.cjs stop(automation)` and Stop everything `automation.stopEverything()`, the desktop
    buttons' functions; the reply is their own sentence. As with the buttons: a Start in progress is cancelled (the
    launch generation), auto trading and automatic sending are saved off and both engines stopped, so an order a review
    still running decides is not admitted (`live-engine.cjs admits`), except a conditional order under the
    keep-working-while-stopped permit (Stop) or none at all (Stop everything); orders already at KIS stay.
  - Activity: one line per command ("Phone command · <name>": "Status sent.", the stop sentence, "Asked for the PIN.",
    or the refusal sentence); a refusal that gets no answer at most once a minute ("Phone command refused"). No PIN,
    token or id.
  - `link` and `nottaken` answer "not active yet" at once until P5 (Start did until P4): no PIN form, no PIN counted, nothing held, also with no PIN set or the PIN locked.
  - Alerts: Stop and Stop everything from the phone raise one alert each through the app's own alert path ("Auto trading stopped from the phone.", "Everything stopped from the phone."), only when the desktop function carried it out (not after "Not stopped: …"); the alert id holds the command, the time and a counter. Status and refusals raise none.
  - Who may command is set once per worker launch (the first `keys-ok`); each launch starts with no command core, so a command before that report is ignored and a launch that never reports its keys accepts nothing; a later report changes nothing and is said once in Activity. The service follows the provider file: choosing or reconnecting one restarts the worker with its keys (also when the import fails), forgetting it stops the worker.
  - Status: each line is read on its own, so a failing getter drops that line, never the reply; a value that could not be read says so ("Auto trading: not known.", "Armed orders: not known.") and with nothing read the reply is "Status could not be read."; the Activity title uses one of the seven command names or "unknown". The Phone control switch is left out of the start token and of the keep-alive's stamp.
- Stage P4 (Start from the phone; `phone-commands.cjs startSummary` and the executor's `start`):
  - `/start` (PIN set and not locked, else the core's sentence) answers with what Start would start: the account label
    as the desktop shows it (`launchState` label), the trading model, how orders go out (paper: nothing to KIS; else
    buys and sales sent to KIS automatically), orders per review when above 1, short selling for a scope with Korea
    (always on or off; on: automatic, a short the AI decides is sent by itself, or propose only, each waits for
    approval; and the cap in percent of net assets), margin buying and leveraged and inverse ETFs when on (in the
    Short and leverage card's words, "automatic" or "propose only", with their caps), conditional orders when on (a hit armed order submitted
    automatically, or a proposal that waits for approval), each market's saved limits (Korea in won; the U.S. in the
    Start message's words: sent automatically, counted against won cash, limits in dollars; with "Show amounts in
    snapshots" off a money limit says only "set" or "not set") and how many armed orders become watched. A line that
    cannot be read says "not known" ("Korea: limits not known.", "Short selling: not known."), never a default.
    Already running or starting: "Auto trading is already running.", nothing held.
  - The launch token is taken with the summary and held with the 2-minute nonce, with the phone's own fingerprint
    beside it (`phoneFingerprint`: only what the user set, for each market in scope: the saved policy's limit fields,
    `live-engine.cjs LIMIT_FIELDS`, with `maxDailyLossKRW` only as a typed amount, since in percent mode it is figured
    from the day's baseline; and each section's user-set keys of the exposure policy, `exposure.cjs DEFAULT_POLICY`. The
    running values, day, baseline, valuation and day peak, are left out, so a new high or the day's rollover never
    refuses a Start. The desktop token is unchanged). The button marks the held Start confirmed and
    opens the PIN form; a PIN form for a Start not confirmed is "expired" and checks no PIN. The PIN compares the
    fingerprint (a change, or one that cannot be read: "Settings or account changed. Check the updated account label
    and try again.", nothing started), then runs `auto-launch.cjs start(automation, token)`, the function
    `runtime:start` calls, with the same token. Every refusal is start()'s own sentence (a review running, settings or
    the account changed, the loss-limit guardrail, no model, no key, no consent, the budget, no funded balance, an
    order in process, a launch cancelled). The Claude dry run is checked inside start(): its save of
    `{enabled:true, autoSubmit:true}` runs `claudeTradingRefusal` with saving, which refuses without a counted dry run
    ("Trading on Claude Opus 5.5 needs a dry run on this version first: …") and start() puts the engines back. Start
    does nothing besides start(), as the desktop handler.
  - One alert on a real start ("Auto trading started from the phone."), none on a refusal. At most once: a PIN form
    used twice finds nothing held; a second Start confirmed at once is refused by the token (the first changed the
    settings) or by the review guard; a worker restart drops the held Start (each launch has a new core).
- Stage P5 (lost order replies; `phone-commands.cjs`):
  - `/orders` lists every order in status Uncertain of the Korean and the U.S. engine: the app's short order id (the
    first 8 characters of its id; the full id beside it when two share it), market, side, quantity, stock, limit price
    and the time it was sent (KST; New York for the U.S.), with the renderer's lines on what KIS showed and whether a
    stop armed again would be sent (`src/not-taken.mjs`, copied for the main process and tested equal). Quantities and
    prices are shown whatever "Show amounts in snapshots" says: they are what identifies the order in KIS. A market
    whose orders cannot be read says so.
  - A reply that can grow (/orders, Status, the Start summary) is built to fit the worker's 1,900 characters, never
    cut silently: its first and closing lines stay, then as many whole orders or lines as fit, then "and N more; see
    the PC.".
  - `/link order number` and `/nottaken order`: the typed id must equal one order's short id or full id (case aside);
    anything else, or two orders sharing it, is said at once and costs no PIN entry. Only an order still Uncertain (the
    desktop's link also takes a Submitting one; the phone does not). Like Start, two steps: a reply with the order's
    line, the renderer's evidence and outlook lines and, for `/nottaken`, the desktop dialog's warning ("Only if you
    checked in KIS that it has no such order…"), for `/link` the KIS number typed and what will be checked; a confirm
    button (a gate in the core: a PIN form before it is "expired" and checks no PIN); then the PIN. The order is held
    by its full id with the lines shown and read again at the run: no longer Uncertain refuses, and lines that differ
    refuse with "This order changed since it was shown. Send the command again." After the PIN they run what the
    desktop handlers run: the engine's `linkUncertain(id, number, 'LINK BROKER ORDER')`
    (`live:link`, `us:link`) and `automation.markNotTaken(market, id, 'KIS NEVER TOOK IT')` (`live:not-taken`,
    `us:not-taken`), and for Korea `refreshWatchRecord` after, as `liveAction` does. `linkUncertain` reads KIS's order
    inquiry for the order's day and then reconciles (order inquiries only); `markNotTaken` sends nothing to KIS. A
    link saved before a failed reconcile is said as linked. Refusals in plain words (KIS lists no order with that
    number that matches this one: the stock, side, quantity or price differ, or the number is not KIS's;
    no longer waiting on a lost reply; an order being processed; KIS not connected). One alert on success ("A lost
    order reply was linked to its KIS order from the phone.", "A lost order was counted as not sent from the phone."),
    none on a refusal; one order is handled by one command at a time; a confirmation is used once.
- Stage P6 (Engine settings → Alerts → Phone control; `src/PhoneControl.tsx`, `electron/phone-words.cjs`, `main.cjs`):
  - The switch: off by default; turning it on shows a confirmation before the save (`src/phone-guide.mjs`
    PHONE_CONFIRM: what the phone can and cannot do, the PIN, stock codes and order quantities and prices in replies,
    the five keys, that trading goes on if phone control fails; details behind More) and needs the PIN set: its Turn
    on button is disabled without one, and `runtime:configure` refuses `phoneControl: true` with PHONE_PIN_REQUIRED.
    Turning it off is at once.
  - The PIN: set and changed on this PC only (`phone:set-pin`: typed twice, 6 to 12 digits, else PIN_FORMAT or
    PIN_DIFFERENT; stored by the core's own `setPin` in `phone_pin`, which also clears a lock), unlocked with
    `phone:unlock`. Both authorize as the other handlers and take nothing else; an Activity line says that the PIN
    was set or unlocked, never the PIN. The window learns only `phone: {enabled, pin: {set, locked}, line}`; "set" and
    "locked" are kept in memory for 5 s (`phone-words.cjs pinCache`), dropped at once on set-pin, on unlock and after
    every PIN form the phone service checks (`onPinChange`), so a lock shows at the next state.
  - The connection line (`phoneLine`) from the switch, the PIN record, the provider file and the service's status:
    Off; set a PIN; choose the provider file; not set up (the key names missing or not valid, or the file unreadable);
    connecting; the connection lost and the wait; restarting; Discord gave an unexpected address; Discord refused the
    bot token (4004) or the connection (other codes); the command list refused (HTTP status); a reply refused (HTTP
    status); connected, with the last command's time or "no command received yet"; locked after 5 wrong PINs; the PC
    clock may be wrong (the core's clock flag). Tone 'action' for those the user must act on; Home shows one line
    ("Phone control: " and the sentence) only then.
  - The setup guide behind More (`PHONE_GUIDE`, ten steps, checked against Discord's documentation on 2026-11-26).
- Read-only views of the AI's work (after 1.6.1; the user, 2026-12-01: "A command that shows any trading agent's
  decision." and "A command that shows any scout run result."; no PIN). The allowed user only, ephemeral, nothing
  changes, no alert, built to fit (`fitReply`); Activity says only which view was sent, never the AI's text.
  - `/decisions`: the connected account's last 10 reviews, newest first (`automation.reviewHistory`, as the Journal):
    time (KST), trigger, action (held back and why, when the app held it), stock, quantity, "+N more" for further orders.
  - `/decision [n]` (1–50, default 1 = the latest): one review: the line above, the model, the order with its price from
    the engine's record of the review's order or proposal, the order's outcome or the execution note, why it was held
    back, then the explanation as stored, cut at whole sentences with "…continued on the PC.".
  - `/scouts`: the watched scope's last 5 scout plans (`scoutStore.recent`, as the Scout panel): time, focus, targets.
  - `/scout [n] [stock]` (1–30): one plan: time, focus, cash target, the summary (at most about 600 characters, whole
    sentences, then "…"), then one line per target (role, stock, name) as many as fit, then "and N more; see the PC.";
    with `stock` (a target's code exactly, case aside), that target in full: role, weight, the thesis (at most about
    1,000 characters, whole sentences), then the risks in what is left, cut at whole sentences.
  - A stored field is shown only when it is text (cut to a sane length), and an action only when it is the app's own
    (Buy, Sell, Hold), else "?"; anything else is left out, never printed as an object.
  - A number out of range: "Choose a number from 1 to 50: 1 is the latest." (30 for /scout); past the list: "There are
    only N to choose from."; a stock not in the run is said. These replies show quantities, prices and the AI's own
    reasoning whatever "Show amounts in snapshots" says (told to the user; also in the confirmation's More).
