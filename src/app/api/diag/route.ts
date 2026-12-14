import { NextResponse } from "next/server";
import { query } from "@/lib/db-pg";

export const dynamic = "force-dynamic";

export async function GET() {
  const result: Record<string, any> = {};
  
  // Check which Product columns exist in the DB
  try {
    const cols = await query<any>(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'Product' ORDER BY ordinal_position
    `);
    result.productColumns = cols.map(c => c.column_name);
  } catch (e: any) {
    result.productColumnsError = e?.message?.slice(0, 200);
  }
  
  // Try a simple product query with the new columns
  try {
    const test = await query<any>(`SELECT features, material, fit, care FROM "Product" LIMIT 1`);
    result.featuresQuery = "OK";
  } catch (e: any) {
    result.featuresQueryError = e?.message?.slice(0, 200);
  }
  
  // Try with trackStock
  try {
    const test = await query<any>(`SELECT "trackStock" FROM "Product" LIMIT 1`);
    result.trackStockQuery = "OK";
  } catch (e: any) {
    result.trackStockQueryError = e?.message?.slice(0, 200);
  }
  
  // Try with shippingClass
  try {
    const test = await query<any>(`SELECT "shippingClass" FROM "Product" LIMIT 1`);
    result.shippingClassQuery = "OK";
  } catch (e: any) {
    result.shippingClassQueryError = e?.message?.slice(0, 200);
  }

  return NextResponse.json(result, { status: 200 });
}
