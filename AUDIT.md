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

- **O1. Two separate data models.** The register keeps its own catalog and staff in `localStorage` (Coffee Maker Pro; Alex Mercer, David Chen, Elena Rostova). The server has a different set (Artisan Espresso Roast; Marcus Vance, Emily Watson). A register PIN only gets a server token if the same PIN exists on the server. The default admin `1234` does. The register should load products and staff from `/api/v1/products` and `/api/v1/auth/users` instead of seeding its own.
- **O2. Register-side security is advisory.** PINs, roles, discounts and the promo code list (`SAVE10`, …) live in browser JavaScript and `localStorage`, so anyone with devtools can change them. The server is now the line of defence, but it can only check what it is sent. Move promo codes and PIN checks to the server.
- **O3. The Tailwind Play CDN** (`cdn.tailwindcss.com`) is not meant for production. It runs a compiler in the browser and is loaded with no integrity check. Build the CSS ahead of time.
- **O4. Demo credentials** (`1234`, `password123`) still seed new installs. Force a change on first login.
- **O5. The token sits in `sessionStorage`**, so an XSS bug would expose it. That is acceptable now that the known XSS is fixed; a stricter Content-Security-Policy is the next step once the Tailwind CDN is gone.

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
