# Architecture rules

- Keep `meta-capi` public with `verify_jwt = false`: storefront visitors use Supabase publishable API keys without a user JWT; retain origin and event validation, and keep admin tracking tools session-protected.
- Home (`/`), shop (`/shop`) and product (`/product/:slug`) pages are server-rendered by the Cloudflare Worker (`src/entry-server.tsx`, `worker/index.ts`) and then hydrated in the browser (`src/main.tsx`). The browser's first render of these pages must produce exactly the HTML the server produced:
  - Do not read `window`, `localStorage`, `sessionStorage`, `matchMedia`, the cart store, `Date.now()` or `Math.random()` while rendering anything on these pages (the header, footer and layout included). Read them in `useEffect`, or use `useBrowserValue` / `useAfterHydration` from `src/lib/hydration.ts`, which start with the server's value.
  - For phone vs desktop layout use `useViewportHint()` (`src/lib/viewportHint.tsx`) as the starting value, as `HeroSlider` does; the server renders a phone and a desktop version.
  - Things revealed by JavaScript (scroll fades, image fade-ins) start visible when `isServerOrHydrating()` is true, so content shows before scripts run.
  - Storefront data reaches these pages only through React Query keys seeded by `src/lib/ssrSeed.ts`. If a page's `useQuery` key or data shape changes, update `ssrSeed.ts` in the same change.
  - The routes and providers around them come from `src/routes/ssrRoutes.tsx`, shared by `App.tsx` and the server entry; change them there, not in one place only.
  - A response header `X-Kovo-SSR: hit | miss | off` shows whether a page arrived server-rendered. In the browser console, `[ssr] hydration mismatch` means one of the rules above was broken.
- Read-only storefront data for the other pages (About, Contact, Policies, Reviews, cart/checkout settings) goes through `publicRest()` (`src/lib/publicRest.ts`) with a query from `src/lib/publicRestQueries.ts`: the Worker serves it from its edge cache and embeds it in the page. A table listed there must have the `bump_storefront_version` trigger, or admin edits to it would not show until the cache expires.

# Orders

- Inserting the order is all a caller does. Database triggers take the stock, count the coupon and update the customer in the same transaction, for the shop, POS and admin alike; changing an order's items or status moves stock to match. Never change stock, coupon use or customer totals from the browser for an order. Undo a POS sale with `undo_pos_sale(order id)`.
- Shop orders are recomputed on insert (`orders_check_storefront_order`): prices, offers, gifts, coupon and delivery charge. It mirrors `src/lib/productOffers.ts`, `src/lib/offers.ts`, `src/lib/cartPrices.ts` and `src/lib/checkoutTotals.ts`; change both sides together.
- Supabase returns errors instead of throwing: check `error` after every write (`failed()` in `src/lib/dbError.ts`).
- A new page path must also be added to `PAGE_PATHS` in `worker/index.ts`, or it answers 404.
