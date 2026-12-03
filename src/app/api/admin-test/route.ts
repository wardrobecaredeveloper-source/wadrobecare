import { NextResponse } from "next/server";
import { query, queryOne } from "@/lib/db-pg";
export const dynamic = "force-dynamic";
export async function GET() {
  const result: Record<string, unknown> = {};
  try {
    const p = await query('SELECT * FROM "Product" LIMIT 3');
    result.products = { ok: true, count: p.length, first: p[0]?.name };
  } catch (e: any) { result.products = { ok: false, error: e?.message?.slice(0, 200) }; }
  try {
    const u = await query('SELECT * FROM "User" LIMIT 3');
    result.users = { ok: true, count: u.length };
  } catch (e: any) { result.users = { ok: false, error: e?.message?.slice(0, 200) }; }
  try {
    const c = await query('SELECT * FROM "Category" LIMIT 3');
    result.categories = { ok: true, count: c.length };
  } catch (e: any) { result.categories = { ok: false, error: e?.message?.slice(0, 200) }; }
  try {
    const v = await query('SELECT * FROM "ProductVariant" LIMIT 3');
    result.variants = { ok: true, count: v.length };
  } catch (e: any) { result.variants = { ok: false, error: e?.message?.slice(0, 200) }; }
  try {
    const s = await query('SELECT * FROM "Sale" LIMIT 3');
    result.sales = { ok: true, count: s.length };
  } catch (e: any) { result.sales = { ok: false, error: e?.message?.slice(0, 200) }; }
  try {
    const cp = await query('SELECT * FROM "Coupon" LIMIT 3');
    result.coupons = { ok: true, count: cp.length };
  } catch (e: any) { result.coupons = { ok: false, error: e?.message?.slice(0, 200) }; }
  try {
    const al = await query('SELECT * FROM "AuditLog" LIMIT 3');
    result.audit = { ok: true, count: al.length };
  } catch (e: any) { result.audit = { ok: false, error: e?.message?.slice(0, 200) }; }
  return NextResponse.json(result, { status: 200 });
}
