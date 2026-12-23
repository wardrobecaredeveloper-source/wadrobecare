import { NextResponse } from 'next/server'
import { query } from '@/lib/db-pg'

export const dynamic = 'force-dynamic'

/** TEMPORARY cleanup route (removed in the next deploy) — same pattern as the
 *  previous E2E session: deletes the Sales/Deals E2E test artifacts. */
const TOKEN = 'wc-e2e-cleanup-2026-12'

export async function GET(req: Request) {
  const url = new URL(req.url)
  if (url.searchParams.get('token') !== TOKEN) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 })
  }
  const out: Record<string, any> = {}

  const order = await query(
    `DELETE FROM "Order" WHERE "orderNumber" = $1 RETURNING id`,
    ['WC-7FJIN6TK'],
  )
  out.deletedOrders = order.length

  const users = await query(
    `DELETE FROM "User" WHERE email = $1 RETURNING id`,
    ['e2e.shopper@wardrobecare.com.ng'],
  )
  out.deletedUsers = users.length

  const coupons = await query(
    `DELETE FROM "Coupon" WHERE code = $1 RETURNING id`,
    ['E2ETEST10'],
  )
  out.deletedCoupons = coupons.length

  return NextResponse.json(out)
}
