import { NextResponse } from "next/server";
import { query } from "@/lib/db-pg";
import { getSession } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const session = await getSession();
  if (!session?.user || (session.user as any).role !== 'ADMIN') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const body = await req.json();
  if (body.action === 'delete-test-products') {
    const testProducts = await query<any>(`
      SELECT id, name, sku FROM "Product" 
      WHERE name ILIKE '%test%' OR sku ILIKE '%WC-TEST%' OR sku ILIKE '%WC-AUDIT%'
    `);
    let deleted = 0;
    for (const p of testProducts) {
      await query(`DELETE FROM "ProductImage" WHERE "productId" = $1`, [p.id]);
      await query(`DELETE FROM "ProductVariant" WHERE "productId" = $1`, [p.id]);
      await query(`DELETE FROM "Product" WHERE id = $1`, [p.id]);
      deleted++;
    }
    return NextResponse.json({ ok: true, deleted, products: testProducts });
  }
  return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
}
