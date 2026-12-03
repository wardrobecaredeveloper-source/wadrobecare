import { notFound } from 'next/navigation'
import Link from 'next/link'
import { requireAdmin } from '@/lib/session'
import { getMyPermissionCodes } from '@/lib/permissions'
import { query, queryOne, num } from '@/lib/db-pg'
import { AdminLayout } from '@/components/admin/admin-layout'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { TrackingForm } from '@/components/admin/forms/tracking-form'
import { OrderStatusBadge } from '@/components/admin/order-status-badge'
import { OrderPrintActions } from '@/components/admin/orders/order-print-actions'
import { formatNGN, formatDate, formatDateShort } from '@/lib/format'

export const dynamic = 'force-dynamic'

export const metadata = {
  title: 'Order Detail',
  robots: { index: false, follow: false },
}

const REFUND_STATUS_STYLES: Record<string, string> = {
  PENDING: 'bg-amber-50 text-amber-900 border-amber-200',
  SUCCESS: 'bg-emerald-50 text-emerald-900 border-emerald-200',
  FAILED: 'bg-red-50 text-red-900 border-red-200',
  PARTIAL: 'bg-stone-100 text-stone-800 border-stone-200',
}

function toISO(v: any): string | null {
  if (v == null) return null
  if (v instanceof Date) return v.toISOString()
  return typeof v === 'string' ? v : String(v)
}

