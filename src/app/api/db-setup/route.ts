import { NextResponse } from "next/server";
import { query } from "@/lib/db-pg";
import { getSession } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function GET() {
  const result: Record<string, any> = {};
  
  // 1. Check if any tables exist
  try {
    const tables = await query<any>(`
      SELECT table_name FROM information_schema.tables 
      WHERE table_schema = 'public' 
      ORDER BY table_name
    `);
    result.tableCount = tables.length;
    result.tables = tables.map(t => t.table_name);
  } catch (e: any) {
    result.tableError = e?.message?.slice(0, 300);
  }
  
  // 2. Try a Product query
  try {
    const products = await query<any>(`SELECT COUNT(*) as c FROM "Product"`);
    result.productCount = products[0]?.c ?? 0;
  } catch (e: any) {
    result.productError = e?.message?.slice(0, 200);
  }
  
  // 3. Try a Category query
  try {
    const cats = await query<any>(`SELECT COUNT(*) as c FROM "Category"`);
    result.categoryCount = cats[0]?.c ?? 0;
  } catch (e: any) {
    result.categoryError = e?.message?.slice(0, 200);
  }
  
  // 4. Try a User query
  try {
    const users = await query<any>(`SELECT COUNT(*) as c FROM "User"`);
    result.userCount = users[0]?.c ?? 0;
  } catch (e: any) {
    result.userError = e?.message?.slice(0, 200);
  }
  
  return NextResponse.json(result, { status: 200 });
}
