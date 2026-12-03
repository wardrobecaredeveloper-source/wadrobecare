import { notFound } from 'next/navigation'
import { Phone, Mail, MapPin } from 'lucide-react'
import { requireAdmin } from '@/lib/session'
import { getMyPermissionCodes } from '@/lib/permissions'
import { query, queryOne, num } from '@/lib/db-pg'
import { AdminLayout } from '@/components/admin/admin-layout'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@/components/ui/tabs'
import { CustomerNotes } from '@/components/admin/customer-notes'
import { OrderStatusBadge } from '@/components/admin/order-status-badge'
import { formatNGN, formatDate, formatDateShort } from '@/lib/format'

export const dynamic = 'force-dynamic'

export const metadata = {
  title: 'Customer',
  robots: { index: false, follow: false },
}

function toISO(v: any): string | null {
  if (v == null) return null
  if (v instanceof Date) return v.toISOString()
  return typeof v === 'string' ? v : String(v)
}

export default async function AdminCustomerDetailPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  await requireAdmin()
  const perms = await getMyPermissionCodes()
  const { id } = await params

  // Fetch the customer with all relations as JSON arrays
  const customer = await queryOne<any>(
    `
    SELECT
      u.*,
      COALESCE(
        (
          SELECT json_agg(
            json_build_object(
              'id', o.id,
              'orderNumber', o."orderNumber",
              'total', o.total,
              'status', o.status,
              'createdAt', o."createdAt",
              'items', COALESCE((
                SELECT json_agg(json_build_object('id', oi.id))
                FROM "OrderItem" oi WHERE oi."orderId" = o.id
              ), '[]')
            )
            ORDER BY o."createdAt" DESC
          )
          FROM "Order" o
          WHERE o."userId" = u.id
        ),
        '[]'
      ) AS orders,
      COALESCE(
        (
          SELECT json_agg(json_build_object('id', a.id, 'fullName', a."fullName", 'phone', a.phone, 'address', a.address, 'landmark', a.landmark, 'city', a.city, 'state', a.state, 'isDefault', a."isDefault"))
          FROM "Address" a
          WHERE a."userId" = u.id
        ),
        '[]'
      ) AS addresses,
      COALESCE(
        (
          SELECT json_agg(
            json_build_object(
              'id', r.id,
              'rating', r.rating,
              'title', r.title,
              'comment', r.comment,
              'createdAt', r."createdAt",
              'verified', r.verified,
              'published', r.published,
              'product', json_build_object('name', p.name)
            )
          )
          FROM "Review" r
          LEFT JOIN "Product" p ON p.id = r."productId"
          WHERE r."userId" = u.id
        ),
        '[]'
      ) AS reviews,
      COALESCE(
        (
          SELECT json_agg(
            json_build_object(
              'id', cn.id,
              'body', cn.body,
              'pinned', cn.pinned,
              'createdAt', cn."createdAt",
              'author', CASE WHEN au.id IS NOT NULL THEN json_build_object('name', au.name) ELSE NULL END
            )
          )
          FROM "CustomerNote" cn
          LEFT JOIN "User" au ON au.id = cn."authorId"
          WHERE cn."customerId" = u.id
        ),
        '[]'
      ) AS "customerNotes"
    FROM "User" u
    WHERE u.id = $1
    `,
    [id],
  )

  if (!customer) notFound()

  // Audit entries for this user
  const auditEntries = await query<any>(
    `
    SELECT al.*, u.name AS "actorName", u.role AS "actorRole"
    FROM "AuditLog" al
    LEFT JOIN "User" u ON al."actorId" = u.id
    WHERE al."actorId" = $1
    ORDER BY al."createdAt" DESC
    LIMIT 100
    `,
    [id],
  )

  const orders = Array.isArray(customer.orders) ? customer.orders : []
  const addresses = Array.isArray(customer.addresses) ? customer.addresses : []
  const reviews = Array.isArray(customer.reviews) ? customer.reviews : []
  const customerNotes = Array.isArray(customer.customerNotes) ? customer.customerNotes : []

  const validOrders = orders.filter((o: any) => o.status !== 'CANCELLED')
  const lifetimeSpend = validOrders.reduce((s: number, o: any) => s + num(o.total), 0)
  const lastOrder = orders[0] ?? null

  const serializedNotes = customerNotes.map((n: any) => ({
    id: n.id,
    body: n.body ?? '',
    pinned: !!n.pinned,
    authorName: n.author?.name ?? 'Unknown',
    createdAt: toISO(n.createdAt) ?? '',
  }))

  return (
    <AdminLayout
      title={customer.name ?? customer.email}
      description={customer.email}
      permissions={perms}
    >
      <div className="flex flex-col gap-6">
        {/* Customer info */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <Card className="p-4">
            <p className="label-uppercase text-muted-foreground">Lifetime Spend</p>
            <p className="font-display text-3xl mt-2">{formatNGN(lifetimeSpend)}</p>
          </Card>
          <Card className="p-4">
            <p className="label-uppercase text-muted-foreground">Total Orders</p>
            <p className="font-display text-3xl mt-2">{orders.length}</p>
          </Card>
          <Card className="p-4">
            <p className="label-uppercase text-muted-foreground">Last Order</p>
            <p className="font-display text-base mt-2">
              {lastOrder ? formatDateShort(toISO(lastOrder.createdAt) ?? lastOrder.createdAt) : '—'}
            </p>
            {lastOrder && (
              <p className="text-xs text-muted-foreground mt-1">
                {lastOrder.orderNumber} · {formatNGN(num(lastOrder.total))}
              </p>
            )}
          </Card>
        </div>

        <Card>
          <CardHeader className="border-b border-border">
            <CardTitle className="font-display text-lg">Contact</CardTitle>
          </CardHeader>
          <CardContent className="p-6 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div>
              <p className="label-uppercase text-[10px] text-muted-foreground/70">Name</p>
              <p className="text-sm font-medium">{customer.name ?? '—'}</p>
            </div>
            <div>
              <p className="label-uppercase text-[10px] text-muted-foreground/70 flex items-center gap-1">
                <Mail className="size-3" /> Email
              </p>
              <p className="text-sm font-medium truncate">{customer.email}</p>
            </div>
            <div>
              <p className="label-uppercase text-[10px] text-muted-foreground/70 flex items-center gap-1">
                <Phone className="size-3" /> Phone
              </p>
              <p className="text-sm font-medium">{customer.phone ?? '—'}</p>
            </div>
            <div>
              <p className="label-uppercase text-[10px] text-muted-foreground/70">Joined</p>
              <p className="text-sm font-medium">{formatDate(toISO(customer.createdAt) ?? customer.createdAt)}</p>
            </div>
          </CardContent>
        </Card>

        <Tabs defaultValue="orders">
          <TabsList className="flex flex-wrap h-auto">
            <TabsTrigger value="orders">Orders ({orders.length})</TabsTrigger>
            <TabsTrigger value="addresses">Addresses ({addresses.length})</TabsTrigger>
            <TabsTrigger value="reviews">Reviews ({reviews.length})</TabsTrigger>
            <TabsTrigger value="notes">Notes ({customerNotes.length})</TabsTrigger>
            <TabsTrigger value="activity">Activity ({auditEntries.length})</TabsTrigger>
          </TabsList>

          {/* Orders */}
          <TabsContent value="orders">
            <Card>
              <CardContent className="p-0">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="pl-6">Order</TableHead>
                      <TableHead className="text-right">Items</TableHead>
                      <TableHead className="text-right">Total</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead className="pr-6 text-right">Date</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {orders.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={5} className="py-12 text-center text-muted-foreground">
                          No orders yet.
                        </TableCell>
                      </TableRow>
                    ) : (
                      orders.map((o: any) => (
                        <TableRow key={o.id}>
                          <TableCell className="pl-6 font-mono text-sm">{o.orderNumber}</TableCell>
                          <TableCell className="text-right tabular-nums">
                            {Array.isArray(o.items) ? o.items.length : 0}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {formatNGN(num(o.total))}
                          </TableCell>
                          <TableCell>
                            <OrderStatusBadge status={o.status} />
                          </TableCell>
                          <TableCell className="pr-6 text-right text-sm text-muted-foreground">
                            {formatDateShort(toISO(o.createdAt) ?? o.createdAt)}
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </TabsContent>

          {/* Addresses */}
          <TabsContent value="addresses">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {addresses.length === 0 ? (
                <Card>
                  <CardContent className="p-8 text-center text-muted-foreground">
                    <MapPin className="size-6 mx-auto mb-2 opacity-50" />
                    No saved addresses.
                  </CardContent>
                </Card>
              ) : (
                addresses.map((a: any) => (
                  <Card key={a.id}>
                    <CardContent className="p-4 flex flex-col gap-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-sm">{a.fullName ?? '—'}</span>
                        {a.isDefault && (
                          <Badge variant="outline" className="bg-emerald-50 text-emerald-900 border-emerald-200">
                            Default
                          </Badge>
                        )}
                      </div>
                      <p className="text-sm">{a.phone ?? '—'}</p>
                      <p className="text-sm text-muted-foreground">
                        {a.address ?? '—'}{a.landmark ? `, ${a.landmark}` : ''}<br />
                        {a.city ?? '—'}, {a.state ?? '—'}
                      </p>
                    </CardContent>
                  </Card>
                ))
              )}
            </div>
          </TabsContent>

          {/* Reviews */}
          <TabsContent value="reviews">
            <div className="flex flex-col gap-3">
              {reviews.length === 0 ? (
                <Card>
                  <CardContent className="p-8 text-center text-muted-foreground">
                    No reviews yet.
                  </CardContent>
                </Card>
              ) : (
                reviews.map((r: any) => (
                  <Card key={r.id}>
                    <CardContent className="p-4 flex flex-col gap-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-sm">{r.product?.name ?? '—'}</span>
                        <Badge variant="outline" className="text-xs">
                          {r.rating} ★
                        </Badge>
                      </div>
                      {r.title && <p className="text-sm font-medium">{r.title}</p>}
                      {r.comment && (
                        <p className="text-sm text-muted-foreground">{r.comment}</p>
                      )}
                      <p className="text-xs text-muted-foreground mt-1">
                        {formatDateShort(toISO(r.createdAt) ?? r.createdAt)}
                        {r.verified ? ' · verified' : ''}
                        {!r.published ? ' · hidden' : ''}
                      </p>
                    </CardContent>
                  </Card>
                ))
              )}
            </div>
          </TabsContent>

          {/* Notes */}
          <TabsContent value="notes">
            <CustomerNotes customerId={customer.id} notes={serializedNotes} />
          </TabsContent>

          {/* Activity */}
          <TabsContent value="activity">
            <Card>
              <CardContent className="p-0">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="pl-6">Time</TableHead>
                      <TableHead>Actor</TableHead>
                      <TableHead>Action</TableHead>
                      <TableHead className="pr-6">Description</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {auditEntries.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={4} className="py-12 text-center text-muted-foreground">
                          No activity recorded.
                        </TableCell>
                      </TableRow>
                    ) : (
                      auditEntries.map((l) => (
                        <TableRow key={l.id}>
                          <TableCell className="pl-6 text-sm">
                            <div className="flex flex-col">
                              <span>{formatDateShort(l.createdAt)}</span>
                              <span className="text-xs text-muted-foreground">
                                {(l.createdAt instanceof Date ? l.createdAt : new Date(l.createdAt)).toLocaleTimeString('en-NG', {
                                  hour: '2-digit',
                                  minute: '2-digit',
                                })}
                              </span>
                            </div>
                          </TableCell>
                          <TableCell className="text-sm">
                            {l.actorName ?? 'Unknown'}
                            {l.actorRole && (
                              <Badge variant="outline" className="ml-1.5 text-[10px]">
                                {l.actorRole}
                              </Badge>
                            )}
                          </TableCell>
                          <TableCell>
                            <span className="font-mono text-xs px-2 py-0.5 rounded bg-secondary">
                              {l.action}
                            </span>
                          </TableCell>
                          <TableCell className="pr-6 text-sm text-muted-foreground">
                            {l.description ?? ''}
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </div>
    </AdminLayout>
  )
}
