/**
 * Global Pricing Engine — the single source of truth for product prices.
 *
 * Wraps the developer package's pricing logic (src/lib/deals/) with
 * database integration. The developer package provides the pure
 * functions (salePrice, currentPrice, repriceLine, inForce, etc.);
 * this module fetches sales from the DB and caches them.
 *
 * Priority:
 *   1. Active campaign price (if product is in a live campaign)
 *   2. Manually-set product.salePrice (if set and lower than price)
 *   3. Product's normal price
 *
 * Campaign prices are NEVER permanently written to the product.
 * When a campaign ends, the original price automatically becomes effective.
 */

import { inForce, effectiveStatus, findConflicts } from '@/lib/deals/status'
import { salePrice, itemPct, discountPercent } from '@/lib/deals/pricing'
import { saleFor, currentPrice as dealCurrentPrice, repriceLine } from '@/lib/deals/reprice'
import { DEFAULT_SETTINGS, type Sale, type SaleItem, type SaleProduct, type DealSettings } from '@/lib/deals/types'
import { query, queryOne, num } from '@/lib/db-pg'
import { invalidateReadCache } from '@/lib/ttl-cache'

export { salePrice, itemPct, discountPercent, inForce, effectiveStatus, findConflicts, repriceLine, DEFAULT_SETTINGS }
export type { Sale, SaleItem, SaleProduct, DealSettings }

// ─── Types ──────────────────────────────────────────────────────────────────

export type PriceResult = {
  /** The price the customer pays. */
  price: number
  /** The original/normal price (for showing strikethrough). */
  originalPrice: number | null
  /** True if this price comes from an active campaign. */
  isCampaignPrice: boolean
  /** True if this price comes from a manually-set salePrice. */
  isManualSale: boolean
  /** Discount percentage (0 if no discount). */
  discountPct: number
  /** Campaign ID if the price comes from a campaign. */
  saleId?: string
  /** True when the campaign blocks promo codes on its items. */
  blockPromoCodes?: boolean
  /** Sale item ID if the price comes from a campaign. */
  saleItemId?: string
  /** Deal reason label if assigned. */
  dealReason?: string
  /** Deal reason type. */
  dealReasonType?: 'INFO' | 'MINOR_FLAW' | 'FINAL_CLEARANCE'
  /** Flaw note (for MINOR_FLAW). */
  flawNote?: string
  /** Flaw photo URL (for MINOR_FLAW). */
  flawPhotoUrl?: string
  /** Return rule. */
  returnRule?: 'STANDARD' | 'FLAW_DISCLOSED' | 'FINAL_SALE'
}

// ─── In-memory cache (60s TTL) ──────────────────────────────────────────────

type CachedSale = {
  saleId: string
  saleName: string
  kind: 'CAMPAIGN' | 'CLEARANCE'
  startsAt: Date | null
  endsAt: Date | null
  endedAt: Date | null
  status: string
  blockPromoCodes: boolean
  headline: string | null
  subheadline: string | null
  home: boolean
  countdown: boolean
  defaultPct: number
  pins: string | null
  items: Map<string, {
    saleItemId: string
    pct: number
    reasonId: string | null
    reasonLabel: string | null
    reasonType: string | null
    note: string | null
    flawPhotoUrl: string | null
    returnRule: string | null
  }>
}

let saleCache: { sales: CachedSale[]; at: number } | null = null
const CACHE_TTL_MS = 60 * 1000

/** Is this cached sale's price in force right now?
 * Mockup rule: "Prices come from the clock" — a sale's prices apply only
 * between its own start and end. A SCHEDULED sale that has not started
 * must NOT discount anything yet, and a LIVE sale whose end has passed
 * (or that was ended early) must stop discounting immediately — no
 * background job has to flip anything.
 * Unified 2026-12-31 (client video feedback): NULL start = already started,
 * NULL end = open-ended — identical to src/lib/deals/status.ts inForce so
 * cart/checkout, listings, PDP and the /sale page can never disagree. */
export function cachedSaleInForce(s: CachedSale, now: Date = new Date()): boolean {
  if (s.status !== 'SCHEDULED' && s.status !== 'LIVE') return false
  if (s.endedAt && s.endedAt.getTime() <= now.getTime()) return false
  if (s.startsAt && s.startsAt.getTime() > now.getTime()) return false
  if (s.endsAt && s.endsAt.getTime() <= now.getTime()) return false
  return true
}

