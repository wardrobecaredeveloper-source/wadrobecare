import { notFound } from 'next/navigation'
import { requireAdmin } from '@/lib/session'
import { getMyPermissionCodes } from '@/lib/permissions'
import { query, queryOne, num } from '@/lib/db-pg'
import { AdminLayout } from '@/components/admin/admin-layout'
import { seedDealReasons } from '@/actions/sales'
import { SaleEditor } from './sale-editor'

export const dynamic = 'force-dynamic'

export const metadata = {
  title: 'Edit Sale/Deal',
  robots: { index: false, follow: false },
}

type Params = Promise<{ id: string }>

function toISO(v: any): string | null {
  if (v == null) return null
  if (v instanceof Date) return v.toISOString()
  return typeof v === 'string' ? v : String(v)
}

function parsePins(s: any): string[] {
  try {
    const parsed = s ? JSON.parse(s) : []
    return Array.isArray(parsed) ? parsed.map(String) : []
  } catch {
    return []
  }
}

export default async function SaleDetailPage({ params }: { params: Params }) {
  const user = await requireAdmin()
  const perms = await getMyPermissionCodes()
  const { id } = await params

  // Fetch the sale with items (each item's product carries stock, delivery
  // weight and price range so the Review panel can run the client's full
  // check suite in the browser — the server re-runs it on every action).
  const sale = await queryOne<any>(
    `
    SELECT
      s.*,
      COALESCE(
        (
          SELECT json_agg(
            json_build_object(
              'productId', si."productId",
              'pct', si.pct,
              'reasonId', si."reasonId",
              'reason', si.reason,
              'note', si.note,
              'flawPhotoUrl', si."flawPhotoUrl",
              'product', json_build_object(
                'id', p.id,
                'name', p.name,
                'price', p.price,
                'priceLow', COALESCE(vrng."priceLow", p.price),
                'priceHigh', COALESCE(vrng."priceHigh", p.price),
                'stock', COALESCE(vrng."stock", 0),
                'weightG', CASE WHEN p."weightKg" IS NULL THEN NULL ELSE ROUND(p."weightKg" * 1000)::int END,
                'imageUrl', img."firstImageUrl",
                'categoryName', c.name
              )
            )
          )
          FROM "SaleItem" si
          LEFT JOIN "Product" p ON p.id = si."productId"
          LEFT JOIN "Category" c ON c.id = p."categoryId"
          LEFT JOIN LATERAL (
            SELECT MIN(pv.price) AS "priceLow", MAX(pv.price) AS "priceHigh",
                   COALESCE(SUM(pv.stock), 0) AS "stock"
            FROM "ProductVariant" pv WHERE pv."productId" = p.id
          ) vrng ON true
          LEFT JOIN LATERAL (
            -- data: URI rows are rewritten to the /api/product-images/<id>
            -- proxy (2026-12-31: products with only base64-stored images
            -- previously showed NO thumbnail in the sale items list —
            -- same fix as the picker catalogue below)
            SELECT CASE WHEN pi.url LIKE 'data:%' THEN '/api/product-images/' || pi.id ELSE pi.url END AS "firstImageUrl"
            FROM "ProductImage" pi
            WHERE pi."productId" = p.id
            ORDER BY pi.position ASC
            LIMIT 1
          ) img ON true
          WHERE si."saleId" = s.id
        ),
        '[]'
      ) AS items,
      COALESCE(
        (
          SELECT json_agg(
            json_build_object(
              'id', se.id,
              'text', se.text,
              'createdAt', se."createdAt",
              'actor', CASE WHEN au.id IS NOT NULL THEN json_build_object('name', au.name, 'email', au.email) ELSE NULL END
            )
            ORDER BY se."createdAt" DESC
          )
          FROM "SaleEvent" se
          LEFT JOIN "User" au ON au.id = se."actorId"
          WHERE se."saleId" = s.id
        ),
        '[]'
      ) AS events
    FROM "Sale" s
    WHERE s.id = $1
    `,
    [id],
  )

  if (!sale) notFound()

  // Get deal reasons (auto-seed the defaults the first time they are missing)
  await seedDealReasons()
  const dealReasons = await query<any>('SELECT id, label, type, "returnRule" FROM "DealReason" WHERE active = true')

  // Slim catalogue for the "add products" picker, with the fields the
  // review checks need (stock, delivery weight). Never SELECT *.
  const catalogue = await query<any>(`
    SELECT p.id, p.name, p."weightKg", p.price, p.published,
           img.url AS "imageUrl",
           c.name AS "categoryName",
           COALESCE(vrng."priceLow", p.price) AS "priceLow",
           COALESCE(vrng."priceHigh", p.price) AS "priceHigh",
           COALESCE(vrng."stock", 0) AS "stock"
    FROM "Product" p
    LEFT JOIN "Category" c ON c.id = p."categoryId"
    LEFT JOIN LATERAL (
      SELECT MIN(pv.price) AS "priceLow", MAX(pv.price) AS "priceHigh",
             COALESCE(SUM(pv.stock), 0) AS "stock"
      FROM "ProductVariant" pv WHERE pv."productId" = p.id
    ) vrng ON true
    LEFT JOIN LATERAL (
      -- 2026-12-31 fix (client video): most picker rows showed no picture
      -- because their images are stored as base64 data: URIs, which the old
      -- query filtered out entirely. Rewrite them to the image proxy route
      -- instead — every product row now carries a real thumbnail URL and
      -- the base64 blobs never ride along in the page payload.
      SELECT CASE WHEN pi.url LIKE 'data:%' THEN '/api/product-images/' || pi.id ELSE pi.url END AS url
      FROM "ProductImage" pi
      WHERE pi."productId" = p.id
      ORDER BY pi.position ASC
      LIMIT 1
    ) img ON true
    ORDER BY p.name ASC
  `)

  // Other sales (lightweight: times + product ids) for conflict warnings
  const otherSales = await query<any>(`
    SELECT s.id, s.name, s.kind, s.status, s."startsAt", s."endsAt", s."endedAt",
           COALESCE((
             SELECT json_agg(si."productId")
             FROM "SaleItem" si WHERE si."saleId" = s.id
           ), '[]') AS "productIds"
    FROM "Sale" s
    WHERE s.id <> $1 AND s.status NOT IN ('ENDED')
    ORDER BY s."createdAt" DESC
  `, [id]).catch(() => [] as any[])

  // Deal settings (singleton table; defaults match the schema)
  const dealSettingsRow = await queryOne<any>('SELECT * FROM "DealSettings" LIMIT 1')
  const dealSettings = {
    roundTo: num(dealSettingsRow?.roundTo ?? 50),
    minPercent: num(dealSettingsRow?.minPercent ?? 5),
    maxPercent: num(dealSettingsRow?.maxPercent ?? 70),
    ownerOnlyAbove: num(dealSettingsRow?.ownerOnlyAbove ?? 50),
    homeMinItems: num(dealSettingsRow?.homeMinItems ?? 3),
    homeMaxCards: num(dealSettingsRow?.homeMaxCards ?? 4),
    countdownHours: num(dealSettingsRow?.countdownHours ?? 72),
    urgentHours: num(dealSettingsRow?.urgentHours ?? 24),
  }

  const items = Array.isArray(sale.items) ? sale.items : []
  const events = Array.isArray(sale.events) ? sale.events : []

  // Role mapping (the client's mockup): ADMIN = owner; manager-class staff =
  // merchandiser; everyone else view-only.
  const myRole: 'OWNER' | 'MERCHANDISER' | 'FRONTDESK' =
    user.role === 'ADMIN'
      ? 'OWNER'
      : ['MANAGER', 'SALES', 'CONTENT_MANAGER', 'INVENTORY_MANAGER'].includes(user.role)
        ? 'MERCHANDISER'
        : 'FRONTDESK'

  // Serialise for the client editor
  const serialised: any = {
    id: sale.id,
    name: sale.name ?? '',
    kind: sale.kind === 'CLEARANCE' ? 'CLEARANCE' : 'CAMPAIGN',
    status: sale.status,
    startsAt: toISO(sale.startsAt) ?? '',
    endsAt: toISO(sale.endsAt),
    endedAt: toISO(sale.endedAt),
    defaultPct: num(sale.defaultPct),
    home: !!sale.home,
    countdown: !!sale.countdown,
    allowFlawOnHome: !!sale.allowFlawOnHome,
    bundleSavingOnSale: !!sale.bundleSavingOnSale,
    blockPromoCodes: !!sale.blockPromoCodes,
    headline: sale.headline ?? '',
    subheadline: sale.subheadline ?? '',
    announcement: sale.announcement ?? '',
    sentBackNote: sale.sentBackNote ?? null,
    revision: num(sale.revision),
    pins: parsePins(sale.pins),
    items: items.map((it: any) => ({
      id: it.productId,
      productId: it.productId,
      pct: it.pct != null ? num(it.pct) : null,
      reasonId: it.reasonId ?? null,
      reason: it.reason ?? null,
      note: it.note ?? '',
      flawPhotoUrl: it.flawPhotoUrl ?? null,
      product: it.product
        ? {
            ...it.product,
            price: num(it.product.price),
            priceLow: num(it.product.priceLow),
            priceHigh: num(it.product.priceHigh),
            stock: num(it.product.stock),
            weightG: it.product.weightG != null ? num(it.product.weightG) : null,
            imageUrl: it.product.imageUrl ?? null,
            categoryName: it.product.categoryName ?? null,
          }
        : null,
    })),
    events: events.map((e: any) => ({
      ...e,
      createdAt: toISO(e.createdAt) ?? '',
    })),
  }

  return (
    <AdminLayout
      title={sale.name}
      description={`${serialised.status ?? ''} · ${items.length} products · ${serialised.kind === 'CLEARANCE' ? 'Clearance' : 'Timed sale'}`}
      permissions={perms}
    >
      <SaleEditor
        sale={serialised}
        catalogue={catalogue.map((p: any) => ({
          id: p.id,
          name: p.name,
          price: num(p.price),
          priceLow: num(p.priceLow),
          priceHigh: num(p.priceHigh),
          stock: num(p.stock),
          weightG: p.weightKg != null ? Math.round(num(p.weightKg) * 1000) : null,
          published: !!p.published,
          imageUrl: p.imageUrl ?? null,
          categoryName: p.categoryName ?? null,
        }))}
        dealReasons={dealReasons.map((r: any) => ({
          id: r.id,
          label: r.label,
          type: r.type,
          returnRule: r.returnRule,
        }))}
        dealSettings={dealSettings}
        others={(otherSales ?? []).map((o: any) => ({
          id: o.id,
          name: o.name,
          kind: o.kind === 'CLEARANCE' ? 'CLEARANCE' : 'CAMPAIGN',
          status: o.status,
          startsAt: toISO(o.startsAt),
          endsAt: toISO(o.endsAt),
          endedAt: toISO(o.endedAt),
          productIds: Array.isArray(o.productIds) ? o.productIds : [],
        }))}
        myRole={myRole}
      />
    </AdminLayout>
  )
}
