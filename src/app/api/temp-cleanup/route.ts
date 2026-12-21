import { NextResponse } from 'next/server'
import { query } from '@/lib/db-pg'

export const dynamic = 'force-dynamic'

/**
 * TEMPORARY cleanup route (removed after use).
 * Ends the E2E test campaign so it can be deleted via the UI, and removes
 * E2E test artifacts (order, customer).
 */
export async function GET(req: Request) {
  const url = new URL(req.url)
  const step = url.searchParams.get('step')
  const out: Record<string, any> = { step }

  if (step === 'end-campaign') {
    const r = await query(
      `UPDATE "Sale" SET status = 'ENDED', "updatedAt" = NOW() WHERE id = $1 RETURNING id, status`,
      ['2694a77b-d1fc-4822-931a-bd28d5e5f08a'],
    )
    out.result = r
  }

  if (step === 'delete-order') {
    const r = await query(
      `DELETE FROM "Order" WHERE "orderNumber" = $1 RETURNING id`,
      ['WC-PQ6MTPPY'],
    )
    out.deletedOrders = r.length
  }

  if (step === 'delete-test-user') {
    const r = await query(
      `DELETE FROM "User" WHERE email = $1 RETURNING id`,
      ['e2e.shopper@wardrobecare.com.ng'],
    )
    out.deletedUsers = r.length
  }

  return NextResponse.json(out)
}
