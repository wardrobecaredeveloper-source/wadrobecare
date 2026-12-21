import { NextResponse } from 'next/server'
import { getSession } from '@/lib/session'
import { query } from '@/lib/db-pg'

/**
 * TEMPORARY maintenance route — replaces legacy base64 data-URI product
 * images (stored inline in ProductImage.url by the pre-Supabase-storage
 * upload fallback) with static file paths under /products/.
 *
 * Body: { replacements: Array<{ productId: string, newUrl: string }> }
 * For each product, every ProductImage row whose url starts with `data:`
 * is updated to newUrl. Admin session required.
 *
 * This route is removed again after the one-time migration runs.
 */
export async function POST(req: Request) {
  const session = await getSession()
  const role = (session?.user as any)?.role
  if (!session || role !== 'ADMIN') {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })
  }

  let body: any
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid JSON' }, { status: 400 })
  }

  const replacements: Array<{ productId: string; newUrl: string }> = body?.replacements ?? []
  if (!Array.isArray(replacements) || replacements.length === 0) {
    return NextResponse.json({ ok: false, error: 'replacements[] required' }, { status: 400 })
  }

  let updated = 0
  const detail: string[] = []
  for (const r of replacements) {
    if (!r.productId || !r.newUrl || !r.newUrl.startsWith('/products/')) {
      detail.push(`skipped invalid: ${JSON.stringify(r).slice(0, 80)}`)
      continue
    }
    const rows = await query(
      `UPDATE "ProductImage" SET url = $1 WHERE "productId" = $2 AND url LIKE 'data:%' RETURNING id`,
      [r.newUrl, r.productId],
    )
    const n = rows.length
    updated += n
    detail.push(`${r.productId.slice(0, 8)} -> ${r.newUrl} (${n} rows)`)
  }

  return NextResponse.json({ ok: true, updated, detail })
}
