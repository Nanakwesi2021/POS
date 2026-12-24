# OmniPOS audit — 2026-12-11

Scope: `server/` (Node backend), `hybrid_cloud_pos_system/index.html` (register app), `sw.js`.
Status key: **Fixed** = changed and verified; **Open** = still needs work.

## Critical

| # | Finding | Status |
|---|---------|--------|
| C1 | **No authentication on any API route.** Anyone who could reach port 3000 could create orders, rewrite prices and stock (`PUT /products/bulk`), read every order, list staff, and write fake audit entries. | **Fixed.** Every route except `/health` and login needs a signed token. Bulk edits and order history need Manager; the staff list needs Admin. |
| C2 | **Forgeable tokens.** The "JWT" was unsigned base64 JSON, so anyone could mint an Admin token. | **Fixed.** HMAC-SHA256 signed tokens with a 12-hour expiry. The secret comes from `OMNIPOS_TOKEN_SECRET` or a generated `server/data/.token-secret`. |
| C3 | **Plaintext PINs and passwords** in `pos_database.json`, and that file was **committed to git**. | **Fixed.** Credentials are hashed with scrypt; old files are migrated automatically on load. The file is no longer tracked (`server/data/` is ignored). It is still in git history, so treat the demo PINs as public. |
| C4 | **Hard-coded master PIN "1234"** in the register: it unlocked Admin in the role switcher and supervisor override, even after the terminal PIN was changed. | **Fixed.** Removed. Only an active staff member's PIN or the configured terminal PIN works. |
| C5 | **Every staff PIN shown on screen** in the role switcher, plus "Default: 1234 / 5678" and "Demo Supervisor PIN: 1234" hints. | **Fixed.** No PINs are shown. The new-staff PIN field is masked and has no default. |
| C6 | **Server crash from one bad request.** A `null` entry in a sync batch threw an uncaught exception and took the whole backend down. | **Fixed.** Inputs are validated, every handler runs inside a try/catch, and bad records are reported back instead of crashing the server. |
| C7 | **The test suite deleted the real database** (`npm test` removed `server/data/pos_database.json`). It also used `console.assert`, which never fails, so it always reported success. | **Fixed.** Tests use a temporary directory and real assertions. They now cover 14 security and behaviour checks. |

## High

