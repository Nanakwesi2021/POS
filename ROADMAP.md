# OmniPOS feature roadmap

This compares the commercial POS checklist with what OmniPOS does. Status:
**Have** = built and tested, **Partial** = some of it, **Missing** = not built.
Round 3 built the customer, gift card, purchasing and back-office features. Round 4 (below each table) added multi-store hosting, branches, variants, M-Pesa, the online store API, the assistant and receipt printing. Round 5 added the setup screens for sizes and colours, bundles, price breaks and customer groups. Round 6 was a security audit with speed and MVP checks (see `AUDIT.md`). `server/test.js`: 77/77 pass.

## Core POS

| # | Feature | Status before round 3 | Round 3 (built) |
| --- | --- | --- | --- |
| 1 | Barcode scanning and product search | **Have.** Search by name, SKU or barcode; keyboard-wedge scanners work. | |
| 2 | Product variants, bundles, tiered pricing | **Missing.** | **Round 4:** sizes/colours as their own SKUs with a picker at the till; bundles priced as one with stock from the parts; quantity price breaks and customer-group prices (lowest wins, same rule on register and server) |
| 3 | Discounts, promotions, tax | **Have.** Server-side promo codes, discount cap, one store tax rate. | |
| 4 | Cash, card, Mobile Money, QR | **Partial.** Methods are recorded; card and Mobile Money are typed in, not confirmed. No QR. | Adds QR as a method, and gift card, store credit, loyalty points and on-account tenders |
| 5 | Split and partial payments | **Partial.** Split payments only. | Adds deposits (layaway): take part now, collect the rest later |
| 6 | Provider-confirmed payment status | **Missing.** Needs a processor account (Stripe, M-Pesa Daraja, Flutterwave). | **Round 4:** M-Pesa STK push. The customer's phone gets a prompt; the sale only completes once Safaricom confirms the amount. Cards are still typed in. |
| 7 | Offline checkout and sync | **Have.** | |
| 8 | Printed, digital, WhatsApp receipts | **Partial.** Printed only. | Adds WhatsApp and email receipts (share links, no paid API) |
| 9 | Returns, exchanges, refunds, voids | **Partial.** Returns and refunds. | Adds voids and exchanges |

## Inventory and purchasing

| # | Feature | Status before round 3 | Round 3 (built) |
| --- | --- | --- | --- |
| 10 | Real-time multi-branch inventory | **Missing.** One store. | **Round 4:** stock per branch; each register sells from its shift's branch; stock-by-branch matrix |
| 11 | Transfers, counts, adjustments | **Partial.** Adjustments with reasons. | Adds stock counts. **Round 4:** transfers between branches (sent, in transit, received or cancelled; batches travel with the stock) |
| 12 | Low-stock and expiry alerts | **Partial.** Low stock only. | Adds expiry dates and expiry alerts |
| 13 | Batch, lot, serial tracking | **Missing.** | Adds batch/lot numbers with expiry on goods received |
| 14 | Suppliers, purchase orders, receiving | **Missing.** | Builds all three |
| 15 | Forecasting and reorder suggestions | **Missing.** | Adds reorder suggestions from sales speed |
| 16 | Online and in-store inventory sync | **Missing.** Needs an online store. | **Round 4:** API keys for your website: catalog with stock per branch, orders in, signed stock webhooks out |
| 17 | Click-and-collect, ship from another branch | **Missing.** Needs branches and an online store. | **Round 4:** website orders reserve stock at a branch; the store marks them ready, takes any balance, hands over or ships; cancelling restocks |

## Business controls and reporting

