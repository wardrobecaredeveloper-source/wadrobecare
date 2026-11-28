import { NextResponse } from "next/server";
export const dynamic = "force-dynamic";
export async function GET() {
  const result: Record<string, unknown> = { timestamp: new Date().toISOString() };
  try {
    const { query } = await import("@/lib/db-pg");
    result.step1_import = "ok";
    const cats = await query('SELECT id, name, slug FROM "Category" WHERE "parentId" IS NULL ORDER BY "order" ASC LIMIT 3');
    result.step2_categories = { ok: true, count: cats.length, first: cats[0]?.name };
    const prods = await query('SELECT id, name, slug, price FROM "Product" WHERE published = true ORDER BY featured DESC LIMIT 3');
    result.step3_products = { ok: true, count: prods.length, first: prods[0]?.name, priceType: typeof prods[0]?.price };
    const hc = await query('SELECT "heroTitle" FROM "HomepageContent" WHERE id = \'singleton\'');
    result.step4_homepage = { ok: true, heroTitle: hc[0]?.heroTitle };
    result.overall = "success";
  } catch (e: any) {
    result.overall = "failed";
    result.error = { name: e?.name, message: e?.message?.slice(0, 300), stack: e?.stack?.split("\n").slice(0, 10).join("\n") };
  }
  return NextResponse.json(result, { status: 200 });
}
