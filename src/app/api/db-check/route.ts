import { NextResponse } from "next/server";
import { query } from "@/lib/db-pg";

export const dynamic = "force-dynamic";

export async function GET() {
  const result: Record<string, any> = {};
  try {
    const tables = await query<any>(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`);
    result.tables = tables.map(t => t.table_name);
  } catch (e: any) { result.tableError = e?.message?.slice(0, 300); }
  return NextResponse.json(result, { status: 200 });
}

export async function POST(req: Request) {
  const body = await req.json();
  if (body.action === 'create-missing-tables') {
    const results: string[] = [];
    
    // Create Sale table
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS "Sale" (
          "id" TEXT PRIMARY KEY,
          "name" TEXT NOT NULL,
          "kind" TEXT NOT NULL DEFAULT 'CAMPAIGN',
          "status" TEXT NOT NULL DEFAULT 'DRAFT',
          "startsAt" TIMESTAMP NOT NULL,
          "endsAt" TIMESTAMP,
          "endedAt" TIMESTAMP,
          "defaultPct" INTEGER NOT NULL DEFAULT 10,
          "home" BOOLEAN NOT NULL DEFAULT true,
          "pins" TEXT,
          "allowFlawOnHome" BOOLEAN NOT NULL DEFAULT false,
          "countdown" BOOLEAN NOT NULL DEFAULT true,
          "bundleSavingOnSale" BOOLEAN NOT NULL DEFAULT false,
          "blockPromoCodes" BOOLEAN NOT NULL DEFAULT true,
          "headline" TEXT,
          "subheadline" TEXT,
          "announcement" TEXT,
          "sentBackNote" TEXT,
          "revision" INTEGER NOT NULL DEFAULT 1,
          "createdById" TEXT,
          "createdAt" TIMESTAMP NOT NULL DEFAULT NOW(),
          "updatedAt" TIMESTAMP NOT NULL DEFAULT NOW()
        )
      `);
      results.push('Created Sale table');
    } catch (e: any) { results.push(`Sale table error: ${e.message.slice(0, 100)}`); }
    
    // Create SaleItem table
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS "SaleItem" (
          "id" TEXT PRIMARY KEY,
          "saleId" TEXT NOT NULL REFERENCES "Sale"("id") ON DELETE CASCADE,
          "productId" TEXT NOT NULL REFERENCES "Product"("id") ON DELETE CASCADE,
          "pct" INTEGER,
          "reasonId" TEXT,
          "reason" TEXT,
          "note" TEXT,
          "flawPhotoUrl" TEXT,
          "normalPrice" DOUBLE PRECISION,
          "salePrice" DOUBLE PRECISION,
          "createdAt" TIMESTAMP NOT NULL DEFAULT NOW(),
          "updatedAt" TIMESTAMP NOT NULL DEFAULT NOW(),
          CONSTRAINT "SaleItem_saleId_productId_key" UNIQUE ("saleId", "productId")
        )
      `);
      results.push('Created SaleItem table');
    } catch (e: any) { results.push(`SaleItem error: ${e.message.slice(0, 100)}`); }
    
    // Create SaleEvent table
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS "SaleEvent" (
          "id" TEXT PRIMARY KEY,
          "saleId" TEXT NOT NULL REFERENCES "Sale"("id") ON DELETE CASCADE,
          "text" TEXT NOT NULL,
          "actorId" TEXT,
          "createdAt" TIMESTAMP NOT NULL DEFAULT NOW()
        )
      `);
      results.push('Created SaleEvent table');
    } catch (e: any) { results.push(`SaleEvent error: ${e.message.slice(0, 100)}`); }
    
    // Create DealReason table
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS "DealReason" (
          "id" TEXT PRIMARY KEY,
          "label" TEXT NOT NULL UNIQUE,
          "type" TEXT NOT NULL,
          "returnRule" TEXT NOT NULL DEFAULT 'STANDARD',
          "defaultText" TEXT,
          "active" BOOLEAN NOT NULL DEFAULT true,
          "createdAt" TIMESTAMP NOT NULL DEFAULT NOW(),
          "updatedAt" TIMESTAMP NOT NULL DEFAULT NOW()
        )
      `);
      results.push('Created DealReason table');
    } catch (e: any) { results.push(`DealReason error: ${e.message.slice(0, 100)}`); }
    
    // Create DealSettings table
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS "DealSettings" (
          "id" TEXT PRIMARY KEY,
          "roundTo" INTEGER NOT NULL DEFAULT 50,
          "minPercent" INTEGER NOT NULL DEFAULT 5,
          "maxPercent" INTEGER NOT NULL DEFAULT 70,
          "ownerOnlyAbove" INTEGER NOT NULL DEFAULT 50,
          "homeMinItems" INTEGER NOT NULL DEFAULT 3,
          "homeMaxCards" INTEGER NOT NULL DEFAULT 4,
          "countdownHours" INTEGER NOT NULL DEFAULT 72,
          "urgentHours" INTEGER NOT NULL DEFAULT 24,
          "updatedAt" TIMESTAMP NOT NULL DEFAULT NOW()
        )
      `);
      results.push('Created DealSettings table');
    } catch (e: any) { results.push(`DealSettings error: ${e.message.slice(0, 100)}`); }
    
    // Create ConsultationBooking table
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS "ConsultationBooking" (
          "id" TEXT PRIMARY KEY,
          "bookingNumber" TEXT NOT NULL UNIQUE,
          "userId" TEXT,
          "status" TEXT NOT NULL DEFAULT 'HELD',
          "holdUntil" TIMESTAMP,
          "slotDate" TEXT NOT NULL,
          "slotTime" TEXT NOT NULL,
          "location" TEXT,
          "durationMinutes" INTEGER NOT NULL DEFAULT 90,
          "customerName" TEXT NOT NULL,
          "email" TEXT NOT NULL,
          "phone" TEXT NOT NULL,
          "whatsappNumber" TEXT,
          "styleGoals" TEXT,
          "budget" TEXT,
          "paymentMethod" TEXT NOT NULL DEFAULT 'PAYSTACK',
          "paymentReference" TEXT UNIQUE,
          "amountPaid" DOUBLE PRECISION NOT NULL DEFAULT 0,
          "listPrice" DOUBLE PRECISION NOT NULL DEFAULT 0,
          "currency" TEXT NOT NULL DEFAULT 'NGN',
          "paidAt" TIMESTAMP,
          "confirmedAt" TIMESTAMP,
          "rescheduledAt" TIMESTAMP,
          "cancelledAt" TIMESTAMP,
          "cancellationReason" TEXT,
          "assignedStylistId" TEXT,
          "assignedAt" TIMESTAMP,
          "startedAt" TIMESTAMP,
          "endedAt" TIMESTAMP,
          "elapsedMinutes" INTEGER NOT NULL DEFAULT 0,
          "notes" TEXT,
          "internalNotes" TEXT,
          "createdAt" TIMESTAMP NOT NULL DEFAULT NOW(),
          "updatedAt" TIMESTAMP NOT NULL DEFAULT NOW()
        )
      `);
      results.push('Created ConsultationBooking table');
    } catch (e: any) { results.push(`ConsultationBooking error: ${e.message.slice(0, 100)}`); }
    
    // Create PersonalShoppingRequest table
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS "PersonalShoppingRequest" (
          "id" TEXT PRIMARY KEY,
          "ref" TEXT NOT NULL UNIQUE,
          "userId" TEXT,
          "status" TEXT NOT NULL DEFAULT 'PENDING',
          "customerName" TEXT NOT NULL,
          "email" TEXT NOT NULL,
          "phone" TEXT NOT NULL,
          "whatsappNumber" TEXT,
          "sourcingFeeQuoted" DOUBLE PRECISION NOT NULL DEFAULT 0,
          "sourcingFeePaid" DOUBLE PRECISION NOT NULL DEFAULT 0,
          "deliveryFeeQuoted" DOUBLE PRECISION NOT NULL DEFAULT 0,
          "deliveryFeeZone" TEXT,
          "paymentReference" TEXT UNIQUE,
          "promoCode" TEXT,
          "discountAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
          "currency" TEXT NOT NULL DEFAULT 'NGN',
          "fittingStartAt" TIMESTAMP,
          "fittingDoneAt" TIMESTAMP,
          "fittingElapsedMinutes" INTEGER NOT NULL DEFAULT 0,
          "createdAt" TIMESTAMP NOT NULL DEFAULT NOW(),
          "updatedAt" TIMESTAMP NOT NULL DEFAULT NOW()
        )
      `);
      results.push('Created PersonalShoppingRequest table');
    } catch (e: any) { results.push(`PersonalShoppingRequest error: ${e.message.slice(0, 100)}`); }
    
    // Create ConsultationPromoCode table
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS "ConsultationPromoCode" (
          "id" TEXT PRIMARY KEY,
          "code" TEXT NOT NULL UNIQUE,
          "type" TEXT NOT NULL,
          "value" DOUBLE PRECISION NOT NULL DEFAULT 0,
          "active" BOOLEAN NOT NULL DEFAULT true,
          "timesUsed" INTEGER NOT NULL DEFAULT 0,
          "createdAt" TIMESTAMP NOT NULL DEFAULT NOW(),
          "updatedAt" TIMESTAMP NOT NULL DEFAULT NOW()
        )
      `);
      results.push('Created ConsultationPromoCode table');
    } catch (e: any) { results.push(`ConsultationPromoCode error: ${e.message.slice(0, 100)}`); }
    
    // Create BookingEvent table (for consultation events)
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS "BookingEvent" (
          "id" TEXT PRIMARY KEY,
          "bookingId" TEXT NOT NULL REFERENCES "ConsultationBooking"("id") ON DELETE CASCADE,
          "kind" TEXT NOT NULL DEFAULT 'note',
          "text" TEXT NOT NULL,
          "actorId" TEXT,
          "createdAt" TIMESTAMP NOT NULL DEFAULT NOW()
        )
      `);
      results.push('Created BookingEvent table');
    } catch (e: any) { results.push(`BookingEvent error: ${e.message.slice(0, 100)}`); }
    
    // Create RescheduleOffer table
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS "RescheduleOffer" (
          "id" TEXT PRIMARY KEY,
          "bookingId" TEXT NOT NULL REFERENCES "ConsultationBooking"("id") ON DELETE CASCADE,
          "slotDate" TEXT NOT NULL,
          "slotTime" TEXT NOT NULL,
          "chosenAt" TIMESTAMP,
          "offeredAt" TIMESTAMP NOT NULL DEFAULT NOW()
        )
      `);
      results.push('Created RescheduleOffer table');
    } catch (e: any) { results.push(`RescheduleOffer error: ${e.message.slice(0, 100)}`); }
    
    return NextResponse.json({ ok: true, results }, { status: 200 });
  }
  return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
}
