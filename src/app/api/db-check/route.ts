import { NextResponse } from "next/server";
import { query } from "@/lib/db-pg";

export const dynamic = "force-dynamic";

export async function GET() {
  const result: Record<string, any> = {};
  try {
    const users = await query<any>(`SELECT email, role FROM "User" LIMIT 10`);
    result.users = users;
  } catch (e: any) { result.userError = e?.message?.slice(0, 300); }
  return NextResponse.json(result, { status: 200 });
}

export async function POST(req: Request) {
  const body = await req.json();
  if (body.action === 'reset-admin-pw') {
    try {
      await query(`UPDATE "User" SET "passwordHash" = $1 WHERE email = 'admin@wardrobecare.com'`, [body.hash]);
      return NextResponse.json({ ok: true, message: 'Admin password updated' });
    } catch (e: any) {
      return NextResponse.json({ error: e?.message?.slice(0, 300) }, { status: 500 });
    }
  }
  if (body.action === 'update-admin-email') {
    try {
      await query(`UPDATE "User" SET email = 'wardrobecare@gmail.com' WHERE email = 'admin@wardrobecare.com'`);
      return NextResponse.json({ ok: true, message: 'Admin email updated' });
    } catch (e: any) {
      return NextResponse.json({ error: e?.message?.slice(0, 300) }, { status: 500 });
    }
  }
  return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
}
