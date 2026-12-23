import { NextResponse } from 'next/server'
import { query } from '@/lib/db-pg'

export const dynamic = 'force-dynamic'

/**
 * TEMPORARY migration route (removed in the next deploy).
 * Adds the sale snapshot columns to OrderItem — the client's mockup rule:
 * "Store saleId, the normal price and the percent on each order line."
 * Additive only; safe to run repeatedly (IF NOT EXISTS).
 *
 * ?step=run     → ALTER TABLE statements
 * ?step=check   → verify the columns exist
 * ?token=...    → must match MIGRATE_TOKEN or the route refuses
 */
const MIGRATE_TOKEN = 'wc-orderitem-sale-snapshot-2026-12'

export async function GET(req: Request) {
  const url = new URL(req.url)
  const step = url.searchParams.get('step')
  const token = url.searchParams.get('token')
  const out: Record<string, any> = { step }

  if (token !== MIGRATE_TOKEN) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 })
  }

  if (step === 'run') {
    out.alters = []
    const statements = [
      `ALTER TABLE "OrderItem" ADD COLUMN IF NOT EXISTS "saleId" TEXT`,
      `ALTER TABLE "OrderItem" ADD COLUMN IF NOT EXISTS "normalPrice" DOUBLE PRECISION`,
      `ALTER TABLE "OrderItem" ADD COLUMN IF NOT EXISTS "salePct" INTEGER`,
      `ALTER TABLE "OrderItem" ADD COLUMN IF NOT EXISTS "dealReason" TEXT`,
    ]
    for (const s of statements) {
      const r: any = await query(s).catch((e: any) => ({ error: e?.message }))
      out.alters.push({ sql: s, ok: !r?.error, error: r?.error })
    }
  }

  if (step === 'check') {
    out.columns = await query<any>(`
      SELECT column_name, data_type FROM information_schema.columns
      WHERE table_name = 'OrderItem' AND column_name IN ('saleId','normalPrice','salePct','dealReason')
    `)
  }

  return NextResponse.json(out)
}
