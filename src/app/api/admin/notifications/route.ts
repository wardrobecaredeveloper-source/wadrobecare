import { query } from '@/lib/db-pg'
import { NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth'

export const dynamic = 'force-dynamic'

/** Lightweight polling endpoint for the admin notification bell. */
export async function GET() {
  const session = await getServerSession(authOptions)
  const userId = (session?.user as { id?: string } | undefined)?.id
  const role = (session?.user as { role?: string } | undefined)?.role

  if (!userId || !role || role === 'CUSTOMER') {
    return NextResponse.json({ notifications: [] }, { status: 401 })
  }

  const notifications = await query<any>(
    `SELECT id, type, title, body, link, read, "createdAt"
     FROM "Notification"
     WHERE "recipientId" = $1
     ORDER BY "createdAt" DESC
     LIMIT 20`,
    [userId],
  )

  return NextResponse.json(
    { notifications: notifications.map((n) => ({ ...n, createdAt: n.createdAt instanceof Date ? n.createdAt.toISOString() : new Date(n.createdAt).toISOString() })) },
    { headers: { 'Cache-Control': 'no-store, max-age=0' } },
  )
}
