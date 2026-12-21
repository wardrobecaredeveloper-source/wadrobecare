import Link from 'next/link'
import { requireAdmin } from '@/lib/session'
import { getMyPermissionCodes } from '@/lib/permissions'
import { query, queryOne } from '@/lib/db-pg'
import { formatNGN, formatDateShort } from '@/lib/format'
import { AdminLayout } from '@/components/admin/admin-layout'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { OrderStatusBadge } from '@/components/admin/order-status-badge'
import {
  OrderRowActions,
  OrderAutoOpener,
} from '@/components/admin/order-row-actions'
import { AdminHeaderToolbar } from '@/components/admin/admin-header-toolbar'
import { AdminSearchTrigger } from '@/components/admin/admin-search-trigger'
import type { OrderWithDetails } from '@/components/admin/order-detail-dialog'

export const dynamic = 'force-dynamic'

export const metadata = {
  title: 'Orders',
  robots: { index: false, follow: false },
}

const STATUS_TABS = [
  { value: 'ALL', label: 'All' },
  { value: 'PENDING', label: 'Pending' },
  { value: 'PAID', label: 'Paid' },
  { value: 'PROCESSING', label: 'Processing' },
  { value: 'READY_FOR_DISPATCH', label: 'Ready' },
  { value: 'SHIPPED', label: 'Shipped' },
  { value: 'DELIVERED', label: 'Delivered' },
  { value: 'CANCELLED', label: 'Cancelled' },
]

export default async function AdminOrdersPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; order?: string }>
}) {
  await requireAdmin()
  const perms = await getMyPermissionCodes()
  const { status, order: focusOrder } = await searchParams
  const admin = await requireAdmin()
  const myNotifications = await query('SELECT id, type, title, body, link, read, "createdAt" FROM "Notification" WHERE "recipientId" = $1 ORDER BY "createdAt" DESC LIMIT 20', [admin]);
  const notifs = myNotifications.map((n) => ({ ...n, createdAt: (n.createdAt instanceof Date ? n.createdAt.toISOString() : n.createdAt) }))
  const activeStatus = (status ?? 'ALL').toUpperCase()

  // Orders with items + status history attached as json_agg subqueries
  // (one trip instead of reading Prisma relations that raw pg rows never
  // had — that's what 500'd this page). Capped at the 200 most recent —
  // unbounded growth here was also a DB-egress risk.
  const orders = await query<any>(`
    SELECT o.*,
      COALESCE((
        SELECT json_agg(json_build_object(
          'id', oi.id, 'productName', oi."productName", 'productSlug', oi."productSlug",
          'productImage', oi."productImage", 'size', oi.size, 'color', oi.color, 'sku', oi.sku,
          'unitPrice', oi."unitPrice", 'quantity', oi.quantity, 'totalPrice', oi."totalPrice",
          'createdAt', oi."createdAt"
        ) ORDER BY oi."createdAt" ASC)
        FROM "OrderItem" oi WHERE oi."orderId" = o.id
      ), '[]') AS items,
      COALESCE((
        SELECT json_agg(json_build_object(
          'id', h.id, 'status', h.status, 'note', h.note, 'createdAt', h."createdAt"
        ) ORDER BY h."createdAt" ASC)
        FROM "OrderStatusHistory" h WHERE h."orderId" = o.id
      ), '[]') AS "statusHistory"
    FROM "Order" o
    ORDER BY o."createdAt" DESC
    LIMIT 200
  `)

  const serializedOrders: OrderWithDetails[] = orders.map((o) => ({
    ...o,
    createdAt: (o.createdAt instanceof Date ? o.createdAt.toISOString() : o.createdAt),
    items: Array.isArray(o.items) ? o.items : [],
    statusHistory: (Array.isArray(o.statusHistory) ? o.statusHistory : []).map((h: any) => ({
      ...h,
      createdAt: (h.createdAt instanceof Date ? h.createdAt.toISOString() : h.createdAt),
    })),
  }))

  const focusOrderObj = focusOrder
    ? serializedOrders.find((o) => o.orderNumber === focusOrder.toUpperCase()) ?? null
    : null

  // Status counts for tab badges — one GROUP BY (the old code did a SECOND
  // full-table scan and then read a nonexistent _count field off it).
  const statusCountRows = await query<any>(
    'SELECT status, COUNT(*) AS c FROM "Order" GROUP BY status',
  )
  const countMap = new Map(statusCountRows.map((r) => [r.status, Number(r.c)]))
  const totalOrders = statusCountRows.reduce((s, r) => s + Number(r.c), 0)

  return (
    <AdminLayout
      title="Orders"
      description={`${totalOrders} order${totalOrders === 1 ? '' : 's'}${totalOrders > orders.length ? ` (showing latest 200)` : ''}`}
      permissions={perms}
      headerExtras={
        <div className="flex items-center gap-1">
          <Button asChild variant="outline" size="sm">
            <Link href="/admin/orders/console">Console view</Link>
          </Button>
          <AdminSearchTrigger />
          <AdminHeaderToolbar notifications={notifs} />
        </div>
      }
    >
      <div className="flex flex-col gap-6">
        {/* Status filter tabs */}
        <div className="flex flex-wrap gap-2">
          {STATUS_TABS.map((tab) => {
            const isActive = activeStatus === tab.value
            const href =
              tab.value === 'ALL'
                ? '/admin/orders'
                : `/admin/orders?status=${tab.value}`
            const count =
              tab.value === 'ALL'
                ? totalOrders
                : countMap.get(tab.value as any) ?? 0
            return (
              <Button
                key={tab.value}
                asChild
                variant={isActive ? 'default' : 'outline'}
                size="sm"
              >
                <Link href={href}>
                  {tab.label}
                  <span
                    className={
                      'ml-1.5 text-xs ' +
                      (isActive ? 'text-background/70' : 'text-muted-foreground')
                    }
                  >
                    {count}
                  </span>
                </Link>
              </Button>
            )
          })}
        </div>

        {/* Orders table */}
        <Card>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-6">Order</TableHead>
                  <TableHead>Customer</TableHead>
                  <TableHead className="text-right">Items</TableHead>
                  <TableHead className="text-right">Total</TableHead>
                  <TableHead>Payment</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Date</TableHead>
                  <TableHead className="pr-6 text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {orders.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={8} className="py-16 text-center text-muted-foreground">
                      No orders{activeStatus !== 'ALL' ? ` with status "${activeStatus}"` : ''} yet.
                    </TableCell>
                  </TableRow>
                ) : (
                  orders.map((o, i) => (
                    <TableRow key={o.id}>
                      <TableCell className="pl-6 font-medium">
                        {o.orderNumber}
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-col">
                          <span className="text-sm">{o.customerName}</span>
                          <span className="text-xs text-muted-foreground">{o.email}</span>
                        </div>
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {(Array.isArray(o.items) ? o.items : []).length}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {formatNGN(o.total)}
                      </TableCell>
                      <TableCell>
                        <span className="text-xs uppercase tracking-wide text-muted-foreground">
                          {o.paymentStatus}
                        </span>
                      </TableCell>
                      <TableCell>
                        <OrderStatusBadge status={o.status} />
                      </TableCell>
                      <TableCell className="text-right text-sm text-muted-foreground">
                        {formatDateShort(o.createdAt)}
                      </TableCell>
                      <TableCell className="pr-6 text-right">
                        <OrderRowActions order={serializedOrders[i]} />
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>

        {focusOrderObj && <OrderAutoOpener order={focusOrderObj} />}
      </div>
    </AdminLayout>
  )
}
