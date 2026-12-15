import { NextResponse } from "next/server";
import { query } from "@/lib/db-pg";

export const dynamic = "force-dynamic";

export async function GET() {
  const result: Record<string, any> = {};
  
  try {
    const products = await query<any>(`SELECT id, name FROM "Product" LIMIT 3`);
    result.products = products;
  } catch (e: any) {
    result.productError = e?.message?.slice(0, 500);
  }

  try {
    const tables = await query<any>(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`);
    result.tables = tables.map(t => t.table_name);
  } catch (e: any) {
    result.tableError = e?.message?.slice(0, 500);
  }
  
  return NextResponse.json(result, { status: 200 });
}