| # | Feature | Status before round 3 | Round 3 (built) |
| --- | --- | --- | --- |
| 18 | Shifts, cash drawer, till closing | **Have.** | |
| 19 | Sales, payment, payout reconciliation | **Partial.** Cash variance on the Z report. Provider reconciliation needs #6. | **Round 4:** takings by method against M-Pesa confirmations; lists money received with no sale and mobile sales with no confirmation |
| 20 | Permissions, approvals, audit logs | **Have.** | |
| 21 | Sales, margin, branch dashboards | **Partial.** Sales and margin; no branches. | **Round 4:** summary by branch and per-branch low stock |
| 22 | Alerts for unusual refunds, discounts, adjustments | **Missing.** | Builds it |
| 23 | Accounting integration and exports | **Missing.** | Adds CSV exports (sales, refunds, stock, customers). Direct QuickBooks/Xero links later. |
| 24 | AI assistant | **Missing.** Needs an API key. | **Round 4:** "Ask about the business" for managers, answered by Claude from the store's own figures (no customer details sent). Needs `npm install @anthropic-ai/sdk` and `ANTHROPIC_API_KEY` on the server. |

## Customers

| # | Feature | Status before round 3 | Round 3 (built) |
| --- | --- | --- | --- |
| 25 | Customer profiles and purchase history | **Partial.** Browser only. | Moves customers to the server with purchase history |
| 26 | Loyalty points, gift cards, store credit | **Missing.** Gift card was only a label. | Builds all three with real balances |
| 27 | Buy on credit and repayments | **Missing.** | Builds credit accounts with limits and repayments |

## Industry modules (optional)

| # | Feature | Status |
| --- | --- | --- |
| 28 | Restaurants | **Missing.** Later, on request. |
| 29 | Supermarkets: scales, price-by-weight barcodes | **Missing.** Later, on request. |
| 30 | Salons | **Missing.** Later, on request. |

## Where round 3 lives in the register

- **Customer on the sale**: the customer button opens a server search with an Add form. Points show next to the name.
- **Gift card, credit, points…** in Payment: mix any tenders, enter a gift card number, or tick "Take a deposit" for layaway.
- **Find a sale**: refund (also to store credit or a gift card), exchange, void, take the rest of a deposit, send the receipt.
- **Receipt**: "Send by WhatsApp / email" opens a WhatsApp chat or an email draft with the receipt text.
- **Customers tab**: server records. Details shows purchases, the points and credit history, repayments, and (for managers) the credit limit and store credit.
- **Gift cards**: sell a card (the number is shown once) or check a balance.
- **Back office** (managers): alerts, reorder, purchase orders and receiving, suppliers, stock count, CSV exports.

## Where round 4 lives

- **Operator console** (`platform.html`): the people who host OmniPOS sign in, see every store with its plan, billing and usage, create stores (with a one-time admin PIN), change plans, suspend, and record subscription payments.
- **Lock screen**: the register's store code ("Set store code"), PINs of 4 to 8 digits with an OK key and keyboard entry.
- **Shift & cash drawer**: choose the branch when opening a shift if the store has several.
- **Products**: items with sizes or colours open a picker.
- **Payment → Mobile Money**: sends an M-Pesa prompt when M-Pesa is set up.
- **Online orders** (menu): the website's orders for this branch, with Mark ready, Take payment, Handed over, Shipped and Cancel.
- **Ask about the business** (managers).
- **Receipt printer** (menu): connect a USB, serial or Bluetooth ESC/POS printer, auto-print, open the drawer on cash sales. Opening the drawer without a sale is recorded in the audit log. Print on the receipt works with any printer the computer knows.
- **Back office**: Branches & transfers, Reconciliation; for admins also M-Pesa and Website (API keys, webhook).

## Where round 5 lives

- **Inventory → Sizes & prices** (managers): add or remove sizes and colours, quantity price breaks and customer-group prices. Prices saved on the main product apply to all its sizes.
- **Inventory → New bundle**, and **Contents & prices** on an existing bundle.
- **Customers → Details → Price group** (managers).

## Still open

- #28–30 industry modules (restaurants, scales, salons): on request.
- Card terminal integration and fiscal receipts (eTIMS): see AUDIT.md, "Still needed before real trading".
- ~~A real database.~~ Done 2026-12-23: PostgreSQL. A sale takes 24 ms with 100,000 past sales (was 646 ms), and shops don't hold each other up. See AUDIT.md, round 7.
