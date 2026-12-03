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
          FROM "CustomerNote" cn WHERE cn."userId" = u.id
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

  // Test the sales detail query
  try {
    const s = await queryOne<any>(
      `
      SELECT s.*,
        COALESCE((
          SELECT json_agg(json_build_object('id', si.id, 'productId', si."productId"))
          FROM "SaleItem" si WHERE si."saleId" = s.id
        ), '[]') AS items,
        COALESCE((
          SELECT json_agg(json_build_object('id', se.id))
          FROM "SaleEvent" se WHERE se."saleId" = s.id
        ), '[]') AS events
      FROM "Sale" s
      WHERE s.id = $1
      `,
      ['abc123'],
    );
    result.saleDetail = { ok: true, found: !!s };
  } catch (e: any) {
    result.saleDetail = { ok: false, error: e?.message?.slice(0, 500), stack: e?.stack?.slice(0, 800) };
  }

  return NextResponse.json(result, { status: 200 });
}