async function getActiveSales(): Promise<CachedSale[]> {
  if (saleCache && Date.now() - saleCache.at < CACHE_TTL_MS) {
    return saleCache.sales
  }

  try {
    // Pull LIVE and SCHEDULED campaigns. Both can be "in force" —
    // SCHEDULED campaigns become LIVE automatically at their startsAt.
    // Pull the items for each sale as a json_agg so we get them in one trip.
    const rows = await query<any>(`
      SELECT
        s.*,
        COALESCE((
          SELECT json_agg(json_build_object(
            'id', si.id,
            'productId', si."productId",
            'pct', si.pct,
            'reasonId', si."reasonId",
            'reason', si.reason,
            'note', si.note,
            'flawPhotoUrl', si."flawPhotoUrl"
          ))
          FROM "SaleItem" si WHERE si."saleId" = s.id
        ), '[]') AS items
      FROM "Sale" s
      WHERE s.status IN ('LIVE', 'SCHEDULED')
    `)

    const cached: CachedSale[] = rows.map((sale) => ({
      saleId: sale.id,
      saleName: sale.name,
      kind: sale.kind === 'CLEARANCE' ? 'CLEARANCE' : 'CAMPAIGN',
      startsAt: sale.startsAt ? new Date(sale.startsAt) : null,
      endsAt: sale.endsAt ? new Date(sale.endsAt) : null,
      endedAt: sale.endedAt ? new Date(sale.endedAt) : null,
      status: sale.status,
      blockPromoCodes: !!sale.blockPromoCodes,
      headline: sale.headline,
      subheadline: sale.subheadline,
      home: sale.home,
      countdown: sale.countdown,
      defaultPct: sale.defaultPct,
      pins: sale.pins,
      items: new Map(
        (Array.isArray(sale.items) ? sale.items : []).map((item: any) => [
          item.productId,
          {
            saleItemId: item.id,
            pct: item.pct ?? sale.defaultPct,
            reasonId: item.reasonId,
            reasonLabel: item.reason,
            reasonType: null, // resolved from DealReason if needed
            note: item.note,
            flawPhotoUrl: item.flawPhotoUrl,
            returnRule: null,
          },
        ]),
      ),
    }))

    saleCache = { sales: cached, at: Date.now() }
    return cached
  } catch (e: any) {
    // If DB unavailable, return empty — prices fall back to normal
    console.warn('[pricing] could not load active sales:', e?.message?.slice(0, 100))
    return []
  }
}

/** Invalidate the cache after campaign changes.
 * Also drops the storefront read-cache (categories, featured, campaign
 * pricing snapshot) so new prices show immediately in this isolate. */
export function invalidateSaleCache() {
  saleCache = null
  invalidateReadCache()
}

// ─── Price rounding ──────────────────────────────────────────────────────────

function roundToNearest(value: number, roundTo: number): number {
  if (roundTo <= 0) return Math.round(value)
  return Math.round(value / roundTo) * roundTo
}

// ─── Core pricing function ──────────────────────────────────────────────────

/**
 * Determine the current selling price for a product.
 *
 * @param productId - The product ID
 * @param normalPrice - The product's base price
 * @param manualSalePrice - The product's manually-set salePrice (may be null)
 * @param sizePrice - Optional variant price override (if a specific size is selected)
 * @returns PriceResult with the effective price and discount metadata
 */
export async function currentPrice(
  productId: string,
  normalPrice: number,
  manualSalePrice?: number | null,
  sizePrice?: number | null,
): Promise<PriceResult> {
  const basePrice = sizePrice ?? manualSalePrice ?? normalPrice
  const referencePrice = sizePrice ?? normalPrice // for calculating discount %

  // 1. Check active campaigns — ONLY those whose prices are in force at
  // this very moment (clock rule from the client's mockup: a SCHEDULED
  // sale that hasn't started, or a LIVE sale whose end has passed,
  // must not discount anything).
  const now = new Date()
  const sales = await getActiveSales()
  for (const sale of sales) {
    if (!cachedSaleInForce(sale, now)) continue
    const item = sale.items.get(productId)
    if (item) {
      const pct = item.pct
      const salePrice = roundToNearest(referencePrice * (1 - pct / 100), 50)
      return {
        price: salePrice,
        originalPrice: referencePrice < normalPrice ? null : normalPrice,
        isCampaignPrice: true,
        isManualSale: false,
        discountPct: pct,
        saleId: sale.saleId,
        blockPromoCodes: sale.blockPromoCodes,
        saleItemId: item.saleItemId,
        dealReason: item.reasonLabel ?? undefined,
        dealReasonType: item.reasonType as any,
        flawNote: item.note ?? undefined,
        flawPhotoUrl: item.flawPhotoUrl ?? undefined,
        returnRule: item.returnRule as any,
      }
    }
  }

  // 2. Check manual salePrice
  if (manualSalePrice && manualSalePrice > 0 && manualSalePrice < normalPrice) {
    const pct = Math.round((1 - manualSalePrice / normalPrice) * 100)
    return {
      price: manualSalePrice,
      originalPrice: normalPrice,
      isCampaignPrice: false,
      isManualSale: true,
      discountPct: pct,
    }
  }

  // 3. Normal price
  return {
    price: basePrice,
    originalPrice: null,
    isCampaignPrice: false,
    isManualSale: false,
    discountPct: 0,
  }
}

