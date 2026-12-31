import { query, num, numOrNull } from '@/lib/db-pg'
/**
 * Public sale data API — used by the shop page to show sale products.
 *
 * GET /api/sale → returns all active sale/clearance products with campaign prices.
 * No authentication required — this is public product data.
 */

import { NextResponse } from 'next/server'
import { batchCurrentPrices } from '@/lib/pricing'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET() {
  const now = new Date()

  // ── Fetch all LIVE / SCHEDULED sales that are in force, with their items ──
  const saleRows = await query<any>(
    `SELECT s.id, s.name, s.headline, s.subheadline, s."endsAt",
            COALESCE((
              SELECT json_agg(json_build_object(
                'productId', si."productId", 'pct', si.pct, 'reason', si.reason
              ))
              FROM "SaleItem" si WHERE si."saleId" = s.id
            ), '[]') AS items
     FROM "Sale" s
     WHERE s.status IN ('LIVE', 'SCHEDULED')
       AND (s."startsAt" IS NULL OR s."startsAt" <= $1)
       AND (s."endsAt" IS NULL OR s."endsAt" >= $1)`,
    [now],
  )

  const sales = saleRows.map((s) => ({
    id: s.id,
    name: s.name,
    headline: s.headline,
    subheadline: s.subheadline,
    endsAt: s.endsAt,
    items: Array.isArray(s.items) ? s.items : [],
  }))

  const productIds = new Set<string>()
  for (const sale of sales) {
    for (const item of sale.items) productIds.add(item.productId)
  }

  if (productIds.size === 0) return NextResponse.json({ products: [], sales: [] })

  // ── Fetch the products in those sales (published + ACTIVE only) ──
  const idArr = [...productIds]
  const productRows = await query<any>(
    `SELECT
       p.id, p.name, p.slug, p.price, p."salePrice",
       p.currency, p."categoryId"
     FROM "Product" p
     WHERE p.id = ANY($1::text[])
       AND p.published = true
       AND p.status = 'ACTIVE'`,
    [idArr],
  )

  if (productRows.length === 0) {
    return NextResponse.json({ products: [], sales })
  }

  // ── Fetch the first image (by position) for each product ──
  // data: URI rows are rewritten to the image-serving route so base64
  // blobs never bloat the JSON response.
  const imageRows = await query<any>(
    `SELECT DISTINCT ON ("productId") "productId",
       CASE WHEN url LIKE 'data:%' THEN '/api/product-images/' || id ELSE url END AS url,
       "altText"
     FROM "ProductImage"
     WHERE "productId" = ANY($1::text[])
     ORDER BY "productId", position ASC`,
    [productRows.map((p) => p.id)],
  )
  const imageByProduct = new Map<string, { url: string; altText: string | null }>()
  for (const img of imageRows) imageByProduct.set(img.productId, { url: img.url, altText: img.altText })

  // ── Fetch categories for those products ──
  const categoryIds = [...new Set(productRows.map((p) => p.categoryId).filter(Boolean))]
  let categoryByProduct = new Map<string, { name: string; slug: string }>()
  if (categoryIds.length > 0) {
    const catRows = await query<any>(
      `SELECT id, name, slug FROM "Category" WHERE id = ANY($1::text[])`,
      [categoryIds],
    )
    const catById = new Map<string, { name: string; slug: string }>()
    for (const c of catRows) catById.set(c.id, { name: c.name, slug: c.slug })
    for (const p of productRows) {
      if (p.categoryId && catById.has(p.categoryId)) {
        categoryByProduct.set(p.id, catById.get(p.categoryId)!)
      }
    }
  }

  // ── Normalise product rows (price/salePrice come back as strings from pg) ──
  const products = productRows.map((p) => ({
    id: p.id,
    name: p.name,
    slug: p.slug,
    price: num(p.price),
    salePrice: numOrNull(p.salePrice),
    currency: p.currency,
    categoryId: p.categoryId,
  }))

  const priceMap = await batchCurrentPrices(
    products.map((p) => ({ id: p.id, price: p.price, salePrice: p.salePrice })),
  )

  const saleProducts = products
    .map((p) => {
      const price = priceMap.get(p.id)
      if (!price?.isCampaignPrice) return null
      const img = imageByProduct.get(p.id)
      const cat = categoryByProduct.get(p.id)
      return {
        id: p.id,
        name: p.name,
        slug: p.slug,
        price: price.price,
        originalPrice: p.price,
        discountPct: price.discountPct,
        dealReason: price.dealReason,
        image: img?.url ?? null,
        category: cat?.name ?? null,
        categorySlug: cat?.slug ?? null,
      }
    })
    .filter(Boolean)

  return NextResponse.json({
    products: saleProducts,
    sales: sales.map((s) => ({
      id: s.id,
      name: s.name,
      headline: s.headline,
      subheadline: s.subheadline,
      endsAt: s.endsAt,
    })),
  })
}
