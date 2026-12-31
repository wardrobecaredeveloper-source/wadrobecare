import Link from 'next/link'
import { Navbar } from '@/components/layout/navbar'
import { Footer } from '@/components/layout/footer'
import { query, num } from '@/lib/db-pg'
import { formatNGN } from '@/lib/format'
import { Badge } from '@/components/ui/badge'
import { Countdown } from '@/components/home/countdown'
import { pickHomeDeals } from '@/lib/deals/home'
import { DEFAULT_SETTINGS, type Sale, type SaleProduct, type Reason, type SaleItem } from '@/lib/deals/types'
import { inForce } from '@/lib/deals/status'

export const dynamic = 'force-dynamic'

export const metadata = {
  title: 'Sale & Clearance',
  description: 'Every product on sale and clearance at Wardrobecare Clothing.',
  robots: { index: true, follow: true },
}

function toISO(v: any): string | null {
  if (v == null) return null
  if (v instanceof Date) return v.toISOString()
  return typeof v === 'string' ? v : String(v)
}

export default async function SalePage() {
  // 1. Fetch LIVE + SCHEDULED sales + their items
  const salesRows = await query<any>(`
    SELECT
      s.*,
      COALESCE((
        SELECT json_agg(json_build_object(
          'id', si.id, 'productId', si."productId", 'pct', si.pct,
          'reasonId', si."reasonId", 'note', si.note, 'flawPhotoUrl', si."flawPhotoUrl"
        ))
        FROM "SaleItem" si WHERE si."saleId" = s.id
      ), '[]') AS items
    FROM "Sale" s
    WHERE s.status IN ('LIVE', 'SCHEDULED')
  `).catch(() => [] as any[])

  const productIds = new Set<string>()
  for (const s of salesRows) {
    for (const it of (s.items || [])) productIds.add(it.productId)
  }

  // 2. Fetch the products
  const products = await query<any>(`
    SELECT
      p.id, p.name, p.slug, p.price, p."weightKg", p.featured, p.published,
      c.name AS "categoryName", c.slug AS "categorySlug",
      COALESCE((
        SELECT json_agg(json_build_object('url', pi.url, 'altText', pi."altText") ORDER BY pi.position ASC)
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
    WHERE p.id = ANY($1::text[]) AND p.published = true AND p.status <> 'ARCHIVED'
  `, [Array.from(productIds)]).catch(() => [] as any[])

  // 3. Build the deals-band for the hero section
  const reasonsRows = await query<any>(`
    SELECT id, label, type, active FROM "DealReason" WHERE active = true
  `).catch(() => [] as any[])

  const reasons: Reason[] = (reasonsRows ?? []).map((r): Reason => ({
    id: r.id,
    label: r.label,
    type: r.type === 'INFO' ? 'INFO' : r.type === 'MINOR_FLAW' ? 'FLAW' : 'FINAL',
    active: r.active,
  }))

  const sales: Sale[] = salesRows.map((s): Sale => {
    const items: SaleItem[] = (s.items || []).map((it: any): SaleItem => ({
      productId: it.productId, pct: it.pct, reasonId: it.reasonId,
      note: it.note ?? '', flawPhotoUrl: it.flawPhotoUrl,
    }))
    let pins: string[] = []
    try { if (s.pins) pins = JSON.parse(s.pins) } catch {}
    return {
      id: s.id, name: s.name,
      kind: s.kind === 'CAMPAIGN' ? 'CAMPAIGN' : 'CLEARANCE',
      status: s.status as Sale['status'],
      startsAt: toISO(s.startsAt) ?? null,
      endsAt: toISO(s.endsAt),
      endedAt: toISO(s.endedAt),
      pct: num(s.defaultPct),
      items, home: !!s.home, pins,
      allowFlawOnHome: !!s.allowFlawOnHome, countdown: !!s.countdown,
      bundleSavingOnSale: !!s.bundleSavingOnSale, blockPromoCodes: !!s.blockPromoCodes,
      headline: s.headline ?? '', strip: s.subheadline ?? '',
      announcement: s.announcement ?? '', createdBy: s.createdById ?? '',
      revision: num(s.revision),
    }
  })

  const saleProducts: SaleProduct[] = products.map((p) => {
    const variants = Array.isArray(p.variants) ? p.variants : []
    const priceLow = variants.length > 0 ? Math.min(...variants.map((v: any) => num(v.price) || num(p.price))) : num(p.price)
    const priceHigh = variants.length > 0 ? Math.max(...variants.map((v: any) => num(v.price) || num(p.price))) : num(p.price)
    const totalStock = variants.reduce((s: number, v: any) => s + num(v.stock), 0)
    return {
      id: p.id, name: p.name, category: p.categoryName ?? '',
      sizes: variants.map((v: any) => v.size ?? 'One Size'),
      priceLow, priceHigh,
      ranges: variants.length > 0 ? variants.map((v: any) => ({ fromSize: v.size ?? 'One Size', toSize: v.size ?? 'One Size', price: num(v.price) || num(p.price) })) : [{ fromSize: 'One Size', toSize: 'One Size', price: num(p.price) }],
      stock: totalStock,
      weightG: p.weightKg ? num(p.weightKg) * 1000 : null,
    }
  })

  // Unified clock (2026-12-31, client video feedback): the /sale page used to
  // show discounted prices for EVERY LIVE/SCHEDULED sale with no date check —
  // so an ended or not-yet-started sale advertised prices that the product
  // pages, cards and checkout (which all follow the clock) did NOT honour.
  // Filter to in-force sales so every surface shows the same price.
  const now = new Date()
  const inForceSales = sales.filter((s) => inForce(s, now))
  const inForceIds = new Set(inForceSales.map((s) => s.id))
  const inForceRows = salesRows.filter((r) => inForceIds.has(r.id))

  const deals = pickHomeDeals(inForceSales, saleProducts, reasons, now, DEFAULT_SETTINGS)

  // 4. Build a flat list of (product, sale, pct) rows for the full grid —
  // only from in-force sales (same clock as every other surface)
  const rows = products.map((p) => {
    let pct = 0
    let saleName = ''
    let saleId = ''
    let reasonLabel = ''
    for (const s of inForceRows) {
      const it = (s.items || []).find((i: any) => i.productId === p.id)
      if (it) {
        pct = num(it.pct) || num(s.defaultPct)
        saleName = s.name
        saleId = s.id
        reasonLabel = reasons.find((r) => r.id === it.reasonId)?.label ?? ''
        break
      }
    }
    if (pct === 0) return null
    const original = num(p.price)
    const saleP = Math.round((original * (1 - pct / 100)) / 50) * 50
    const imgs = Array.isArray(p.images) ? p.images : []
    return {
      id: p.id, name: p.name, slug: p.slug,
      categoryName: p.categoryName, categorySlug: p.categorySlug,
      original, saleP, pct, saleName, saleId, reasonLabel,
      firstImg: imgs[0]?.url ?? null, firstAlt: imgs[0]?.altText ?? p.name,
    }
  }).filter(Boolean) as any[]

  return (
    <>
      <Navbar />
      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-12">
        <header className="mb-8">
          <p className="text-xs uppercase tracking-[0.18em] text-muted-foreground mb-2">Sales &amp; Deals</p>
          <h1 className="font-display text-4xl md:text-5xl tracking-tight">On Sale Now</h1>
          <p className="mt-3 text-muted-foreground max-w-2xl">
            Every item currently in an active campaign. Discounts apply automatically at checkout.
          </p>
        </header>

        {/* Hero: campaign headline + countdown ONLY — no product cards here.
            The cards used to repeat the first 4 grid products (client report:
            "products duplicated on the sales page"). Every product now
            appears exactly once, in the grid below. */}
        {deals.show && (
          <div className="border-y border-border bg-secondary/40 -mx-4 sm:-mx-6 lg:-mx-8 px-4 sm:px-6 lg:px-8 mb-10">
            <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 py-8 md:py-10">
              <div>
                <p className="eyebrow text-rust mb-3">
                  {deals.kind === 'CLEARANCE' ? 'Sale & Clearance' : 'Sale'}
                </p>
                <h2 className="font-display text-3xl md:text-4xl leading-[1.05] tracking-[-0.015em] text-balance">
                  {deals.headline || 'On Sale Now'}
                </h2>
                {deals.showCountdown && deals.endsAt && (
                  <Countdown endsAt={deals.endsAt} serverNow={new Date().toISOString()} settings={DEFAULT_SETTINGS} />
                )}
              </div>
              {deals.strip && (
                <p className="text-sm text-foreground/55 max-w-xs leading-relaxed md:text-right">
                  {deals.strip}
                </p>
              )}
            </div>
          </div>
        )}

        {rows.length === 0 ? (
          <div className="py-16 text-center">
            <p className="text-lg font-medium mb-2">No active sales right now.</p>
            <p className="text-muted-foreground mb-6">
              New campaigns launch regularly — check back soon, or browse the full catalogue.
            </p>
            <Link
              href="/shop"
              className="inline-flex items-center justify-center rounded-md bg-foreground text-background px-6 py-3 text-sm font-medium hover:opacity-90"
            >
              Shop all products →
            </Link>
          </div>
        ) : (
          <>
            <p className="text-sm text-muted-foreground mb-4">
              {rows.length} product{rows.length === 1 ? '' : 's'} on sale
            </p>
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-x-4 gap-y-8">
              {rows.map((p) => (
                <Link key={p.id} href={`/product/${p.slug}`} className="group block">
                  <div className="aspect-square overflow-hidden rounded-md bg-muted mb-3">
                    {p.firstImg ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={p.firstImg}
                        alt={p.firstAlt}
                        className="h-full w-full object-cover transition group-hover:scale-105"
                      />
                    ) : (
                      <div className="h-full w-full flex items-center justify-center text-xs text-muted-foreground">
                        No image
                      </div>
                    )}
                  </div>
                  {p.categoryName && (
                    <p className="text-[10px] uppercase tracking-[0.15em] text-muted-foreground mb-1">
                      {p.categoryName}
                    </p>
                  )}
                  <h3 className="text-sm font-medium line-clamp-2 mb-2 group-hover:underline">
                    {p.name}
                  </h3>
                  <div className="flex items-center gap-2 mb-1">
                    <Badge variant="destructive" className="text-[10px]">-{p.pct}%</Badge>
                    <span className="text-[11px] text-muted-foreground">{p.reasonLabel || p.saleName}</span>
                  </div>
                  <div className="flex items-baseline gap-2">
                    <span className="font-display text-lg text-foreground">{formatNGN(p.saleP)}</span>
                    <span className="text-sm text-muted-foreground line-through">{formatNGN(p.original)}</span>
                  </div>
                </Link>
              ))}
            </div>
          </>
        )}
      </main>
      <Footer />
    </>
  )
}
