import { notFound } from 'next/navigation'
import { requireAdmin } from '@/lib/session'
import { getMyPermissionCodes } from '@/lib/permissions'
import { query, queryOne, num } from '@/lib/db-pg'
import { AdminLayout } from '@/components/admin/admin-layout'
import { seedDealReasons } from '@/actions/sales'
import { SaleEditor } from './sale-editor'

export const dynamic = 'force-dynamic'

export const metadata = {
  title: 'Edit Campaign',
  robots: { index: false, follow: false },
}

type Params = Promise<{ id: string }>

function toISO(v: any): string | null {
  if (v == null) return null
  if (v instanceof Date) return v.toISOString()
  return typeof v === 'string' ? v : String(v)
}

export default async function SaleDetailPage({ params }: { params: Params }) {
  await requireAdmin()
  const perms = await getMyPermissionCodes()
  const { id } = await params

  // Fetch sale with items (each item has its product + first image + category name)
  // and events (each event has its actor).
  const sale = await queryOne<any>(
    `
    SELECT
      s.*,
      COALESCE(
        (
          SELECT json_agg(
            json_build_object(
              'id', si.id,
              'productId', si."productId",
              'pct', si.pct,
              'reasonId', si."reasonId",
              'reason', si.reason,
              'note', si.note,
              'flawPhotoUrl', si."flawPhotoUrl",
              'normalPrice', si."normalPrice",
              'salePrice', si."salePrice",
              'product', json_build_object(
                'id', p.id,
                'name', p.name,
                'slug', p.slug,
                'price', p.price,
                'firstImageUrl', img."firstImageUrl",
                'category', CASE WHEN c.id IS NOT NULL THEN json_build_object('name', c.name) ELSE NULL END
              )
            )
          )
          FROM "SaleItem" si
          LEFT JOIN "Product" p ON p.id = si."productId"
          LEFT JOIN "Category" c ON c.id = p."categoryId"
          LEFT JOIN LATERAL (
            SELECT pi.url AS "firstImageUrl"
            FROM "ProductImage" pi
            WHERE pi."productId" = p.id
              AND pi.url NOT LIKE 'data:%'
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
  const dealReasons = await query<any>('SELECT * FROM "DealReason" WHERE active = true')

  // Slim product catalogue for the "add products" picker.
  // Keep columns minimal (id, name, price, first image, category) so the RSC
  // payload stays small even with a large catalogue — never SELECT *.
  const catalogue = await query<any>(`
    SELECT p.id, p.name, p.price, p.published,
           img.url AS "imageUrl",
           c.name AS "categoryName"
    FROM "Product" p
    LEFT JOIN "Category" c ON c.id = p."categoryId"
    LEFT JOIN LATERAL (
      SELECT pi.url
      FROM "ProductImage" pi
      WHERE pi."productId" = p.id
        AND pi.url NOT LIKE 'data:%'
      ORDER BY pi.position ASC
      LIMIT 1
    ) img ON true
    ORDER BY p.name ASC
  `)

  // Get deal settings (singleton table)
  const dealSettingsRow = await queryOne<any>('SELECT * FROM "DealSettings" LIMIT 1')
  const dealSettings = dealSettingsRow ?? {
    roundTo: 50,
    minPercent: 5,
    maxPercent: 70,
    ownerOnlyAbove: 50,
    homeMinItems: 3,
    homeMaxCards: 4,
    countdownHours: 72,
    urgentHours: 24,
  }

  const items = Array.isArray(sale.items) ? sale.items : []
  const events = Array.isArray(sale.events) ? sale.events : []

  // Serialise dates for client (SaleEditor expects ISO strings)
  const serialised: any = {
    ...sale,
    startsAt: toISO(sale.startsAt) ?? '',
    endsAt: toISO(sale.endsAt),
    endedAt: toISO(sale.endedAt),
    createdAt: toISO(sale.createdAt) ?? '',
    updatedAt: toISO(sale.updatedAt) ?? '',
    defaultPct: num(sale.defaultPct),
    revision: num(sale.revision),
    items: items.map((it: any) => ({
      ...it,
      product: it.product
        ? {
            ...it.product,
            images: it.product.firstImageUrl
              ? [{ url: it.product.firstImageUrl }]
              : [],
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
      description={`${sale.status ?? ''} · ${items.length} products · ${sale.kind ?? ''}`}
      permissions={perms}
    >
      <SaleEditor
        sale={serialised}
        catalogue={catalogue.map((p: any) => ({
          id: p.id,
          name: p.name,
          price: num(p.price),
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
        canApprove={perms.length === 0 || perms.includes('settings.manage')}
      />
    </AdminLayout>
  )
}
