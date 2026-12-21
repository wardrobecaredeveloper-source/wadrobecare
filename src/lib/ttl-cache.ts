/**
 * Tiny per-isolate TTL cache for hot read-only storefront queries.
 *
 * WHY: the site is deployed on Cloudflare Workers with a Neon Postgres DB
 * that has a limited monthly egress allowance (5 GB). Every page render
 * runs the same catalogue queries (categories tree, featured products,
 * banners, FAQs, active sales…) over and over — each one transferring
 * rows out of the database. This cache keeps the most recent result of
 * those queries in the Worker isolate for a short TTL, so a burst of
 * visitors costs ONE database round trip instead of hundreds.
 *
 * DESIGN:
 *   - Module-scoped Map — each Worker isolate has its own instance (the
 *     same approach as the existing sale cache in src/lib/pricing.ts).
 *   - Bounded: MAX_ENTRIES oldest-inserted entries are evicted first, so
 *     the cache can never grow unbounded in memory.
 *   - structuredClone on every read AND on the store of a fresh value:
 *     callers (e.g. attachCampaignPrices) mutate the returned arrays, so
 *     a shared reference would leak mutations across requests.
 *   - All entries are dropped by invalidateReadCache(), which the admin
 *     mutation actions (product/category/banner/FAQ saves) and
 *     invalidateSaleCache() call — so staff edits reflect immediately in
 *     the isolate that handled the mutation, and within the TTL elsewhere.
 *
 * Values must be structured-cloneable (plain rows, Dates, arrays, Maps) —
 * pg rows qualify.
 */

type CacheEntry = { value: unknown; expires: number }

const globalForCache = globalThis as unknown as {
  __readCache?: Map<string, CacheEntry>
}

// Survive HMR in local dev by storing the Map on globalThis.
const store: Map<string, CacheEntry> = globalForCache.__readCache ?? new Map()
globalForCache.__readCache = store

const MAX_ENTRIES = 128

export async function cached<T>(key: string, ttlMs: number, loader: () => Promise<T>): Promise<T> {
  const hit = store.get(key)
  if (hit && hit.expires > Date.now()) {
    return structuredClone(hit.value) as T
  }
  if (hit) store.delete(key)

  const value = await loader()

  if (store.size >= MAX_ENTRIES) {
    // Map iterates in insertion order — drop the oldest entry.
    const oldest = store.keys().next().value
    if (oldest !== undefined) store.delete(oldest)
  }
  store.set(key, { value, expires: Date.now() + ttlMs })

  return structuredClone(value) as T
}

/** Drop every cached entry (called after catalogue mutations). */
export function invalidateReadCache() {
  store.clear()
}
