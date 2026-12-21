// TEMPORARY migration route — will be removed after use.
// Creates the consultation tables that are missing from the production DB
// (confirmed by the diagnostic route: "relation does not exist"), plus
// defensively ensures the shipping/order relation tables exist.
// DDL matches prisma/schema.prisma. CREATE TABLE IF NOT EXISTS is a no-op
// for tables that already exist.
import { NextResponse } from 'next/server'
import { query } from '@/lib/db-pg'
import { getSession } from '@/lib/session'

export const dynamic = 'force-dynamic'

const STEPS: Array<{ name: string; sql: string }> = [
  {
    name: 'ConsultationServiceSetting',
    sql: `CREATE TABLE IF NOT EXISTS "ConsultationServiceSetting" (
      id TEXT PRIMARY KEY,
      "baseFee" INTEGER NOT NULL DEFAULT 45000,
      "extraHourFee" INTEGER NOT NULL DEFAULT 10000,
      "returnVisitDropoffPct" INTEGER NOT NULL DEFAULT 50,
      "extraTimeRounding" TEXT NOT NULL DEFAULT 'started',
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT NOW()
    )`,
  },
  {
    name: 'ConsultationServiceSetting singleton seed',
    sql: `INSERT INTO "ConsultationServiceSetting" (id) VALUES ('singleton') ON CONFLICT (id) DO NOTHING`,
  },
  {
    name: 'ConsultationBlockedSlot',
    sql: `CREATE TABLE IF NOT EXISTS "ConsultationBlockedSlot" (
      id TEXT PRIMARY KEY,
      "slotDate" TIMESTAMP(3) NOT NULL,
      "slotTime" TEXT NOT NULL,
      reason TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT NOW()
    )`,
  },
  {
    name: 'ConsultationBlockedSlot unique index',
    sql: `CREATE UNIQUE INDEX IF NOT EXISTS "ConsultationBlockedSlot_slotDate_slotTime_key"
      ON "ConsultationBlockedSlot"("slotDate", "slotTime")`,
  },
  {
    name: 'ConsultationAvailability',
    sql: `CREATE TABLE IF NOT EXISTS "ConsultationAvailability" (
      id TEXT PRIMARY KEY,
      "workingDays" TEXT NOT NULL DEFAULT 'Mon,Tue,Wed,Thu,Fri,Sat',
      "sessionTimes" TEXT NOT NULL DEFAULT '9:00 AM,11:30 AM,2:00 PM,4:30 PM',
      "travelBufferMinutes" INTEGER NOT NULL DEFAULT 60,
      "minNoticeHours" INTEGER NOT NULL DEFAULT 24,
      "allowVideo" BOOLEAN NOT NULL DEFAULT true,
      "allowInPerson" BOOLEAN NOT NULL DEFAULT true,
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT NOW()
    )`,
  },
  {
    name: 'ConsultationAvailability singleton seed',
    sql: `INSERT INTO "ConsultationAvailability" (id) VALUES ('singleton') ON CONFLICT (id) DO NOTHING`,
  },
  {
    name: 'ShippingMethod (defensive)',
    sql: `CREATE TABLE IF NOT EXISTS "ShippingMethod" (
      id TEXT PRIMARY KEY,
      "zoneId" TEXT NOT NULL REFERENCES "ShippingZone"(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      description TEXT,
      carrier TEXT,
      "baseCost" DOUBLE PRECISION NOT NULL DEFAULT 0,
      "perKgCost" DOUBLE PRECISION NOT NULL DEFAULT 0,
      "perItemCost" DOUBLE PRECISION NOT NULL DEFAULT 0,
      "freeThreshold" DOUBLE PRECISION,
      "estimatedDaysMin" INTEGER,
      "estimatedDaysMax" INTEGER,
      active BOOLEAN NOT NULL DEFAULT true,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT NOW(),
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT NOW()
    )`,
  },
  {
    name: 'ShippingMethod zone index',
    sql: `CREATE INDEX IF NOT EXISTS "ShippingMethod_zoneId_idx" ON "ShippingMethod"("zoneId")`,
  },
  {
    name: 'OrderItem (defensive)',
    sql: `CREATE TABLE IF NOT EXISTS "OrderItem" (
      id TEXT PRIMARY KEY,
      "orderId" TEXT NOT NULL REFERENCES "Order"(id) ON DELETE CASCADE,
      "productId" TEXT NOT NULL REFERENCES "Product"(id),
      "variantId" TEXT REFERENCES "ProductVariant"(id) ON DELETE SET NULL,
      "productName" TEXT NOT NULL,
      "productSlug" TEXT NOT NULL,
      "productImage" TEXT,
      size TEXT,
      color TEXT,
      sku TEXT,
      "unitPrice" DOUBLE PRECISION NOT NULL DEFAULT 0,
      quantity INTEGER NOT NULL DEFAULT 1,
      "totalPrice" DOUBLE PRECISION NOT NULL DEFAULT 0,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT NOW()
    )`,
  },
  {
    name: 'OrderItem order index',
    sql: `CREATE INDEX IF NOT EXISTS "OrderItem_orderId_idx" ON "OrderItem"("orderId")`,
  },
  {
    name: 'OrderStatusHistory (defensive)',
    sql: `CREATE TABLE IF NOT EXISTS "OrderStatusHistory" (
      id TEXT PRIMARY KEY,
      "orderId" TEXT NOT NULL REFERENCES "Order"(id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      note TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT NOW()
    )`,
  },
  {
    name: 'OrderStatusHistory order index',
    sql: `CREATE INDEX IF NOT EXISTS "OrderStatusHistory_orderId_idx" ON "OrderStatusHistory"("orderId")`,
  },
]

export async function POST() {
  const session = await getSession()
  const role = (session?.user as any)?.role
  if (!session || role !== 'ADMIN') {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }

  const results: Array<{ name: string; ok: boolean; error?: string }> = []
  for (const step of STEPS) {
    try {
      await query(step.sql)
      results.push({ name: step.name, ok: true })
    } catch (e: any) {
      results.push({ name: step.name, ok: false, error: (e?.message ?? String(e)).slice(0, 300) })
    }
  }

  return NextResponse.json({ results })
}
