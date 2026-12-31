/**
 * Homepage promotional sales section — uses the developer package's
 * pickHomeDeals() logic and HomeDealsBand component.
 *
 * Fetches active LIVE/SCHEDULED sales + their items + the products in
 * those items + active deal reasons — all via raw pg (Cloudflare-Workers-safe).
 * Calls pickHomeDeals() and renders <HomeDealsBand>.
 *
 * If there are no active sales, returns null and renders nothing.
 */

import { pickHomeDeals, type HomeDeals } from '@/lib/deals/home'
import { DEFAULT_SETTINGS, type Sale, type SaleProduct, type Reason, type SaleItem } from '@/lib/deals/types'
import { HomeDealsBand } from '@/components/home/home-deals-band'
import { query, num } from '@/lib/db-pg'

function toISO(v: any): string | null {
  if (v == null) return null
  if (v instanceof Date) return v.toISOString()
  return typeof v === 'string' ? v : String(v)
}

export async function HomeSaleSection() {
  const now = new Date()

  // 1. Fetch LIVE and SCHEDULED sales with their items
  const salesRows = await query<any>(`
    SELECT
      s.*,
      COALESCE((
        SELECT json_agg(json_build_object(
          'id', si.id,
          'productId', si."productId",
          'pct', si.pct,
          'reasonId', si."reasonId",
          'note', si.note,
          'flawPhotoUrl', si."flawPhotoUrl"
        ))
        FROM "SaleItem" si WHERE si."saleId" = s.id
      ), '[]') AS items
    FROM "Sale" s
    WHERE s.status IN ('LIVE', 'SCHEDULED')
  `).catch(() => [] as any[])

  if (!salesRows || salesRows.length === 0) return null

  // 2. Collect all product IDs across all sales
  const productIds = new Set<string>()
  for (const s of salesRows) {
    for (const it of (s.items || [])) productIds.add(it.productId)
  }
  if (productIds.size === 0) return null

  // 3. Fetch the products (with first image, category, variants) via raw pg
  const productsRows = await query<any>(`
    SELECT
      p.id, p.name, p.slug, p.price, p."weightKg",
      c.name AS "categoryName",
      COALESCE((
        SELECT json_agg(json_build_object('url', CASE WHEN pi.url LIKE 'data:%' THEN '/api/product-images/' || pi.id ELSE pi.url END, 'altText', pi."altText") ORDER BY pi.position ASC)
        FROM "ProductImage" pi
        WHERE pi."productId" = p.id
      ), '[]') AS images,
      COALESCE((
        SELECT json_agg(json_build_object('size', pv.size, 'stock', pv.stock, 'price', pv.price))
        FROM "ProductVariant" pv
        WHERE pv."productId" = p.id
      ), '[]') AS variants
    FROM "Product" p
    LEFT JOIN "Category" c ON c.id = p."categoryId"
    WHERE p.id = ANY($1::text[])
  `, [Array.from(productIds)]).catch(() => [] as any[])

  if (!productsRows || productsRows.length === 0) return null

  // 4. Map DB products to developer's SaleProduct type
  const products: SaleProduct[] = productsRows.map((p) => {
    const variants = Array.isArray(p.variants) ? p.variants : []
    const firstImage = Array.isArray(p.images) ? p.images[0] : undefined
    const priceLow = variants.length > 0
      ? Math.min(...variants.map((v: any) => num(v.price) || num(p.price)))
      : num(p.price)
    const priceHigh = variants.length > 0
      ? Math.max(...variants.map((v: any) => num(v.price) || num(p.price)))
      : num(p.price)
    const totalStock = variants.reduce((s: number, v: any) => s + num(v.stock), 0)
    return {
      id: p.id,
      name: p.name,
      category: p.categoryName ?? '',
      sizes: variants.map((v: any) => v.size ?? 'One Size'),
      priceLow,
      priceHigh,
      ranges: variants.length > 0
        ? variants.map((v: any) => ({
            fromSize: v.size ?? 'One Size',
            toSize: v.size ?? 'One Size',
            price: num(v.price) || num(p.price),
          }))
        : [{ fromSize: 'One Size', toSize: 'One Size', price: num(p.price) }],
      stock: totalStock,
      weightG: p.weightKg ? num(p.weightKg) * 1000 : null,
      image: firstImage?.url ?? null,
      imageAlt: firstImage?.altText ?? p.name,
    }
  })

  // 5. Fetch deal reasons
  const reasonsRows = await query<any>(`
    SELECT id, label, type, active FROM "DealReason" WHERE active = true
  `).catch(() => [] as any[])

  const reasons: Reason[] = (reasonsRows ?? []).map((r): Reason => ({
    id: r.id,
    label: r.label,
    type: r.type === 'INFO' ? 'INFO' : r.type === 'MINOR_FLAW' ? 'FLAW' : 'FINAL',
    active: r.active,
  }))

  // 6. Map DB sales to developer's Sale type
  const sales: Sale[] = salesRows.map((s): Sale => {
    const items: SaleItem[] = (s.items || []).map((it: any): SaleItem => ({
      productId: it.productId,
      pct: it.pct,
      reasonId: it.reasonId,
      note: it.note ?? '',
      flawPhotoUrl: it.flawPhotoUrl,
    }))
    let pins: string[] = []
    try { if (s.pins) pins = JSON.parse(s.pins) } catch {}
    return {
      id: s.id,
      name: s.name,
      kind: s.kind === 'CAMPAIGN' ? 'CAMPAIGN' : 'CLEARANCE',
      status: s.status as Sale['status'],
      startsAt: toISO(s.startsAt) ?? null,
      endsAt: toISO(s.endsAt),
      endedAt: toISO(s.endedAt),
      pct: num(s.defaultPct),
      items,
      home: !!s.home,
      pins,
      allowFlawOnHome: !!s.allowFlawOnHome,
      countdown: !!s.countdown,
      bundleSavingOnSale: !!s.bundleSavingOnSale,
      blockPromoCodes: !!s.blockPromoCodes,
      headline: s.headline ?? '',
      strip: s.subheadline ?? '',
      announcement: s.announcement ?? '',
      createdBy: s.createdById ?? '',
      revision: num(s.revision),
    }
  })

  // 7. Use developer's pickHomeDeals to choose what to show
  const deals = pickHomeDeals(sales, products, reasons, now, DEFAULT_SETTINGS)
  if (!deals.show) return null

  return (
    <HomeDealsBand
      deals={deals}
      serverNow={now.toISOString()}
      hrefFor={(productId: string) => {
        const p = products.find((p) => p.id === productId)
        if (!p) return `/shop`
        // We don't have slug here — fall back to /shop?product=<name> pattern
        // Actually, we have slug via the productsRows query. Look it up there.
        const row = productsRows.find((r) => r.id === productId)
        if (row?.slug) return `/product/${row.slug}`
        return `/shop`
      }}
    />
  )
}
