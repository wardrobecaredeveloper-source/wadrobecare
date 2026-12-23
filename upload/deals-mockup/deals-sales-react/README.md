# Wardrobecare — Deals, sales and campaigns (React / Next.js / TypeScript)

Code behind Mockup 64 (homepage deals band) and Mockup 65 (admin sales and campaigns). Read `DEALS-SALES-DEVELOPER-MOCKUP.html` first. Reasons for each sale item come from `deal-reasons-react` (Mockup 62).

## Rules in one place
- A sale has items. Each item has a discount (own % or the sale's %), a reason, and for flaw items a note and a photo.
- Sale price = price less %, rounded to the nearest ₦50. Allowed 5–70%; above 50% only the owner publishes.
- **Prices come from the clock.** `inForce(sale, now)` is true between the start and the end (clearance has no end). No background job has to flip anything, so a late job can never leave a wrong price.
- One item can be in only one live or scheduled sale at a time (`findConflicts`).
- A sale cannot be sent or published while any BAD check fails: no weight, no reason, flaw without note or photo, discount out of range, conflict, bad dates, no headline.
- Merchandiser prepares and sends for approval. Owner approves and publishes. Only the owner ends, extends, adds products to, or removes products from a live sale.
- Homepage band: timed sale beats clearance; in-stock items only; flaw items off the homepage unless allowed; pinned first, then biggest discount; 4 cards; fewer than 3 hides the band.
- Checkout and payment re-price every sale line against the clock (`repriceLine`).

## Files
`src/lib/` pricing, status (inForce, effectiveStatus, conflicts), checks, actions (roles and transitions), home (band + countdown), reprice
`src/server/sale-action.route.example.ts` one function for every admin action (role, checks, revision check, history, tags to revalidate)
`src/components/` HomeDealsBand (server), Countdown (client)
`tests/deals.test.ts` 16 tests (`npm test`)

## Prompt for Z ai
> Read DEALS-SALES-DEVELOPER-MOCKUP.html and this folder. Add Sale, SaleItem and SaleEvent tables (Prisma) and a DealSettings row. Build Admin → Catalogue → Sales from Mockup 65 (list, 5-step editor, live results, roles), calling `runSaleAction` for every button. Build the homepage band from Mockup 64 using `pickHomeDeals` and `HomeDealsBand`, cached with the tag `home-deals`. Use `currentPrice` for every price shown anywhere (product page, category pages, search, cart, checkout) and `repriceLine` at checkout and at payment. Store saleId, the normal price and the percent on each order line. Never read a sale price from the browser.
