import { NextResponse } from 'next/server'
import { query } from '@/lib/db-pg'

export const dynamic = 'force-dynamic'

/** TEMP diagnostic (removed after use): verify OrderItem sale snapshot columns. */
const TOKEN = 'wc-snapshot-check-2026-12'

export async function GET(req: Request) {
  const url = new URL(req.url)
  const order = url.searchParams.get('order')
  const token = url.searchParams.get('token')
  if (token !== TOKEN) return NextResponse.json({ error: 'forbidden' }, { status: 403 })
  if (!order) return NextResponse.json({ error: 'pass ?order=WC-XXXX' })

  const rows = await query<any>(
    `SELECT "productName", "unitPrice", quantity, "saleId", "normalPrice", "salePct", "dealReason"
     FROM "OrderItem" oi
     JOIN "Order" o ON o.id = oi."orderId"
     WHERE o."orderNumber" = $1`,
    [order],
  )
  return NextResponse.json({ order, lines: rows })
}