/**
 * Batch pricing — calculate prices for multiple products at once.
 * More efficient than calling currentPrice() in a loop because it
 * loads the active sales only once.
 */
export async function batchCurrentPrices(
  products: Array<{ id: string; price: number; salePrice?: number | null }>,
): Promise<Map<string, PriceResult>> {
  const sales = await getActiveSales()
  const now = new Date()
  const inForceSales = sales.filter((s) => cachedSaleInForce(s, now))
  const results = new Map<string, PriceResult>()

  for (const p of products) {
    let found = false
    for (const sale of inForceSales) {
      const item = sale.items.get(p.id)
      if (item) {
        const pct = item.pct
        const salePrice = roundToNearest(p.price * (1 - pct / 100), 50)
        results.set(p.id, {
          price: salePrice,
          originalPrice: p.price,
          isCampaignPrice: true,
          isManualSale: false,
          discountPct: pct,
          saleId: sale.saleId,
          blockPromoCodes: sale.blockPromoCodes,
          saleItemId: item.saleItemId,
          dealReason: item.reasonLabel ?? undefined,
        })
        found = true
        break
      }
    }

    if (!found) {
      if (p.salePrice && p.salePrice > 0 && p.salePrice < p.price) {
        const pct = Math.round((1 - p.salePrice / p.price) * 100)
        results.set(p.id, {
          price: p.salePrice,
          originalPrice: p.price,
          isCampaignPrice: false,
          isManualSale: true,
          discountPct: pct,
        })
      } else {
        results.set(p.id, {
          price: p.price,
          originalPrice: null,
          isCampaignPrice: false,
          isManualSale: false,
          discountPct: 0,
        })
      }
    }
  }

  return results
}

// ─── Effective status ────────────────────────────────────────────────────────
// effectiveStatus is now re-exported from src/lib/deals/status.ts (line 24)

/**
 * Get the homepage campaign — the one ending soonest that is currently live
 * and has `home: true` with enough eligible products.
 */
export async function getHomepageSale(): Promise<CachedSale | null> {
  const sales = await getActiveSales()
  const now = new Date()
  // Clock rule: only sales whose prices are in force right now can drive
  // the homepage band; a timed sale beats clearance (soonest end first).
  const liveSales = sales.filter((s) => s.home && cachedSaleInForce(s, now))
  if (liveSales.length === 0) return null

  // Timed (CAMPAIGN) sales first, sorted by endsAt ascending; clearance last
  const timed = liveSales
    .filter((s) => s.kind === 'CAMPAIGN')
    .sort((a, b) => {
      const aE = a.endsAt ? a.endsAt.getTime() : Number.MAX_SAFE_INTEGER
      const bE = b.endsAt ? b.endsAt.getTime() : Number.MAX_SAFE_INTEGER
      return aE - bE
    })
  return timed[0] ?? liveSales.find((s) => s.kind === 'CLEARANCE') ?? null
}

/**
 * Check if a product is in any active or scheduled campaign (for conflict detection).
 */
export async function isProductInActiveOrScheduledSale(productId: string, excludeSaleId?: string): Promise<boolean> {
  const sales = await getActiveSales()
  for (const sale of sales) {
    if (excludeSaleId && sale.saleId === excludeSaleId) continue
    if (sale.items.has(productId)) return true
  }

  // Also check scheduled (not yet live) sales
  try {
    const scheduled = await query("SELECT * FROM \"Sale\" WHERE status = $1", ["SCHEDULED"])
    if (scheduled.length === 0) return false
    const saleIds = scheduled.map((s) => s.id)
    const countRow = await queryOne<any>(
      'SELECT COUNT(*) as c FROM "SaleItem" WHERE "saleId" = ANY($1::text[])',
      [saleIds],
    )
    return num(countRow?.c) > 0
  } catch {
    return false
  }
}