| # | Finding | Status |
|---|---------|--------|
| H1 | **Stored XSS.** Toasts, the system log, receipts, sync history and image `src` attributes put product, customer and barcode text into `innerHTML` without escaping. A product named `<img onerror=…>`, or a scanned barcode, could run script and read the PINs from `localStorage`. | **Fixed.** Every one of those spots is escaped. Verified in the browser. |
| H2 | **Offline sales lost.** Sales made offline were never added to the queue, so the sync sent the wrong records. The pending count was then reset to 0 whether or not the server accepted them. | **Fixed.** Every sale is stored with a `synced` flag and is cleared only when the server confirms it. Rejected sales stay queued. Verified end to end. |
| H3 | **Transaction ID collisions.** IDs were a random 5-digit number. Two registers could pick the same one, and the server's duplicate check would silently drop the second sale. | **Fixed.** IDs are now 10 random hex characters on the register; the server uses a UUID when none is sent. |
| H4 | **Online sale failures ignored.** If `POST /orders` failed, the sale was still marked as synced. | **Fixed.** A failed sale is queued for the next sync. |
| H5 | **No brute-force limit** on 4-digit PIN login or supervisor checks. | **Fixed.** 5 failures per minute locks that client out for 5 minutes. |
| H6 | **Supervisor role check bypass.** `requiredRole` was only checked for "Administrator", so a Cashier PIN passed any other check. | **Fixed.** Roles now rank Cashier < Manager < Admin. |
| H7 | **Prices and totals taken from the client without checks** (negative quantities, totals that don't add up). | **Partly fixed.** Quantities and amounts are type-checked, and `total` must equal subtotal − discount + tax. **Open:** the server doesn't re-price items, because the register and server catalogs are different (see O1). |
| H8 | **Stock taken off the wrong product.** The register and server number products differently, so matching by ID or name changed the wrong item's stock. | **Fixed.** Sales now carry the SKU, and the server matches by SKU first. |

## Medium

| # | Finding | Status |
|---|---------|--------|
| M1 | CORS `*` on every route. | **Fixed.** Only the origins in `OMNIPOS_ALLOWED_ORIGINS` are allowed (default `localhost:8080`). |
| M2 | No request size limit (memory exhaustion). | **Fixed.** 1 MB body cap; 200 transactions per sync batch. |
| M3 | Non-atomic database writes; a corrupt file was silently overwritten with seed data. | **Fixed.** Writes go to a temp file and are then renamed. A corrupt file is backed up and the server refuses to start rather than wiping data. |
| M4 | The audit log trusted `userId` from the request body. | **Fixed.** The actor comes from the token. |
| M5 | The realtime event stream was public and unlimited. | **Fixed.** Needs a token; at most 100 clients. |
| M6 | The server listened on all network interfaces. | **Fixed.** Defaults to `127.0.0.1`; set `HOST` to expose it. |
| M7 | The service worker served the cached page first, so fixes only reached registers on the second load. It also intercepted API calls. | **Fixed.** Network-first for the page; API and cross-origin requests aren't touched. |
| M8 | No security headers. | **Fixed.** `nosniff`, `X-Frame-Options: DENY`, `no-referrer`, `no-store`. |

## Still open

- **O1. Two separate data models.** Fixed in round 2: the register loads its catalog, store settings and staff from the server.
- **O2. Register-side security is advisory.** Fixed in round 2: PINs, promo codes, prices and roles are checked on the server. The register only caches a PBKDF2 hash of each PIN for offline sign-in.
- **O3. The Tailwind Play CDN.** Fixed in round 6: styles, fonts and icons are served from the register's own site.
- **O4. Demo credentials.** Fixed in round 2: every seeded PIN must be changed at first sign-in.
- **O5. The token sits in `sessionStorage`.** Partly fixed in round 6: a Content-Security-Policy blocks scripts from other sites. It still allows inline scripts, because the register's main script is inline in `index.html`.

## Round 2: commercial features

Prompted by: what does a POS need before it can be used commercially?

### Built

| Area | What it does |
| --- | --- |
| Sign-in | Each person signs in with their own PIN. Seeded PINs (`1234`, `2468`, `5678`) must be changed at first sign-in. New PINs are 4 to 8 digits, unique, with no repeated digit or run like 1234. Five wrong tries lock the client for 5 minutes. |
| Auto-lock | The register starts locked and locks again after 1 to 30 idle minutes (Settings). Locking ends the server session. Escape can't close the lock screen. |
| Offline sign-in | Staff who signed in on this register before can unlock it offline. Only a salted PBKDF2 hash of each PIN is stored. |
| Shifts and cash drawer | Sales need an open shift. Open with a float, pay cash in and out (pay-outs need a manager), print an X report, and close with a counted amount. The Z report shows the variance. |
| Receipts | The server numbers receipts in sequence (R-000001) and refunds separately (RF-000001). Sales are idempotent on their transaction ID. |
| Server-side pricing | The server prices every sale from its catalog, tax rate and promo codes. A live sale with a changed price is refused. Offline sales are kept but flagged when the price differed. Discounts are capped at `maxDiscountPercent`. |
| Refunds | Look a sale up by receipt number and refund some or all lines. Refunds need a reason and a manager's approval, restock items on request, and can't exceed what was sold. Cash refunds come out of the open shift's drawer. |
| Stock control | Stock changes go through the server with a reason (received, count, damaged, theft, return, other) and are logged as movements. Inventory and bulk edits save to the server. |
| Staff management | Admins add staff, change roles, deactivate people and reset PINs on the server. Deactivating someone or changing their role signs them out at once. The last active admin can't be demoted. The register stores no PINs. |
| Reports | Managers see today's net sales, refunds, payment methods, top products, sales by staff, low stock, flagged offline sales, and whether the audit log is intact. |
| Audit log | Hash-chained, so editing or deleting an entry is detected (`GET /api/v1/audit/verify`). |

### Taken out

- The hard-coded admin profile (Sarah Jenkins forced in on every load), the role "unlock" button in Settings, and the editable profile ID, name, role and password.
- The local terminal PIN, `password123`, the client-side promo list and local PIN storage for staff.
- The register's own product and staff seeds. The server is the source.
- Design mockups moved out of the served folder into `design/`.
- The fake "Admin session active" notice in the notification panel.

### Still needed before real trading

These need a business decision, a supplier account or hardware, so they aren't built:

Updated after round 4. Struck items are done.

1. **Card payments.** "Card" still records a payment taken on a separate terminal. Integrating a processor (Stripe Terminal, Adyen, Pesapal) needs a merchant account. M-Pesa is now confirmed by Safaricom (round 4).
2. **Fiscal and tax compliance.** Kenya requires KRA eTIMS invoices for VAT-registered sellers. Needs KRA registration and an eTIMS integrator or OSCU/VSCU device; not built.
3. ~~Hardware.~~ Round 4: ESC/POS receipt printing over USB/serial (Chrome/Edge) with cash drawer kick. Keyboard-wedge scanners already worked.
4. ~~Customers on the server.~~ Done in round 3; this note was out of date.
5. ~~Database.~~ Done in round 7: PostgreSQL. Backups still need copying off the machine.
6. **HTTPS and hosting.** See "Hosting several stores" below.
7. ~~Tailwind build (O3) and a Content-Security-Policy (O5).~~ Done in round 6.

## Round 7: PostgreSQL (2026-12-23)

Store data moved from JSON files into PostgreSQL 16. Each kind of record has its own table: the whole record, plus the values it is looked up by.

- **All or nothing.** Each sale, refund, payment or approval is one transaction. If any part fails, none of it is kept. A sale sent twice is recorded once.
- **Shops don't wait for each other.** A change locks only its own shop. Reports and product lists don't wait for sales.
- **Nothing is dropped any more.** The old limits on audit entries, stock movements, alerts and payments are gone.
- **Shared between servers:** sign-in limits, used approvals and live updates are in the database.
- **Still counted per server:** the general request limit and the M-Pesa prompt limit. With several servers, each allows that much. Running several servers at once hasn't been tested.

### Speed

Measured on this Mac through the web address, waiting for the disk on every save; one store with 1,000 products.

| With 100,000 past sales | Before | Now |
| --- | --- | --- |
| One sale | 646 ms | 24 ms |
| Gift card sale | 1,638 ms | 23 ms |
| Refund | not measured | 25 ms |
| 30-day report | not measured | 0.17 s |
| All-time report | not measured | 1.9 s |
| Checking the whole audit log | not measured | 0.9 s |
| Server memory | 986 MB | 177 MB (422 MB after exporting every sale) |

- A sale takes the same time with 2,000 past sales as with 100,000. About 20 ms of it is this Mac's disk confirming the save.
- Flat out, 10 tills in 5 shops made 99 sales a second, each taking about 97 ms (slowest 246 ms). One shop with 2 tills made 38 a second.
- With one shop deliberately stuck for 3 seconds, the other four carried on at the same speed.

### How it was checked

- All 79 tests in `server/test.js` pass on PostgreSQL. The tests of file saving and file backups were replaced with ones for transactions, busy shops, single-use approvals, database backups and the import.
- A test shop with 839 sales plus refunds, voids, exchanges, deposits and gift cards was built with the old code. All 234 answers (reports, exports, shift reports, customer histories, searches) were the same from the new code.
- A copy of this computer's real shops imports with every record matching.
- With 100,000 sales, a backup took 5.6 s (19 MB). After a shop's sales were deleted, restoring it took 13.5 s and brought everything back.
- Not tested: a hosted PostgreSQL provider, or a power cut.

### Moving existing shops across

Needs PostgreSQL on the computer (`brew install postgresql@16`). Nothing else to set up.

1. Stop the server.
2. `npm run db:import -- --check` compares everything and keeps nothing.
3. `npm run db:import` copies the shops. The old files are only read, and stay where they are.
4. Start the server. It refuses to start if old files exist but haven't been imported.

Going back means running the previous version on the old files. Sales made after the move aren't in them.

### Backups

- The server saves the whole database to `server/data/backups/database/` when it starts and once a day, if anything changed, and keeps 14.
- `node server/manage.js backup` saves one now. `node server/manage.js restore <file>` goes back to one: stop the server first. It saves the current state before replacing it.
- Copy that folder to another machine, along with `server/data/.token-secret`, which unlocks the saved M-Pesa settings.
- With `DATABASE_URL`, use your provider's backups, or set `OMNIPOS_BACKUPS=1`.

## Round 6: deep audit, scale and MVP check (2026-12-23)

The first 12 were proved with a working attack before being fixed. Tests cover them all.

| # | Hole | Now |
| --- | --- | --- |
| 1 | A manager's two-minute approval worked as a full sign-in with their role. | Approvals only approve, work once, and only for the cashier who asked. |
| 2 | A cashier could find a manager's PIN by trying to change their own PIN to it. | Every change-PIN attempt counts towards a lockout. |
| 3 | Signing in as yourself reset the wrong-PIN count, so guessing never locked. | A success forgives nothing; repeat locks last longer, up to an hour. |
| 4 | Behind a proxy, one shop's wrong PINs locked out every shop. | `OMNIPOS_TRUST_PROXY` separates callers. |
| 5 | A cashier could create a gift card of any value "paid by card". | Card and QR need a manager; M-Pesa must be confirmed. Same for account repayments. |
| 6 | One item could be refunded twice in one request. | Quantities are added up across the request. |
| 7 | Goods bought on account could be refunded in cash while the debt stayed. | The unpaid part can only come off the account. |
| 8 | A cashier could write audit entries that looked like the server's, or flood out old ones. | Marked `REGISTER`, rate-limited. Since round 7 no entry is ever dropped. |
| 9 | A trade customer's phone number on the website gave anyone their prices. | Online orders use list prices. |
| 10 | Stock webhooks could be aimed at the server's private network. | Private addresses are refused when saved and when connecting; redirects aren't followed. |
| 11 | M-Pesa money that arrived after a cancel disappeared from the books. | Recorded as received, with an alert. |
| 12 | One offline sale with a bad date broke every report. | Kept with the sync time and flagged. |

Also fixed:

- **Lost sales:** closing the "Transaction Successful" window with Escape kept the old transaction id, so the next sale was taken for a repeat and never recorded. The register now starts fresh, and the server refuses a different sale under an old id.
- **Checkout off the screen:** the page grew with the menu, so on a short screen the Checkout button couldn't be reached.
- Live updates used the sign-in token in the web address; they now use a one-minute ticket. Cashiers no longer receive cost prices.
- The server won't start open to the network while a published starting PIN still works.
- Saves reach the disk before a sale is confirmed. A factory reset is refused while sales are unsynced.
- Removed pretend features: two maintenance buttons that did nothing, a "0 discrepancies found" check that checked nothing (now real), and made-up notifications (now real stock and sync alerts).

After changing classes in the register, run `npm run build:css` and raise the cache version in `sw.js`.

### Large scale: not ready at this point (fixed in round 7)

Measured on this computer, one store with 1,000 products. The server does nothing else, for any store, while it saves.

| Sales in the store | File | One sale before | One sale now | Gift card sale now | Memory |
| --- | --- | --- | --- | --- | --- |
| 1,000 | 2 MB | 28 ms | 17 ms | 45 ms | 158 MB |
| 10,000 | 17 MB | 194 ms | 105 ms | 288 ms | 408 MB |
| 50,000 | 58 MB | 686 ms | 348 ms | 955 ms | 645 MB |
| 100,000 | 101 MB | 1,023 ms | 646 ms | 1,638 ms | 986 MB |

Every sale rewrote the store's whole file, so it slowed as history grew, and only one server process could run.

### MVP

Checked in the register on a test store: sign-in, cash sale, refund, offline sale and sync, gift card with manager approval, alerts, and every menu screen. The rest is covered by `server/test.js`.

Still missing or unproven:

- KRA eTIMS invoices (needed for VAT-registered sellers in Kenya).
- Card payments are typed in, not confirmed by a processor.
- M-Pesa has only been tested against a stand-in, not Safaricom. The assistant hasn't been tried for real. The receipt printer and cash drawer have been tested against a simulated USB and serial printer, not a real one.
- Report days follow UTC, so a Kenyan shop's day starts at 3 am.
- A deposit sale can't be cancelled once its shift is closed.
- Alert limits (100) are far too low for shillings.

## Round 4: hosting several stores, and its controls

- **One server, many stores.** Every row in the database belongs to one store, and every query names the store. Tokens carry the store id, and every request reads only that store's data. Live updates (SSE) and approvals are limited to the same store; a manager PIN from one store can't approve in another.
- **Operators** (the people who host it) sign in to `platform.html` with an email and a 12+ character password (scrypt, throttled). They see counts and totals per store, never sales lines, customers or staff. Create one with `node server/manage.js add-operator you@example.com "Your name"` (password from `OMNIPOS_OPERATOR_PASSWORD` or a prompt). `node server/manage.js list-stores` lists stores. `node server/manage.js reset-pin <store code>` gives a locked-out admin a new one-time PIN; it works while the server runs, signs that admin out everywhere and is written to the shop's audit log.
- **PIN off, for setting up:** `node server/manage.js pin-off <store code>` lets registers on this computer open that shop as its admin without a PIN; `pin-on <store code>` ends it and those sessions. Anyone using the computer then has full access, and every action is recorded as that admin. It answers only requests made on this computer to a local address, needs the built-in database, and the server refuses to start with it on when `HOST`, `OMNIPOS_PUBLIC_URL` or `OMNIPOS_TRUST_PROXY` open it to others.
- **New stores** start empty with one admin and a random 6-digit PIN shown once, which must be changed at first sign-in.
- **Billing.** Stores are `trial`, `active`, `suspended` or `closed`, with a paid-until date and 7 days' grace. A suspended or expired store gets 402 on every request until the operator records a payment or reactivates it. Plans cap branches (Basic 1, Pro 3, Enterprise 50).
- **Self-serve signup** is off unless `OMNIPOS_ALLOW_SIGNUP=1`, and then throttled.
- **M-Pesa** credentials are encrypted at rest (AES-256-GCM) and never returned. Safaricom's callback URL carries a random per-payment secret, checked in constant time, and the amount must match or the payment fails and raises an alert. A confirmation can pay for one sale only.
- **Website API keys** look like `opk_<store>_<secret>`. Only a SHA-256 hash is stored, the key is shown once, and it reaches only the online routes. The website can't set prices: orders are priced from the catalog. Stock webhooks are signed with HMAC-SHA256.
- **Assistant** gets aggregates only (totals, products, stock, branches); no customer names or phone numbers. Managers only.
- **Lock screen** now takes 4 to 8 digit PINs. It used to send after 4 digits, so anyone with a longer PIN (allowed by the server) could not sign in.

### Hosting several stores

Set these on the server before going beyond localhost:

| Variable | What it is |
| --- | --- |
| `OMNIPOS_TOKEN_SECRET` | Long random secret for signing tokens and deriving the settings encryption key. Keep it stable: changing it signs everyone out and makes saved M-Pesa keys unreadable. |
| `OMNIPOS_ALLOWED_ORIGINS` | The register's web address(es), comma-separated. |
| `HOST` | `0.0.0.0` to accept outside connections (behind a TLS proxy). |
| `DATABASE_URL` | The PostgreSQL database, for hosting. Leave it unset on a single computer: the server then runs a private one itself. |
| `DATABASE_SSL` | `no-verify` if your provider's certificate can't be checked. Only on a private network. |
| `OMNIPOS_DB_CONNECTIONS` | Connections per server (default 20, plus 4). |
| `OMNIPOS_BACKUPS` | `1` to save daily backups when using `DATABASE_URL`; `0` to turn them off on a single computer. |
| `OMNIPOS_PG_BIN` | Folder with PostgreSQL's programs, if the server can't find them. |
| `OMNIPOS_DATA_DIR` | Where the private database, backups and the token secret live. |
| `OMNIPOS_PUBLIC_URL` | The server's public https address, for Safaricom's payment callbacks. |
| `OMNIPOS_ALLOW_SIGNUP` | `1` to let shops create trial stores themselves. |
| `OMNIPOS_WEBHOOK_DELAY_MS` | Batching delay for website stock webhooks (default 3000). |
| `OMNIPOS_MPESA_BASE_URL` | Only for testing against a fake Daraja server. |
| `OMNIPOS_TRUST_PROXY` | How many proxies sit in front (usually `1`). Without it every shop shares one sign-in limit. Leave it unset if there is no proxy. |
| `OMNIPOS_RATE_LIMIT` | Requests a minute allowed per address (default 1200, `0` = off). Raise it if many registers share one internet address. |
| `OMNIPOS_MAX_STREAMS` | Live-update connections allowed in total (default 2000; 100 per store). |
| `OMNIPOS_ALLOW_LOCAL_WEBHOOKS` | `1` only in development: lets webhooks go to this machine. |
| `ANTHROPIC_API_KEY` | For the assistant, after `npm install @anthropic-ai/sdk` in `server/`. |

Each register needs the store code once (lock screen → Set store code).

## Round 3: retail features and their controls

- Gift card numbers come from `crypto.randomInt`, are shown once, and are masked everywhere after (API, exports, logs). Balance checks are throttled like PIN attempts.
- Every balance (points, store credit, account, gift card) changes only through a ledger entry with who, when and why. Money moves run in a transaction that rolls back if any step fails.
- Voids and exchanges need manager approval. Voids are limited to the open shift, so a closed Z report never changes.
- Store credit adjustments and credit limits are manager-only. A sale on account cannot pass the limit.
- Alerts flag voids, large refunds and discounts, theft/damage and large adjustments, cash variances, price changes on offline sales, and anyone with too many refunds or voids in a day.
- CSV exports are manager-only, audited, and prefix cells that start with `=`, `+`, `-` or `@` so a spreadsheet won't run them as formulas.
- The register sends gift card, credit and deposit sales to the server before finishing them. A refused balance stops the sale instead of queueing it offline.

## Layout and "AI feel"

Applied the Impeccable rules (flat, hairline-first, small radii, no glow, glass or gradients, one accent that means something, short tracked labels, no emoji) to OmniPOS's own identity. I did not reskin it in Impeccable's brand (gold, lacquer, its wordmark).

- **Undefined design tokens (real bug).** `gap-gutter`, `p-container-padding`, `text-headline-lg` and others were used about 130 times but never defined. So product cards touched each other, dialogs had no padding, and headings fell back to body size. They are now defined.
- **Palette.** Replaced the stock Tailwind emerald/slate/purple with one pine accent, warm neutrals and an ink-blue secondary. The hard-coded `slate-*`, `emerald-*`, `purple-*` and similar classes now map to these.
- **Type.** Three fonts (Outfit, Plus Jakarta, JetBrains Mono) are now one family, IBM Plex Sans and Plex Mono. `font-black` became `font-semibold`.
- **Surfaces.** Radii shrank from 20–28px to 4–8px. Card shadows, glow, backdrop blur, glass cards, gradient logo tiles and the purple gradient banner are gone. So are the scale-on-press/hover effects and the bouncing success icon. Motion respects reduced-motion, and keyboard focus is always visible.
- **Emoji and decoration.** Removed 🔒 👑 📥 👁 🎉 and the ✓ marks from the permissions tables and messages.
- **Made-up data.** Removed "AWS Central Hub 99.98% uptime", "Starlink 242 Mbps", "14ms latency", "1,240 transactions", "checksum 0x7F2A" and the fake boot logs. Diagnostics now time a real request to the server.
- **Wording.** "Enterprise POS", "Cloud Vault", "Central Gateway", "Ledger" and "RBAC Matrix" are gone in favour of plain words ("Sync now", "Role permissions", "Switch user"). The promo-code placeholder no longer lists valid codes.
- **Layout.** Category filters get their own scrolling row instead of wrapping beside the heading. The duplicate profile card in the sidebar is gone, and the sidebar is narrower (320 → 256px).
