import { NextResponse } from "next/server";
import { query, queryOne } from "@/lib/db-pg";
import { getSession } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const session = await getSession();
  if (!session?.user || (session.user as any).role !== 'ADMIN') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const body = await req.json();
  const { action, productId } = body;
  
  if (action === 'delete-test-products') {
    // Find and delete all products with "Test" in the name or "WC-TEST" in the SKU
    const testProducts = await query<any>(`
      SELECT id, name, sku FROM "Product" 
      WHERE name ILIKE '%test%' OR sku ILIKE '%WC-TEST%'
    `);
    let deleted = 0;
    for (const p of testProducts) {
      await query(`DELETE FROM "ProductImage" WHERE "productId" = $1`, [p.id]);
      await query(`DELETE FROM "ProductVariant" WHERE "productId" = $1`, [p.id]);
      await query(`DELETE FROM "Product" WHERE id = $1`, [p.id]);
      deleted++;
    }
    return NextResponse.json({ ok: true, deleted, products: testProducts.map(p => ({ id: p.id, name: p.name, sku: p.sku })) });
  }
  
  if (action === 'delete-product' && productId) {
    const p = await queryOne<any>(`SELECT name, sku FROM "Product" WHERE id = $1`, [productId]);
    if (!p) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    await query(`DELETE FROM "ProductImage" WHERE "productId" = $1`, [productId]);
    await query(`DELETE FROM "ProductVariant" WHERE "productId" = $1`, [productId]);
    await query(`DELETE FROM "Product" WHERE id = $1`, [productId]);
    return NextResponse.json({ ok: true, deleted: p });
  }
  
  if (action === 'list-test-products') {
    const testProducts = await query<any>(`
      SELECT id, name, sku, published, status FROM "Product" 
      WHERE name ILIKE '%test%' OR sku ILIKE '%WC-TEST%'
    `);
    return NextResponse.json({ products: testProducts });
  }
  
  return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
}
