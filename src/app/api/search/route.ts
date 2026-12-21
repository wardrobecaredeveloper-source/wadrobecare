import { NextRequest, NextResponse } from 'next/server'
import { getProducts } from '@/lib/queries'

export const dynamic = 'force-dynamic'

/**
 * Slim product-search endpoint used by the storefront search overlay.
 *
 * WHY THIS EXISTS: the overlay is a Client Component. It used to import
 * getProducts() from '@/lib/queries' directly, which dragged the Node-only
 * `pg` driver into the browser bundle — the call then failed at runtime
 * ("No connection string available") and every search showed "No products
 * found". Calling a server route keeps the DB access server-side and
 * returns only the slim fields the overlay renders (small JSON payload —
 * good for the Neon 5 GB egress budget too).
 */
export async function GET(req: NextRequest) {
  const q = (req.nextUrl.searchParams.get('q') ?? '').trim()
  if (!q) return NextResponse.json({ results: [] })

  try {
    const products = await getProducts({ search: q, limit: 8 })
    // Return only what the overlay renders — nothing more.
    const results = products.map((p: any) => ({
      id: p.id,
      slug: p.slug,
      name: p.name,
      price: p.price,
      salePrice: p.salePrice ?? null,
      categoryName: p.category?.name ?? null,
      image: p.images?.[0]?.url ?? null,
    }))
    return NextResponse.json({ results })
  } catch (e: any) {
    console.error('[api/search] failed:', e?.message)
    return NextResponse.json({ results: [], error: 'Search failed' }, { status: 500 })
  }
}
