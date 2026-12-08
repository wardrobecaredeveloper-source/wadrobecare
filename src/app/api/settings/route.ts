import { queryOne, num } from '@/lib/db-pg'
import { NextResponse } from 'next/server'

export async function GET() {
  const s = await queryOne<any>(
    `SELECT "whatsappNumber", "whatsappEnabled", "instagramUrl", "storeName",
            "storeTagline", "defaultDeliveryFee", "freeDeliveryThreshold",
            "paystackPublicKey", "paystackEnabled"
     FROM "AdminSettings"
     WHERE id = 'singleton'`,
  )
  // Only return safe public fields (no secrets)
  return NextResponse.json({
    whatsappNumber: s?.whatsappNumber ?? '2348000000000',
    whatsappEnabled: s?.whatsappEnabled ?? true,
    instagramUrl: s?.instagramUrl ?? 'https://www.instagram.com/wardrobecareng/',
    storeName: s?.storeName ?? 'Wardrobecare Clothing',
    storeTagline: s?.storeTagline ?? "Your #1 Personal Shopper for distinguished men's fashion.",
    defaultDeliveryFee: num(s?.defaultDeliveryFee) || 2500,
    freeDeliveryThreshold: num(s?.freeDeliveryThreshold) || 500000,
    paystackPublicKey: s?.paystackPublicKey ?? process.env.PAYSTACK_PUBLIC_KEY ?? 'pk_test_x',
    paystackEnabled: s?.paystackEnabled ?? true,
  })
}
