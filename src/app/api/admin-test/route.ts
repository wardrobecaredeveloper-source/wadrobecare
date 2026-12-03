import { NextResponse } from "next/server";
import { query, queryOne, num } from "@/lib/db-pg";

export const dynamic = "force-dynamic";

export async function GET() {
  const result: Record<string, unknown> = {};

  // ---- /admin/seo ----
  try {
    const { getSeoOverviewStats } = await import("@/lib/seo-queries");
    const stats = await getSeoOverviewStats();
    result.seoStats = { ok: true, avg: stats.avg, total: stats.total, issues: stats.issues.length };
  } catch (e: any) {
    result.seoStats = { ok: false, error: e?.message?.slice(0, 600), stack: e?.stack?.slice(0, 1000) };
  }

  // ---- /admin/products ----
  try {
    const p = await query(`
      SELECT
        p.*,
        c.name AS "categoryName",
        c.slug AS "categorySlug",
        cp.name AS "categoryParentName",
        img."firstImageUrl" AS "firstImageUrl",
        (
          SELECT COALESCE(
            json_agg(json_build_object('stock', pv.stock, 'lowStockThreshold', pv."lowStockThreshold")),
            '[]'
          )
          FROM "ProductVariant" pv
          WHERE pv."productId" = p.id
        ) AS "variants"
      FROM "Product" p
      LEFT JOIN "Category" c ON p."categoryId" = c.id
      LEFT JOIN "Category" cp ON c."parentId" = cp.id
      LEFT JOIN LATERAL (
        SELECT pi.url AS "firstImageUrl"
        FROM "ProductImage" pi
        WHERE pi."productId" = p.id
        ORDER BY pi.position ASC
        LIMIT 1
      ) img ON true
      WHERE p.status <> 'ARCHIVED'
      ORDER BY p."createdAt" DESC
      LIMIT 25 OFFSET 0
    `);
    result.products = { ok: true, count: p.length, first: p[0]?.name, firstHasImage: !!(p[0] as any)?.firstImageUrl, firstHasVariants: Array.isArray((p[0] as any)?.variants) };
  } catch (e: any) { result.products = { ok: false, error: e?.message?.slice(0, 600), stack: e?.stack?.slice(0, 1000) }; }

  try {
    const c = await queryOne('SELECT COUNT(*) as c FROM "Product"');
    result.productsCount = { ok: true, raw: c, countNum: num((c as any)?.c) };
  } catch (e: any) { result.productsCount = { ok: false, error: e?.message?.slice(0, 300) }; }

  // ---- /admin/customers (User with orders aggregated) ----
  try {
    const u = await query(`
      SELECT u.*, COALESCE(
        json_agg(o) FILTER (WHERE o.id IS NOT NULL), '[]'
      ) as orders
      FROM "User" u
      LEFT JOIN "Order" o ON o."userId" = u.id
      GROUP BY u.id
      LIMIT 3
    `);
    result.usersWithOrders = { ok: true, count: u.length, firstOrders: (u[0] as any)?.orders?.length };
  } catch (e: any) { result.usersWithOrders = { ok: false, error: e?.message?.slice(0, 300) }; }

  // ---- /admin/categories (with parent, products count, children count) ----
  try {
    const c = await query(`
      SELECT c.*, p.name as "parentName",
             (SELECT COUNT(*) FROM "Product" pr WHERE pr."categoryId" = c.id) as "productCount",
             (SELECT COUNT(*) FROM "Category" ch WHERE ch."parentId" = c.id) as "childCount"
      FROM "Category" c
      LEFT JOIN "Category" p ON c."parentId" = p.id
    `);
    result.categoriesWithCounts = { ok: true, count: c.length };
  } catch (e: any) { result.categoriesWithCounts = { ok: false, error: e?.message?.slice(0, 300) }; }

  // ---- /admin/inventory (variant with product) ----
  try {
    const v = await query(`
      SELECT pv.*, p.name as "productName", p.slug as "productSlug", p.id as "productId"
      FROM "ProductVariant" pv
      LEFT JOIN "Product" p ON pv."productId" = p.id
      LIMIT 3
    `);
    result.variantsWithProduct = { ok: true, count: v.length };
  } catch (e: any) { result.variantsWithProduct = { ok: false, error: e?.message?.slice(0, 300) }; }

  // ---- /admin/sales (with items + createdBy) ----
  try {
    const s = await query(`
      SELECT s.*, COALESCE(
        json_agg(si) FILTER (WHERE si.id IS NOT NULL), '[]'
      ) as items,
      u.name as "createdByName", u.email as "createdByEmail"
      FROM "Sale" s
      LEFT JOIN "SaleItem" si ON si."saleId" = s.id
      LEFT JOIN "User" u ON u.id = s."createdById"
      GROUP BY s.id, u.name, u.email
      LIMIT 3
    `);
    result.salesWithItems = { ok: true, count: s.length, firstItems: (s[0] as any)?.items?.length, firstCreatedBy: (s[0] as any)?.createdByName };
  } catch (e: any) { result.salesWithItems = { ok: false, error: e?.message?.slice(0, 300) }; }

  // Check if Sale has the expected columns
  try {
    const col = await queryOne(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'Sale' AND column_name IN ('pins', 'home', 'allowFlawOnHome', 'countdown', 'bundleSavingOnSale', 'blockPromoCodes', 'headline', 'subheadline', 'announcement', 'revision', 'defaultPct', 'createdById', 'kind', 'status', 'startsAt', 'endsAt', 'endedAt')
      ORDER BY column_name
    `);
    result.saleColumns = { ok: true, has: col };
  } catch (e: any) { result.saleColumns = { ok: false, error: e?.message?.slice(0, 300) }; }

  try {
    const cols = await query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'Sale' ORDER BY ordinal_position
    `);
    result.saleAllColumns = { ok: true, cols: cols.map((r: any) => r.column_name) };
  } catch (e: any) { result.saleAllColumns = { ok: false, error: e?.message?.slice(0, 300) }; }

  // ---- /admin/seo ----
  try {
    const so = await query('SELECT * FROM "SeoOverride" LIMIT 3');
    result.seoOverrides = { ok: true, count: so.length };
  } catch (e: any) { result.seoOverrides = { ok: false, error: e?.message?.slice(0, 300) }; }

  // ---- /admin/staff (users with auditLogs count) ----
  try {
    const u = await query(`
      SELECT u.*, (SELECT COUNT(*) FROM "AuditLog" al WHERE al."actorId" = u.id) as "auditLogCount"
      FROM "User" u
      LIMIT 3
    `);
    result.staffWithAudit = { ok: true, count: u.length, firstAuditCount: (u[0] as any)?.auditLogCount };
  } catch (e: any) { result.staffWithAudit = { ok: false, error: e?.message?.slice(0, 300) }; }

  // ---- /admin/audit (logs with actor) ----
  try {
    const l = await query(`
      SELECT al.*, u.name as "actorName", u.email as "actorEmail", u.role as "actorRole"
      FROM "AuditLog" al
      LEFT JOIN "User" u ON al."actorId" = u.id
      LIMIT 3
    `);
    result.auditWithActor = { ok: true, count: l.length };
  } catch (e: any) { result.auditWithActor = { ok: false, error: e?.message?.slice(0, 300) }; }

  // Distinct actions/entities for audit page
  try {
    const d = await query(`
      SELECT action, COUNT(*) as c FROM "AuditLog" WHERE action IS NOT NULL GROUP BY action
    `);
    result.distinctActions = { ok: true, count: d.length };
  } catch (e: any) { result.distinctActions = { ok: false, error: e?.message?.slice(0, 300) }; }

  try {
    const e = await query(`
      SELECT "entityType", COUNT(*) as c FROM "AuditLog" WHERE "entityType" IS NOT NULL GROUP BY "entityType"
    `);
    result.distinctEntities = { ok: true, count: e.length };
  } catch (e: any) { result.distinctEntities = { ok: false, error: e?.message?.slice(0, 300) }; }

  return NextResponse.json(result, { status: 200 });
}
