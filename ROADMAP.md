# OmniPOS feature roadmap

This compares the commercial POS checklist with what OmniPOS does. Status:
**Have** = built and tested, **Partial** = some of it, **Missing** = not built.
"Round 3" is what was built this round: tested in `server/test.js` (44/44 pass) and checked in the register.

## Core POS

| # | Feature | Status before round 3 | Round 3 (built) |
| --- | --- | --- | --- |
| 1 | Barcode scanning and product search | **Have.** Search by name, SKU or barcode; keyboard-wedge scanners work. | |
| 2 | Product variants, bundles, tiered pricing | **Missing.** | Next round |
| 3 | Discounts, promotions, tax | **Have.** Server-side promo codes, discount cap, one store tax rate. | |
| 4 | Cash, card, Mobile Money, QR | **Partial.** Methods are recorded; card and Mobile Money are typed in, not confirmed. No QR. | Adds QR as a method, and gift card, store credit, loyalty points and on-account tenders |
| 5 | Split and partial payments | **Partial.** Split payments only. | Adds deposits (layaway): take part now, collect the rest later |
| 6 | Provider-confirmed payment status | **Missing.** Needs a processor account (Stripe, M-Pesa Daraja, Flutterwave). | Later |
| 7 | Offline checkout and sync | **Have.** | |
| 8 | Printed, digital, WhatsApp receipts | **Partial.** Printed only. | Adds WhatsApp and email receipts (share links, no paid API) |
| 9 | Returns, exchanges, refunds, voids | **Partial.** Returns and refunds. | Adds voids and exchanges |

## Inventory and purchasing

| # | Feature | Status before round 3 | Round 3 (built) |
| --- | --- | --- | --- |
| 10 | Real-time multi-branch inventory | **Missing.** One store. | Next round |
| 11 | Transfers, counts, adjustments | **Partial.** Adjustments with reasons. | Adds stock counts. Transfers need branches (next round). |
| 12 | Low-stock and expiry alerts | **Partial.** Low stock only. | Adds expiry dates and expiry alerts |
| 13 | Batch, lot, serial tracking | **Missing.** | Adds batch/lot numbers with expiry on goods received |
| 14 | Suppliers, purchase orders, receiving | **Missing.** | Builds all three |
| 15 | Forecasting and reorder suggestions | **Missing.** | Adds reorder suggestions from sales speed |
| 16 | Online and in-store inventory sync | **Missing.** Needs an online store. | Later |
| 17 | Click-and-collect, ship from another branch | **Missing.** Needs branches and an online store. | Later |

## Business controls and reporting

| # | Feature | Status before round 3 | Round 3 (built) |
| --- | --- | --- | --- |
| 18 | Shifts, cash drawer, till closing | **Have.** | |
| 19 | Sales, payment, payout reconciliation | **Partial.** Cash variance on the Z report. Provider reconciliation needs #6. | Later |
| 20 | Permissions, approvals, audit logs | **Have.** | |
| 21 | Sales, margin, branch dashboards | **Partial.** Sales and margin; no branches. | |
| 22 | Alerts for unusual refunds, discounts, adjustments | **Missing.** | Builds it |
| 23 | Accounting integration and exports | **Missing.** | Adds CSV exports (sales, refunds, stock, customers). Direct QuickBooks/Xero links later. |
| 24 | AI assistant | **Missing.** Needs an API key. | Later |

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

## Next round

1. #2 variants (size/colour), bundles, tiered and customer-group prices.
2. #10, #11, #17 branches: stock per branch, transfers, click-and-collect.
3. #6, #19 one payment provider (M-Pesa Daraja or Stripe) with confirmed status and payout reconciliation.