export default async function AdminOrderDetailPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  await requireAdmin()
  const perms = await getMyPermissionCodes()
  const { id } = await params

  // Fetch the order by id, with items, statusHistory, refunds, and user as JSON arrays.
  const order = await queryOne<any>(
    `
    SELECT
      o.*,
      COALESCE((
        SELECT json_agg(json_build_object(
          'id', oi.id,
          'productName', oi."productName",
          'productSlug', oi."productSlug",
          'productImage', oi."productImage",
          'size', oi.size,
          'sku', oi.sku,
          'quantity', oi.quantity,
          'unitPrice', oi."unitPrice",
          'totalPrice', oi."totalPrice"
        ) ORDER BY oi.id ASC)
        FROM "OrderItem" oi WHERE oi."orderId" = o.id
      ), '[]') AS items,
      COALESCE((
        SELECT json_agg(json_build_object(
          'id', sh.id,
          'status', sh.status,
          'note', sh.note,
          'createdAt', sh."createdAt"
        ) ORDER BY sh."createdAt" ASC)
        FROM "OrderStatusHistory" sh WHERE sh."orderId" = o.id
      ), '[]') AS "statusHistory",
      COALESCE((
        SELECT json_agg(json_build_object(
          'id', r.id,
          'amount', r.amount,
          'reason', r.reason,
          'note', r.note,
          'status', r.status,
          'reference', r.reference,
          'createdAt', r."createdAt"
        ) ORDER BY r."createdAt" DESC)
        FROM "Refund" r WHERE r."orderId" = o.id
      ), '[]') AS refunds,
      CASE WHEN u.id IS NOT NULL THEN json_build_object('id', u.id, 'name', u.name, 'email', u.email) ELSE NULL END AS "user",
      CASE WHEN c.id IS NOT NULL THEN json_build_object('code', c.code) ELSE NULL END AS "coupon"
    FROM "Order" o
    LEFT JOIN "User" u ON u.id = o."userId"
    LEFT JOIN "Coupon" c ON c.id = o."couponId"
    WHERE o.id = $1
    `,
    [id],
  )

  if (!order) notFound()

  // Coerce numeric fields (pg returns them as strings sometimes)
  const orderData: any = {
    ...order,
    subtotal: num(order.subtotal),
    deliveryFee: num(order.deliveryFee),
    discount: num(order.discount),
    tax: num(order.tax),
    total: num(order.total),
    items: (order.items || []).map((it: any) => ({
      ...it,
      unitPrice: num(it.unitPrice),
      totalPrice: num(it.totalPrice),
      quantity: num(it.quantity),
    })),
    statusHistory: order.statusHistory || [],
    refunds: (order.refunds || []).map((r: any) => ({
      ...r,
      amount: num(r.amount),
    })),
    user: order.user,
    coupon: order.coupon,
  }

  const reversedHistory = [...orderData.statusHistory].reverse()

  return (
    <AdminLayout
      title={order.orderNumber}
      description={`${order.customerName} · ${formatNGN(orderData.total)} · placed ${formatDateShort(order.createdAt)}`}
      permissions={perms}
      actions={
        <div className="flex items-center gap-2">
          <OrderPrintActions orderId={order.id} />
          <Button asChild size="sm" variant="outline">
            <Link href="/admin/orders">Back to orders</Link>
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-6">
        {/* Header */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <Card className="p-4">
            <p className="label-uppercase text-muted-foreground">Status</p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              <OrderStatusBadge status={order.status} />
              <Badge variant="outline" className="capitalize">
                {(order.paymentStatus ?? '').toLowerCase()}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground mt-2">
              Payment method: {(order.paymentMethod ?? '').replace(/_/g, ' ')}
            </p>
          </Card>
          <Card className="p-4">
            <p className="label-uppercase text-muted-foreground">Placed</p>
            <p className="font-display text-base mt-2">{formatDate(order.createdAt)}</p>
            <p className="text-xs text-muted-foreground mt-1">
              {(order.createdAt instanceof Date ? order.createdAt : new Date(order.createdAt)).toLocaleTimeString('en-NG', {
                hour: '2-digit',
                minute: '2-digit',
              })}
            </p>
          </Card>
          <Card className="p-4">
            <p className="label-uppercase text-muted-foreground">Total</p>
            <p className="font-display text-2xl mt-2">{formatNGN(orderData.total)}</p>
          </Card>
        </div>

        {/* Customer */}
        <Card>
          <CardHeader className="border-b border-border">
            <CardTitle className="font-display text-base">Customer</CardTitle>
          </CardHeader>
          <CardContent className="p-6 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div>
              <p className="label-uppercase text-[10px] text-muted-foreground/70">Name</p>
              <p className="text-sm font-medium">{order.customerName ?? '—'}</p>
              {order.user && (
                <Link
                  href={`/admin/customers/${order.user.id}`}
                  className="text-xs text-primary hover:underline"
                >
                  View customer record →
                </Link>
              )}
            </div>
            <div>
              <p className="label-uppercase text-[10px] text-muted-foreground/70">Email</p>
              <p className="text-sm font-medium truncate">{order.email ?? '—'}</p>
            </div>
            <div>
              <p className="label-uppercase text-[10px] text-muted-foreground/70">Phone</p>
              <p className="text-sm font-medium">{order.phone ?? '—'}</p>
            </div>
            <div>
              <p className="label-uppercase text-[10px] text-muted-foreground/70">Address</p>
              <p className="text-sm font-medium">
                {order.address ?? '—'}, {order.city ?? '—'}, {order.state ?? '—'}
              </p>
            </div>
          </CardContent>
        </Card>

        {/* Tracking */}
        <Card>
          <CardHeader className="border-b border-border">
            <CardTitle className="font-display text-base">Tracking</CardTitle>
          </CardHeader>
          <CardContent className="p-6">
            <TrackingForm
              orderId={order.id}
              initialTrackingNumber={order.trackingNumber ?? ''}
              initialTrackingUrl={order.trackingUrl ?? ''}
              initialCarrier={order.carrier ?? ''}
            />
          </CardContent>
        </Card>

        {/* Items */}
        <Card>
          <CardHeader className="border-b border-border">
            <CardTitle className="font-display text-base">Items</CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-6">Product</TableHead>
                  <TableHead>Size</TableHead>
                  <TableHead>SKU</TableHead>
                  <TableHead className="text-right">Qty</TableHead>
                  <TableHead className="text-right">Unit price</TableHead>
                  <TableHead className="pr-6 text-right">Total</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {orderData.items.map((it: any) => (
                  <TableRow key={it.id}>
                    <TableCell className="pl-6">
                      <div className="flex items-center gap-3">
                        {it.productImage ? (
                          <img
                            src={it.productImage}
                            alt={it.productName}
                            className="h-12 w-12 rounded-md object-cover border border-border"
                          />
                        ) : (
                          <div className="flex h-12 w-12 items-center justify-center rounded-md border border-border bg-muted text-[10px] text-muted-foreground">
                            No img
                          </div>
                        )}
                        <div className="flex flex-col">
                          {it.productSlug ? (
                            <Link
                              href={`/product/${it.productSlug}`}
                              className="font-medium text-foreground hover:underline underline-offset-2"
                              target="_blank"
                            >
                              {it.productName}
                            </Link>
                          ) : (
                            <span className="font-medium">{it.productName}</span>
                          )}
                          {it.productSlug && (
                            <Link
                              href={`/product/${it.productSlug}`}
                              className="text-xs text-muted-foreground hover:underline font-mono"
                              target="_blank"
                            >
                              {it.productSlug}
                            </Link>
                          )}
                        </div>
                      </div>
                    </TableCell>
                    <TableCell className="text-sm">{it.size ?? '—'}</TableCell>
                    <TableCell className="font-mono text-xs text-muted-foreground">
                      {it.sku ?? '—'}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{it.quantity}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatNGN(it.unitPrice)}
                    </TableCell>
                    <TableCell className="pr-6 text-right tabular-nums font-medium">
                      {formatNGN(it.totalPrice)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>

        {/* Totals */}
        <Card>
          <CardHeader className="border-b border-border">
            <CardTitle className="font-display text-base">Totals</CardTitle>
          </CardHeader>
          <CardContent className="p-6 flex flex-col gap-2 text-sm">
            <Row label="Subtotal" value={formatNGN(orderData.subtotal)} />
            <Row label="Delivery fee" value={formatNGN(orderData.deliveryFee)} />
            {orderData.discount > 0 && (
              <Row
                label={order.coupon ? `Coupon ${order.coupon.code}` : 'Discount'}
                value={'− ' + formatNGN(orderData.discount)}
              />
            )}
            {orderData.tax > 0 && <Row label="Tax" value={formatNGN(orderData.tax)} />}
            <div className="border-t border-border mt-2 pt-2 flex items-center justify-between">
              <span className="font-medium">Total</span>
              <span className="font-display text-lg">{formatNGN(orderData.total)}</span>
            </div>
          </CardContent>
        </Card>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          {/* Status history */}
          <Card>
            <CardHeader className="border-b border-border">
              <CardTitle className="font-display text-base">Status History</CardTitle>
              <CardDescription>Reverse chronological — newest first.</CardDescription>
            </CardHeader>
            <CardContent className="p-6">
              <ol className="relative border-l border-border pl-4 flex flex-col gap-3">
                {reversedHistory.length === 0 ? (
                  <li className="text-sm text-muted-foreground">No status updates recorded.</li>
                ) : (
                  reversedHistory.map((h: any) => (
                    <li key={h.id} className="flex flex-col gap-0.5">
                      <div className="flex items-center gap-2">
                        <span className="size-2 rounded-full bg-foreground -ml-[1.31rem] border border-background" />
                        <OrderStatusBadge status={h.status} />
                      </div>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        {formatDate(h.createdAt)} ·{' '}
                        {(h.createdAt instanceof Date ? h.createdAt : new Date(h.createdAt)).toLocaleTimeString('en-NG', {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </p>
                      {h.note && <p className="text-sm text-muted-foreground">{h.note}</p>}
                    </li>
                  ))
                )}
              </ol>
            </CardContent>
          </Card>

          {/* Refunds */}
          <Card>
            <CardHeader className="border-b border-border">
              <CardTitle className="font-display text-base">Refunds</CardTitle>
              <CardDescription>
                {orderData.refunds.length} refund{orderData.refunds.length === 1 ? '' : 's'}
              </CardDescription>
            </CardHeader>
            <CardContent className="p-6">
              {orderData.refunds.length === 0 ? (
                <p className="text-sm text-muted-foreground">No refunds issued.</p>
              ) : (
                <div className="flex flex-col gap-3">
                  {orderData.refunds.map((r: any) => (
                    <div key={r.id} className="border border-border rounded-md p-3 flex flex-col gap-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-sm">{formatNGN(r.amount)}</span>
                        <Badge variant="outline" className={'text-[10px] ' + (REFUND_STATUS_STYLES[r.status] ?? '')}>
                          {r.status}
                        </Badge>
                      </div>
                      <p className="text-sm text-muted-foreground">{r.reason}</p>
                      {r.note && <p className="text-xs text-muted-foreground italic">"{r.note}"</p>}
                      <p className="text-xs text-muted-foreground mt-1">
                        Ref: <span className="font-mono">{r.reference}</span> · {formatDateShort(r.createdAt)}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    </AdminLayout>
  )
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="tabular-nums">{value}</span>
    </div>
  )
}
