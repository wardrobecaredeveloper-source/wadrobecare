import { notFound } from 'next/navigation'
import { requireAdmin } from '@/lib/session'
import { getMyPermissionCodes } from '@/lib/permissions'
import { query, queryOne, num } from '@/lib/db-pg'
import { AdminLayout } from '@/components/admin/admin-layout'
import { Card, CardContent } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { formatNGN } from '@/lib/format'

export const dynamic = 'force-dynamic'

export const metadata = {
  title: 'Campaign Results',
  robots: { index: false, follow: false },
}

type Params = Promise<{ id: string }>

export default async function SaleResultsPage({ params }: { params: Params }) {
  await requireAdmin()
  const perms = await getMyPermissionCodes()
  const { id } = await params

  // Fetch the sale with items (each item has product + variants + first image) and events
  const sale = await queryOne<any>(
    `
    SELECT
      s.*,
      COALESCE((
        SELECT json_agg(
          json_build_object(
            'id', si.id,
            'productId', si."productId",
            'pct', si.pct,
            'product', json_build_object(
              'id', p.id,
              'name', p.name,
              'slug', p.slug,
              'price', p.price,
              'images', COALESCE((
                SELECT json_agg(json_build_object('url', pi.url))
                FROM "ProductImage" pi
                WHERE pi."productId" = p.id
                ORDER BY pi.position ASC
                LIMIT 1
              ), '[]'),
              'variants', COALESCE((
                SELECT json_agg(json_build_object('stock', pv.stock))
                FROM "ProductVariant" pv
                WHERE pv."productId" = p.id
              ), '[]')
            )
          )
        )
        FROM "SaleItem" si
        LEFT JOIN "Product" p ON p.id = si."productId"
        WHERE si."saleId" = s.id
      ), '[]') AS items,
      COALESCE((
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
      ), '[]') AS events
    FROM "Sale" s
    WHERE s.id = $1
    `,
    [id],
  )

  if (!sale) notFound()

  const items: any[] = Array.isArray(sale.items) ? sale.items : []
  const events: any[] = Array.isArray(sale.events) ? sale.events : []
  const defaultPct = num(sale.defaultPct)

  // Aggregate performance per product from all OrderItem rows.
  const productIds = items.map((i) => `'${i.productId}'`).join(',')
  let orderItems: any[] = []
  if (productIds) {
    orderItems = await query<any>(
      `SELECT "productId", quantity, "totalPrice" FROM "OrderItem" WHERE "productId" IN (${productIds})`,
    )
  }

  const productPerf = new Map<string, { unitsSold: number; revenue: number }>()
  for (const oi of orderItems) {
    const existing = productPerf.get(oi.productId) ?? { unitsSold: 0, revenue: 0 }
    existing.unitsSold += num(oi.quantity)
    existing.revenue += num(oi.totalPrice)
    productPerf.set(oi.productId, existing)
  }

  const totalUnitsSold = orderItems.reduce((s, oi) => s + num(oi.quantity), 0)
  const totalRevenue = orderItems.reduce((s, oi) => s + num(oi.totalPrice), 0)

  // Identify low stock and sold-out products
  const lowStock = items.filter((i) => {
    const variants: any[] = Array.isArray(i.product?.variants) ? i.product.variants : []
    const totalStock = variants.reduce((s, v) => s + num(v.stock), 0)
    return totalStock > 0 && totalStock <= 5
  })
  const soldOut = items.filter((i) => {
    const variants: any[] = Array.isArray(i.product?.variants) ? i.product.variants : []
    const totalStock = variants.reduce((s, v) => s + num(v.stock), 0)
    return totalStock === 0
  })

  return (
    <AdminLayout
      title={`${sale.name} — Results`}
      description={`${sale.status ?? ''} · ${items.length} products`}
      permissions={perms}
    >
      <div className="p-6 space-y-6">
        {/* KPI cards */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <Card>
            <CardContent className="p-4">
              <p className="text-[10px] uppercase tracking-[0.15em] text-muted-foreground">Units Sold</p>
              <p className="font-display text-2xl mt-1">{totalUnitsSold}</p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-4">
              <p className="text-[10px] uppercase tracking-[0.15em] text-muted-foreground">Revenue</p>
              <p className="font-display text-2xl mt-1 text-green-700">{formatNGN(totalRevenue)}</p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-4">
              <p className="text-[10px] uppercase tracking-[0.15em] text-muted-foreground">Low Stock</p>
              <p className="font-display text-2xl mt-1 text-amber-600">{lowStock.length}</p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-4">
              <p className="text-[10px] uppercase tracking-[0.15em] text-muted-foreground">Sold Out</p>
              <p className="font-display text-2xl mt-1 text-red-600">{soldOut.length}</p>
            </CardContent>
          </Card>
        </div>

        {/* Per-product performance table */}
        <Card>
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-xs uppercase text-muted-foreground border-b">
                  <tr>
                    <th className="text-left p-3">Product</th>
                    <th className="text-right p-3">Original Price</th>
                    <th className="text-right p-3">Campaign Price</th>
                    <th className="text-right p-3">Discount</th>
                    <th className="text-right p-3">Units Sold</th>
                    <th className="text-right p-3">Stock Left</th>
                    <th className="text-right p-3">Revenue</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => {
                    const variants: any[] = Array.isArray(item.product?.variants) ? item.product.variants : []
                    const perf = productPerf.get(item.productId) ?? { unitsSold: 0, revenue: 0 }
                    const totalStock = variants.reduce((s, v) => s + num(v.stock), 0)
                    const pct = item.pct ?? defaultPct
                    const productPrice = num(item.product?.price)
                    const campaignPrice = Math.round((productPrice * (1 - pct / 100)) / 50) * 50
                    const images: any[] = Array.isArray(item.product?.images) ? item.product.images : []
                    return (
                      <tr key={item.id} className="border-b last:border-0">
                        <td className="p-3">
                          <div className="flex items-center gap-2">
                            {images[0] ? (
                              <img src={images[0].url} alt={item.product?.name ?? ''} className="h-8 w-8 rounded object-cover" />
                            ) : <div className="h-8 w-8 rounded bg-muted" />}
                            <span className="font-medium">{item.product?.name ?? '—'}</span>
                          </div>
                        </td>
                        <td className="p-3 text-right tabular-nums text-muted-foreground line-through">
                          {formatNGN(productPrice)}
                        </td>
                        <td className="p-3 text-right tabular-nums font-medium text-red-600">
                          {formatNGN(campaignPrice)}
                        </td>
                        <td className="p-3 text-right">
                          <Badge variant="outline">{pct}%</Badge>
                        </td>
                        <td className="p-3 text-right tabular-nums">{perf.unitsSold}</td>
                        <td className="p-3 text-right tabular-nums">
                          {totalStock === 0 ? (
                            <Badge variant="destructive">Sold out</Badge>
                          ) : totalStock <= 5 ? (
                            <Badge className="bg-amber-100 text-amber-800">{totalStock} left</Badge>
                          ) : (
                            <span>{totalStock}</span>
                          )}
                        </td>
                        <td className="p-3 text-right tabular-nums font-medium">
                          {formatNGN(perf.revenue)}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>

        {/* Activity log */}
        <div>
          <h3 className="font-display text-lg mb-3">Activity Log</h3>
          <div className="space-y-2 max-w-2xl">
            {events.length === 0 ? (
              <p className="text-sm text-muted-foreground py-4">No activity yet.</p>
            ) : (
              events.map((e) => (
                <div key={e.id} className="flex gap-3 border-b last:border-0 py-2">
                  <div className="text-xs text-muted-foreground whitespace-nowrap">
                    {(e.createdAt instanceof Date ? e.createdAt : new Date(e.createdAt)).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' })}
                  </div>
                  <div className="text-sm flex-1">
                    {e.text}
                    {e.actor && <span className="text-xs text-muted-foreground"> — {e.actor.name || e.actor.email}</span>}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </AdminLayout>
  )
}
