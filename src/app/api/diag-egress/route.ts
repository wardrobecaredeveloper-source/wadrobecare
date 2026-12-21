// TEMPORARY diagnostic route — will be removed after use.
// Runs the queries behind the 500-ing admin pages and reports the exact DB
// errors so we can tell pre-existing schema drift apart from regressions.
import { NextResponse } from 'next/server'
import { query } from '@/lib/db-pg'
import { getSession } from '@/lib/session'

export const dynamic = 'force-dynamic'

async function tryQuery(name: string, sql: string): Promise<Record<string, unknown>> {
  try {
    const rows = await query(sql)
    return { ok: true, rows: rows.length, sample: rows[0] ? Object.keys(rows[0]).slice(0, 12) : [] }
  } catch (e: any) {
    return { ok: false, error: (e?.message ?? String(e)).slice(0, 300) }
  }
}

async function tryFn(name: string, fn: () => Promise<unknown>): Promise<Record<string, unknown>> {
  try {
    const r = await fn()
    return { ok: true, type: typeof r, len: Array.isArray(r) ? r.length : (r && typeof r === 'object' ? Object.keys(r as object).slice(0, 12) : String(r)) }
  } catch (e: any) {
    return { ok: false, error: (e?.message ?? String(e)).slice(0, 300) }
  }
}

export async function GET() {
  const session = await getSession()
  const role = (session?.user as any)?.role
  if (!session || role !== 'ADMIN') {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }

  const out: Record<string, unknown> = {}

  // ── Consultations: session page ──
  out.session_new = await tryQuery('session', `SELECT * FROM "ConsultationBooking" WHERE status IN ('CONFIRMED', 'IN_SESSION') ORDER BY "createdAt" DESC LIMIT 100`)
  out.session_old = await tryQuery('session', `SELECT * FROM "ConsultationBooking"`)
  out.consult_settings = await tryQuery('settings', `SELECT * FROM "ConsultationServiceSetting" WHERE id = 'singleton'`)

  // ── Calendar page ──
  out.calendar_new = await tryQuery('calendar', `SELECT * FROM "ConsultationBooking" ORDER BY "slotDate" DESC LIMIT 500`)
  out.blocked = await tryQuery('blocked', `SELECT * FROM "ConsultationBlockedSlot"`)
  out.availability = await tryQuery('avail', `SELECT * FROM "ConsultationAvailability" WHERE id = 'singleton'`)
  out.stylists_new = await tryQuery('stylists', `SELECT id, name, email, role FROM "User" WHERE role <> 'CUSTOMER' ORDER BY name ASC`)
  out.stylists_old = await tryQuery('stylists', `SELECT * FROM "User"`)

  // ── SEO pages ──
  out.seo_products_new = await tryQuery('seo_products', `SELECT id, name, slug, LEFT(description, 200) AS description, "seoTitle", "seoDescription", "seoH1", ogImage, noindex, "inSitemap", published, status FROM "Product"`)
  out.seo_products_old = await tryQuery('seo_products', `SELECT * FROM "Product"`)
  out.seo_cats_new = await tryQuery('seo_cats', `SELECT id, name, slug, description, "parentId", "seoTitle", "seoDescription", "seoH1", "seoIntroText", "seoOgImage", noindex, "inSitemap", active FROM "Category"`)
  out.dups_new = await tryQuery('dups', `SELECT name, "seoTitle", "seoDescription" FROM "Product"`)
  const { listSeoPages, getSeoOverviewStats } = await import('@/lib/seo-queries')
  out.listSeoPages = await tryFn('listSeoPages', () => listSeoPages({ limit: 5 }))
  out.getSeoOverviewStats = await tryFn('stats', () => getSeoOverviewStats())

  // ── Untouched pages that also 500 (pre-existing?) ──
  out.brand = await tryQuery('brand', `SELECT * FROM "Brand"`)
  out.shipping_zone = await tryQuery('ship', `SELECT * FROM "ShippingZone"`)
  out.shipping_method = await tryQuery('ship_method', `SELECT * FROM "ShippingMethod" LIMIT 5`)
  out.order_item = await tryQuery('order_item', `SELECT * FROM "OrderItem" LIMIT 5`)
  out.order_status_history = await tryQuery('order_status_history', `SELECT * FROM "OrderStatusHistory" LIMIT 5`)
  out.orders = await tryQuery('orders', `SELECT id, "orderNumber", status, total, "createdAt" FROM "Order" LIMIT 5`)

  return NextResponse.json(out)
}
