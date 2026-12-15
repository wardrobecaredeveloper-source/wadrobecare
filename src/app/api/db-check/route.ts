import { NextResponse } from "next/server";
import { query } from "@/lib/db-pg";

export const dynamic = "force-dynamic";

export async function GET() {
  const result: Record<string, any> = {};
  try {
    const users = await query<any>(`SELECT email, role, name, "passwordHash" IS NOT NULL as "hasPw" FROM "User" LIMIT 10`);
    result.users = users;
  } catch (e: any) { result.userError = e?.message?.slice(0, 300); }
  try {
    const productCount = await query<any>(`SELECT COUNT(*) as c FROM "Product"`);
    result.productCount = productCount[0]?.c;
  } catch (e: any) { result.productError = e?.message?.slice(0, 300); }
  return NextResponse.json(result, { status: 200 });
}
