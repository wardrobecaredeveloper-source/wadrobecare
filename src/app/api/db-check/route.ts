import { NextResponse } from "next/server";
import { query } from "@/lib/db-pg";

export const dynamic = "force-dynamic";

export async function GET() {
  const result: Record<string, any> = {};
  try {
    const tables = await query<any>(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`);
    result.tables = tables.map(t => t.table_name);
  } catch (e: any) { result.tableError = e?.message?.slice(0, 300); }
  
  // Check specific tables the code needs
  const needed = ['Sale', 'SaleItem', 'SaleEvent', 'DealReason', 'DealSettings', 'Campaign', 'CampaignProduct', 'Notification', 'AuditLog', 'ServiceEnquiry', 'ConsultationBooking', 'PersonalShoppingRequest', 'ConsultationPromoCode'];
  result.missingTables = needed.filter(t => !result.tables?.includes(t));
  result.presentTables = needed.filter(t => result.tables?.includes(t));
  
  return NextResponse.json(result, { status: 200 });
}
