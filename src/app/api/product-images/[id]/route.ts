import { queryOne } from '@/lib/db-pg'
import { NextRequest, NextResponse } from 'next/server'

/**
 * Serve a ProductImage row as a real, cacheable image response.
 *
 * WHY THIS EXISTS: when no external storage (Supabase Storage / R2) is
 * configured, admin uploads fall back to storing the image as a
 * `data:image/jpeg;base64,...` URI directly in the "ProductImage".url
 * column. The storefront queries deliberately filter those rows out of
 * page payloads (a base64 blob would ride along on every catalogue query
 * and burn the Neon 5 GB/month egress budget), which made those products
 * show NO images at all on the storefront.
 *
 * This route closes that gap:
 *  - data: URI rows  -> decoded binary, `Cache-Control: immutable, 1y`
 *  - http(s) URLs    -> 302 redirect (one canonical URL, CDN-cached)
 *  - local paths     -> 302 redirect to the static asset
 *
 * The DB payload for a page stays tiny (the query layer rewrites the URL
 * to `/api/product-images/<id>` in SQL, so base64 never leaves the DB
 * inside page payloads). The base64 row itself is read from the DB once
 * per unique image per cache lifetime and then cached immutably by the
 * browser — bounded, predictable egress instead of base64 on every page.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_BYTES = 5 * 1024 * 1024 // 5MB decoded safety cap

export const dynamic = 'force-dynamic'

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params
  if (!UUID_RE.test(id)) {
    return NextResponse.json({ error: 'Invalid image id' }, { status: 400 })
  }

  let row: { url: string } | null = null
  try {
    row = await queryOne<{ url: string }>(
      `SELECT url FROM "ProductImage" WHERE id = $1`,
      [id],
    )
  } catch {
    row = null
  }
  const url = row?.url
  if (!url) {
    return NextResponse.json({ error: 'Image not found' }, { status: 404 })
  }

  // data: URI → decode and serve as binary
  const m = /^data:([^;,]+)?((?:;[^;,]+)*);base64,([\s\S]*)$/.exec(url)
  if (m) {
    const mime = m[1] || 'image/jpeg'
    try {
      const b64 = m[3]
      const bin = atob(b64)
      if (bin.length > MAX_BYTES) {
        return NextResponse.json({ error: 'Image too large' }, { status: 413 })
      }
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
      return new NextResponse(bytes, {
        status: 200,
        headers: {
          'Content-Type': mime,
          'Content-Length': String(bytes.length),
          // Browsers never re-request these URLs (immutable content),
          // so each unique image costs at most one DB read per visitor.
          'Cache-Control': 'public, max-age=31536000, immutable',
        },
      })
    } catch {
      return NextResponse.json({ error: 'Could not decode image' }, { status: 500 })
    }
  }

  // Fully-qualified remote URL → redirect
  if (/^https?:\/\//i.test(url)) {
    return NextResponse.redirect(url, 302)
  }

  // Local asset path (e.g. /products/x.jpg) → redirect to the static file
  const safePath = url.replace(/^\/+/, '/')
  if (/^[-/a-zA-Z0-9._]+$/.test(safePath) && !safePath.includes('..')) {
    return NextResponse.redirect(new URL(safePath, req.url), 302)
  }

  return NextResponse.json({ error: 'Unsupported image reference' }, { status: 422 })
}
