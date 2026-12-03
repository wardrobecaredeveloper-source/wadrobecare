import { NextResponse } from "next/server";
import { query, queryOne } from "@/lib/db-pg";

export const dynamic = "force-dynamic";

export async function GET() {
  const result: Record<string, unknown> = {};

  // Test the exact customer detail query with a fake ID
  try {
    const c = await queryOne<any>(
      `
      SELECT
        u.*,
        COALESCE((
          SELECT json_agg(json_build_object('id', o.id))
          FROM "Order" o WHERE o."userId" = u.id
        ), '[]') AS orders,
        COALESCE((
          SELECT json_agg(json_build_object('id', a.id))
          FROM "Address" a WHERE a."userId" = u.id
        ), '[]') AS addresses,
        COALESCE((
          SELECT json_agg(json_build_object('id', r.id))
          FROM "Review" r WHERE r."userId" = u.id
        ), '[]') AS reviews,
        COALESCE((
          SELECT json_agg(json_build_object('id', cn.id))
          FROM "CustomerNote" cn WHERE cn."customerId" = u.id
        ), '[]') AS "customerNotes"
      FROM "User" u
      WHERE u.id = $1
      `,
      ['abc123'],
    );
    result.customerDetail = { ok: true, found: !!c };
  } catch (e: any) {
    result.customerDetail = { ok: false, error: e?.message?.slice(0, 500), stack: e?.stack?.slice(0, 800) };
  }

  // Test if relevant tables exist
  for (const t of ['Address', 'Review', 'CustomerNote', 'OrderItem', 'OrderStatusHistory', 'Refund', 'SaleItem', 'SaleEvent', 'Campaign', 'CampaignProduct', 'ServiceEnquiry', 'OrderNote', 'Payment', 'SeoOverride', 'DealReason', 'DealSettings', 'AuditLog']) {
    try {
      await queryOne(`SELECT 1 as ok FROM "${t}" LIMIT 1`);
      result[`tbl_${t}`] = 'OK';
    } catch (e: any) {
      result[`tbl_${t}`] = { error: e?.message?.slice(0, 200) };
    }
  }

  // Test the sales detail query — EXACT same as the page (LATERAL JOIN for image)
  try {
    const s = await queryOne<any>(
      `
      SELECT
        s.*,
        COALESCE((
          SELECT json_agg(
            json_build_object(
              'id', si.id,
              'productId', si."productId",
              'pct', si.pct,
              'reasonId', si."reasonId",
              'reason', si.reason,
              'note', si.note,
              'flawPhotoUrl', si."flawPhotoUrl",
              'normalPrice', si."normalPrice",
              'salePrice', si."salePrice",
              'product', json_build_object(
                'id', p.id,
                'name', p.name,
                'slug', p.slug,
                'price', p.price,
                'firstImageUrl', img."firstImageUrl",
                'category', CASE WHEN c.id IS NOT NULL THEN json_build_object('name', c.name) ELSE NULL END
              )
            )
          )
          FROM "SaleItem" si
          LEFT JOIN "Product" p ON p.id = si."productId"
          LEFT JOIN "Category" c ON c.id = p."categoryId"
          LEFT JOIN LATERAL (
            SELECT pi.url AS "firstImageUrl"
            FROM "ProductImage" pi
            WHERE pi."productId" = p.id
            ORDER BY pi.position ASC
            LIMIT 1
          ) img ON true
          WHERE si."saleId" = s.id
        ), '[]') AS items,
        COALESCE((
          SELECT json_agg(
            json_build_object(
              'id', se.id,
              'text', se.text,
              'createdAt', se."createdAt",
              'actor', CASE WHEN au.id IS NOT NULL THEN json_build_object('name', au.name, 'email', au.email) ELSE NULL END
            )
            ORDER BY se."createdAt" DESC
          )
          FROM "SaleEvent" se
          LEFT JOIN "User" au ON au.id = se."actorId"
          WHERE se."saleId" = s.id
        ), '[]') AS events
      FROM "Sale" s
      WHERE s.id = $1
      `,
      ['abc123'],
    );
    result.saleDetailExact = { ok: true, found: !!s };
  } catch (e: any) {
    result.saleDetailExact = { ok: false, error: e?.message?.slice(0, 500), stack: e?.stack?.slice(0, 800) };
  }

  // Test the customer page with a real user ID
  try {
    const realUsers = await query<any>('SELECT id FROM "User" LIMIT 1');
    const realUserId = realUsers[0]?.id;
    if (realUserId) {
      const c = await queryOne<any>(
        `
        SELECT
          u.*,
          COALESCE((
            SELECT json_agg(json_build_object('id', o.id, 'orderNumber', o."orderNumber", 'total', o.total, 'status', o.status, 'createdAt', o."createdAt", 'items', COALESCE((SELECT json_agg(json_build_object('id', oi.id)) FROM "OrderItem" oi WHERE oi."orderId" = o.id), '[]')))
            FROM "Order" o WHERE o."userId" = u.id
          ), '[]') AS orders,
          COALESCE((SELECT json_agg(json_build_object('id', a.id, 'fullName', a."fullName", 'phone', a.phone, 'address', a.address, 'landmark', a.landmark, 'city', a.city, 'state', a.state, 'isDefault', a."isDefault")) FROM "Address" a WHERE a."userId" = u.id), '[]') AS addresses,
          COALESCE((SELECT json_agg(json_build_object('id', r.id, 'rating', r.rating, 'title', r.title, 'comment', r.comment, 'createdAt', r."createdAt", 'verified', r.verified, 'published', r.published, 'product', json_build_object('name', p.name)) FROM "Review" r LEFT JOIN "Product" p ON p.id = r."productId" WHERE r."userId" = u.id), '[]') AS reviews,
          COALESCE((SELECT json_agg(json_build_object('id', cn.id, 'body', cn.body, 'pinned', cn.pinned, 'createdAt', cn."createdAt", 'author', CASE WHEN au.id IS NOT NULL THEN json_build_object('name', au.name) ELSE NULL END)) FROM "CustomerNote" cn LEFT JOIN "User" au ON au.id = cn."authorId" WHERE cn."customerId" = u.id), '[]') AS "customerNotes"
        FROM "User" u
        WHERE u.id = $1
        `,
        [realUserId],
      );
      result.realCustomerDetail = {
        ok: true,
        userId: realUserId,
        found: !!c,
        userName: c?.name,
        ordersCount: Array.isArray(c?.orders) ? c.orders.length : 'no orders',
        addressesCount: Array.isArray(c?.addresses) ? c.addresses.length : 'no addresses',
        reviewsCount: Array.isArray(c?.reviews) ? c.reviews.length : 'no reviews',
        notesCount: Array.isArray(c?.customerNotes) ? c.customerNotes.length : 'no notes',
      };
    }
  } catch (e: any) {
    result.realCustomerDetail = { ok: false, error: e?.message?.slice(0, 500), stack: e?.stack?.slice(0, 800) };
  }

  // Test the full sales page flow — simulate what /admin/sales/[id] does
  try {
    const realSales = await query<any>('SELECT id FROM "Sale" LIMIT 1');
    const realId = realSales[0]?.id;
    if (realId) {
      // 1. Run the page's main query
      const sale = await queryOne<any>(
        `
        SELECT
          s.*,
          COALESCE((
            SELECT json_agg(
              json_build_object(
                'id', si.id, 'productId', si."productId", 'pct', si.pct,
                'reasonId', si."reasonId", 'reason', si.reason, 'note', si.note,
                'flawPhotoUrl', si."flawPhotoUrl",
                'normalPrice', si."normalPrice", 'salePrice', si."salePrice",
                'product', json_build_object(
                  'id', p.id, 'name', p.name, 'slug', p.slug, 'price', p.price,
                  'firstImageUrl', img."firstImageUrl",
                  'category', CASE WHEN c.id IS NOT NULL THEN json_build_object('name', c.name) ELSE NULL END
                )
              )
            )
            FROM "SaleItem" si
            LEFT JOIN "Product" p ON p.id = si."productId"
            LEFT JOIN "Category" c ON c.id = p."categoryId"
            LEFT JOIN LATERAL (
              SELECT pi.url AS "firstImageUrl"
              FROM "ProductImage" pi
              WHERE pi."productId" = p.id
              ORDER BY pi.position ASC
              LIMIT 1
            ) img ON true
            WHERE si."saleId" = s.id
          ), '[]') AS items,
          COALESCE((
            SELECT json_agg(json_build_object('id', se.id, 'text', se.text, 'createdAt', se."createdAt", 'actor', CASE WHEN au.id IS NOT NULL THEN json_build_object('name', au.name, 'email', au.email) ELSE NULL END) ORDER BY se."createdAt" DESC)
            FROM "SaleEvent" se
            LEFT JOIN "User" au ON au.id = se."actorId"
            WHERE se."saleId" = s.id
          ), '[]') AS events
        FROM "Sale" s
        WHERE s.id = $1
        `,
        [realId],
      );
      // 2. Run the page's side queries
      const dealReasons = await query<any>('SELECT * FROM "DealReason" WHERE active = true');
      const dealSettings = await queryOne<any>('SELECT * FROM "DealSettings" LIMIT 1');
      result.salePageFull = {
        ok: true,
        saleFound: !!sale,
        saleName: sale?.name,
        saleKind: sale?.kind,
        saleStatus: sale?.status,
        saleItemsCount: Array.isArray(sale?.items) ? sale.items.length : 'no items array',
        saleEventsCount: Array.isArray(sale?.events) ? sale.events.length : 'no events array',
        dealReasonsCount: dealReasons.length,
        dealSettingsFound: !!dealSettings,
      };
    } else {
      result.salePageFull = { ok: true, noSales: true };
    }
  } catch (e: any) {
    result.salePageFull = { ok: false, error: e?.message?.slice(0, 500), stack: e?.stack?.slice(0, 800) };
  }

  return NextResponse.json(result, { status: 200 });
}
