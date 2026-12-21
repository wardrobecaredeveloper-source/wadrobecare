import { NextResponse } from 'next/server'
import { query } from '@/lib/db-pg'

export const dynamic = 'force-dynamic'

/**
 * TEMPORARY diagnostic (read-only) — will be removed after use.
 *
 * The storefront checkout POST /checkout (createOrder) returns 500. Given
 * confirmed production schema drift (see commit 9ddab94), the most likely
 * cause is a missing column/table/enum value in the live Neon DB. This
 * route introspects the real production schema and reports drift, plus
 * runs the exact read queries createOrder performs before its inserts.
 */
export async function GET() {
  const out: Record<string, any> = { generatedAt: new Date().toISOString() }

  // ── 1. Column drift check for the tables createOrder writes ──
  const expected: Record<string, string[]> = {
    Order: [
      'id', 'orderNumber', 'userId', 'customerName', 'email', 'phone',
      'whatsappNumber', 'state', 'city', 'address', 'deliveryInstructions',
      'subtotal', 'deliveryFee', 'discount', 'total', 'couponCode',
      'paymentMethod', 'status', 'paymentStatus', 'createdAt', 'updatedAt',
    ],
    OrderItem: [
      'id', 'orderId', 'productId', 'variantId', 'productName', 'productSlug',
      'productImage', 'size', 'color', 'sku', 'unitPrice', 'quantity',
      'totalPrice', 'createdAt',
    ],
    OrderStatusHistory: ['id', 'orderId', 'status', 'note', 'createdAt'],
    Payment: ['id', 'orderId', 'provider', 'reference', 'amount', 'status', 'createdAt', 'updatedAt'],
  }

  try {
    const cols = await query<any>(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_name IN ('Order','OrderItem','OrderStatusHistory','Payment')`,
    )
    const byTable: Record<string, Set<string>> = {}
    for (const c of cols) {
      if (!byTable[c.table_name]) byTable[c.table_name] = new Set()
      byTable[c.table_name].add(c.column_name)
    }
    out.tables = {}
    for (const [t, wanted] of Object.entries(expected)) {
      const have = byTable[t] ?? new Set<string>()
      out.tables[t] = {
        exists: byTable[t] !== undefined,
        missingColumns: wanted.filter((w) => !have.has(w)),
      }
    }
  } catch (e: any) {
    out.columnCheckError = e?.message
  }

  // ── 2. PaymentMethod enum values present in prod DB ──
  try {
    const en = await query<any>(
      `SELECT t.typname AS enum, e.enumlabel FROM pg_enum e
       JOIN pg_type t ON t.oid = e.enumtypid
       WHERE t.typname IN ('PaymentMethod','OrderStatus','PaymentStatus') ORDER BY 1, 2`,
    )
    out.enums = en.reduce((acc: any, r) => {
      ;(acc[r.enum] = acc[r.enum] || []).push(r.enumlabel)
      return acc
    }, {})
  } catch (e: any) {
    out.enumCheckError = e?.message
  }

  // ── 3. The exact read queries createOrder performs ──
  try {
    const products = await query<any>(
      `SELECT p.id, p.name, p.slug, p.price, p."salePrice", p.sku, p."categoryId",
         c.name AS "categoryName",
         COALESCE((SELECT json_agg(json_build_object('id', pi.id, 'url', pi.url, 'altText', pi."altText", 'position', pi.position) ORDER BY pi.position ASC)
           FROM "ProductImage" pi WHERE pi."productId" = p.id), '[]') AS images,
         COALESCE((SELECT json_agg(json_build_object('id', pv.id, 'size', pv.size, 'sku', pv.sku, 'price', pv.price, 'stock', pv.stock, 'color', pv.color))
           FROM "ProductVariant" pv WHERE pv."productId" = p.id), '[]') AS variants
       FROM "Product" p LEFT JOIN "Category" c ON c.id = p."categoryId"
       WHERE p.id = ANY($1::text[])`,
      [['cmuw3hvqv0036kp8en5wm79v2', 'cmuw3hs1r002okp8eqawvpb7u'].flat()],
    )
    out.productsQuery = { ok: true, count: products.length }
  } catch (e: any) {
    out.productsQuery = { ok: false, error: e?.message }
  }

  try {
    const settings = await query<any>(`SELECT * FROM "AdminSettings" WHERE id = 'singleton'`)
    out.settingsQuery = { ok: true, keys: Object.keys(settings[0] ?? {}).length }
  } catch (e: any) {
    out.settingsQuery = { ok: false, error: e?.message }
  }

  // ── 4. batchCurrentPrices import (dynamic import used by createOrder) ──
  try {
    const { batchCurrentPrices } = await import('@/lib/pricing')
    const m = await batchCurrentPrices([
      { id: 'cmuw3hvqv0036kp8en5wm79v2', price: 40000, salePrice: null },
      { id: 'cmuw3hs1r002okp8eqawvpb7u', price: 35000, salePrice: null },
    ])
    out.batchCurrentPrices = { ok: true, entries: [...m.keys()].length }
  } catch (e: any) {
    out.batchCurrentPrices = { ok: false, error: String(e?.message ?? e).slice(0, 300) }
  }

  // ── 5. Admin dashboard queries (the /admin page 500s) ──
  try {
    const { getAdminStats, getTopProducts, getRevenueTrend } = await import('@/lib/queries')
    const stats = await getAdminStats(30)
    out.adminStats = { ok: true, totalOrders: stats.totalOrders, revenue: stats.revenue }
  } catch (e: any) {
    out.adminStats = { ok: false, error: String(e?.message ?? e).slice(0, 300) }
  }
  try {
    const { getTopProducts, getRevenueTrend } = await import('@/lib/queries')
    const top = await getTopProducts(5, 30)
    out.topProducts = { ok: true, count: top.length }
  } catch (e: any) {
    out.topProducts = { ok: false, error: String(e?.message ?? e).slice(0, 300) }
  }
  try {
    const { getRevenueTrend } = await import('@/lib/queries')
    const trend = await getRevenueTrend(30)
    out.revenueTrend = { ok: true, days: trend.length }
  } catch (e: any) {
    out.revenueTrend = { ok: false, error: String(e?.message ?? e).slice(0, 300) }
  }
  try {
    const notif = await query<any>(
      `SELECT id, type, title, body, link, read, "createdAt"
       FROM "Notification" WHERE "recipientId" = $1
       ORDER BY "createdAt" DESC LIMIT 20`,
      ['00000000-0000-0000-0000-000000000000'],
    )
    out.notificationQuery = { ok: true, count: notif.length }
  } catch (e: any) {
    out.notificationQuery = { ok: false, error: String(e?.message ?? e).slice(0, 300) }
  }

  // ── 6. SaleItem persistence check (sale editor save flow) ──
  try {
    const items = await query<any>(
      `SELECT si."productId", si.pct, si.reason, p.name
       FROM "SaleItem" si JOIN "Product" p ON p.id = si."productId"
       WHERE si."saleId" = $1`,
      ['2694a77b-d1fc-4822-931a-bd28d5e5f08a'],
    )
    out.saleItems = { ok: true, count: items.length, sample: items.slice(0, 3) }
  } catch (e: any) {
    out.saleItems = { ok: false, error: String(e?.message ?? e).slice(0, 300) }
  }

  // ── 7. Sale status ground truth ──
  try {
    const sales = await query<any>(
      `SELECT id, name, status, "startsAt", "endsAt" FROM "Sale" ORDER BY "createdAt" DESC LIMIT 10`,
    )
    out.sales = sales.map((s: any) => ({
      id: s.id, name: s.name, status: s.status,
      startsAt: String(s.startsAt), endsAt: String(s.endsAt),
    }))
  } catch (e: any) {
    out.salesError = String(e?.message ?? e).slice(0, 300)
  }

  return NextResponse.json(out)
}
