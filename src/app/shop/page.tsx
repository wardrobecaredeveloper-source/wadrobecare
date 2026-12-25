import { Navbar } from '@/components/layout/navbar'
import { Footer } from '@/components/layout/footer'
import { ProductCard } from '@/components/product/product-card'
import { ShopFilters } from '@/components/shop/shop-filters'
import { getCategories, getProductsPage } from '@/lib/queries'
import { resolveCategorySlug } from '@/lib/category-hubs'
import { Suspense } from 'react'
import Link from 'next/link'
import { ArrowRight } from 'lucide-react'

export const dynamic = 'force-dynamic'

type SearchParams = Promise<{ [key: string]: string | string[] | undefined }>

export async function generateMetadata({ searchParams }: { searchParams: SearchParams }) {
  const sp = await searchParams
  const category = typeof sp.category === 'string' ? sp.category : undefined
  if (category) {
    const categories = await getCategories()
    const dbSlug = resolveCategorySlug(category)
    // Match top-level categories AND their children so /shop?category=blazers
    // gets the real category name, not the generic "Shop All".
    const activeCat =
      categories.find((c) => c.slug === dbSlug) ??
      categories.flatMap((c) => c.children).find((ch) => ch.slug === dbSlug)
    if (activeCat) {
      return {
        title: activeCat.name,
        description: `Shop ${activeCat.name} at Wardrobecare Clothing — distinguished men's fashion curated for everyday confidence.`,
      }
    }
  }
  return {
    title: 'Shop All',
    description: 'Browse the full Wardrobecare collection — distinguished men\'s fashion curated for everyday confidence.',
  }
}

const ALL_SIZES = ['S', 'M', 'L', 'XL', 'XXL', '30', '32', '34', '36', '38', '40', '41', '42', '43', '44', '45', 'OS']

const PAGE_SIZE = 24

/** Build a /shop URL that preserves the active filters and moves to `page`. */
function pageHref(
  filters: { category?: string; search?: string; sort?: string; size?: string; tag?: string; minPrice?: number; maxPrice?: number },
  page: number,
): string {
  const sp = new URLSearchParams()
  if (filters.category) sp.set('category', filters.category)
  if (filters.search) sp.set('search', filters.search)
  if (filters.sort && filters.sort !== 'featured') sp.set('sort', filters.sort)
  if (filters.size) sp.set('size', filters.size)
  if (filters.tag) sp.set('tag', filters.tag)
  if (filters.minPrice !== undefined) sp.set('minPrice', String(filters.minPrice))
  if (filters.maxPrice !== undefined) sp.set('maxPrice', String(filters.maxPrice))
  if (page > 1) sp.set('page', String(page))
  const qs = sp.toString()
  return qs ? `/shop?${qs}` : '/shop'
}

/** Page numbers with ellipsis gaps: 1 … 4 5 6 … 12. */
function pageList(current: number, total: number): (number | 'gap')[] {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1)
  const keep = new Set<number>()
  const add = (n: number) => { if (n >= 1 && n <= total) keep.add(n) }
  add(1); add(2)
  add(current - 1); add(current); add(current + 1)
  add(total - 1); add(total)
  const sorted = [...keep].sort((a, b) => a - b)
  const out: (number | 'gap')[] = []
  let prev = 0
  for (const n of sorted) {
    if (n - prev > 1) out.push('gap')
    out.push(n)
    prev = n
  }
  return out
}

const PAGE_BTN = 'inline-flex items-center justify-center min-w-9 px-2 py-1.5 border text-[11px] tabular-nums tracking-[0.1em] transition-colors'
const PAGE_BTN_IDLE = 'border-foreground/20 text-foreground/70 hover:border-foreground hover:text-foreground'
const PAGE_BTN_ACTIVE = 'border-foreground bg-foreground text-background'
const PAGE_BTN_OFF = 'border-transparent text-foreground/30 pointer-events-none'

export default async function ShopPage({ searchParams }: { searchParams: SearchParams }) {
  const sp = await searchParams
  const category = typeof sp.category === 'string' ? sp.category : undefined
  const search = typeof sp.search === 'string' ? sp.search : undefined
  const sort = typeof sp.sort === 'string' ? sp.sort : 'featured'
  const size = typeof sp.size === 'string' ? sp.size : undefined
  const tag = typeof sp.tag === 'string' ? sp.tag : undefined
  const minPrice = sp.minPrice ? Number(sp.minPrice) : undefined
  const maxPrice = sp.maxPrice ? Number(sp.maxPrice) : undefined
  const pageNum = Math.max(1, parseInt(typeof sp.page === 'string' ? sp.page : '1') || 1)

  const filters = { category, search, sort, size, tag, minPrice, maxPrice }

  const [{ products, total, page, totalPages }, categories] = await Promise.all([
    getProductsPage({ ...filters, page: pageNum, pageSize: PAGE_SIZE }),
    getCategories(),
  ])

  const dbSlug = category ? resolveCategorySlug(category) : undefined
  // Resolve the active category for the page title — including child
  // categories (blazers, t-shirts…), not just the top-level slugs.
  const activeCat = dbSlug
    ? (categories.find((c) => c.slug === dbSlug)
        ?? categories.flatMap((c) => c.children).find((ch) => ch.slug === dbSlug))
    : undefined
  const title = activeCat?.name
    ?? (tag ? tag.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase())
    : (search ? `Results for "${search}"` : 'All Products'))

  return (
    <>
      <Navbar />
      <main className="bg-background min-h-screen">
        <div className="border-b border-border">
          <div className="mx-auto max-w-[1600px] px-6 lg:px-10 py-12 md:py-20">
            <p className="text-[11px] uppercase tracking-[0.25em] text-muted-foreground mb-3">
              The Wardrobecare Edit
            </p>
            <h1 className="font-display text-4xl md:text-6xl lg:text-7xl leading-[1] tracking-[-0.02em]">
              {title}
            </h1>
            <p className="text-sm text-muted-foreground mt-4 max-w-xl leading-relaxed">
              Distinguished men&apos;s fashion, curated for the modern wardrobe. From essential tees to tailored suits, fragrance to footwear.
            </p>
          </div>
        </div>

        <div className="mx-auto max-w-[1600px] px-4 sm:px-6 lg:px-10 py-8 md:py-12">
          <div className="flex flex-col lg:flex-row gap-8 lg:gap-12">
            <Suspense fallback={<div className="hidden lg:block w-64" />}>
              <ShopFilters categories={categories} sizes={ALL_SIZES} priceRange={[0, 200000]} productCount={total} />
            </Suspense>

            <div className="flex-1 min-w-0 w-full">
              <div className="hidden lg:flex items-center justify-between mb-6 md:mb-8 pb-4 border-b border-border">
                <p className="text-xs text-muted-foreground">
                  {total} {total === 1 ? 'product' : 'products'}
                  {totalPages > 1 ? ` · page ${page} of ${totalPages}` : ''}
                </p>
                <p className="text-[10px] uppercase tracking-[0.2em] text-muted-foreground">
                  Curated by Wardrobecare
                </p>
              </div>

              {products.length === 0 ? (
                <div className="py-32 text-center">
                  <h3 className="font-display text-3xl mb-3">No products found</h3>
                  <p className="text-sm text-muted-foreground mb-8 max-w-md mx-auto">
                    Try adjusting your filters or browse our full collection.
                  </p>
                  <a
                    href="/shop"
                    className="inline-flex items-center gap-2 bg-foreground text-background px-8 py-3 text-[11px] uppercase tracking-[0.2em] hover:bg-foreground/90 transition-colors"
                  >
                    View All Products
                  </a>
                </div>
              ) : (
                <>
                  <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-3 xl:grid-cols-4 gap-x-4 gap-y-10 md:gap-x-6 md:gap-y-14">
                    {products.map((p, i) => (
                      <ProductCard key={p.id} product={p} priority={i < 4} />
                    ))}
                  </div>

                  {/* Pagination — larger catalogues page through the full grid
                      instead of silently capping the listing. */}
                  {totalPages > 1 && (
                    <nav aria-label="Pagination" className="mt-14 flex flex-col items-center gap-4">
                      <div className="flex flex-wrap items-center justify-center gap-1.5">
                        {page > 1 ? (
                          <Link
                            href={pageHref(filters, page - 1)}
                            rel="prev"
                            className={`${PAGE_BTN} ${PAGE_BTN_IDLE} gap-1.5`}
                          >
                            <span aria-hidden>←</span> Prev
                          </Link>
                        ) : (
                          <span aria-disabled="true" className={`${PAGE_BTN} ${PAGE_BTN_OFF} gap-1.5`}>
                            <span aria-hidden>←</span> Prev
                          </span>
                        )}
                        {pageList(page, totalPages).map((n, idx) =>
                          n === 'gap' ? (
                            <span key={`gap-${idx}`} className="px-1.5 py-1.5 text-[11px] text-muted-foreground" aria-hidden>
                              …
                            </span>
                          ) : n === page ? (
                            <span key={n} aria-current="page" className={`${PAGE_BTN} ${PAGE_BTN_ACTIVE}`}>
                              {n}
                            </span>
                          ) : (
                            <Link key={n} href={pageHref(filters, n)} className={`${PAGE_BTN} ${PAGE_BTN_IDLE}`}>
                              {n}
                            </Link>
                          ),
                        )}
                        {page < totalPages ? (
                          <Link
                            href={pageHref(filters, page + 1)}
                            rel="next"
                            className={`${PAGE_BTN} ${PAGE_BTN_IDLE} gap-1.5`}
                          >
                            Next <span aria-hidden>→</span>
                          </Link>
                        ) : (
                          <span aria-disabled="true" className={`${PAGE_BTN} ${PAGE_BTN_OFF} gap-1.5`}>
                            Next <span aria-hidden>→</span>
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-muted-foreground">
                        Page {page} of {totalPages} · {total} product{total === 1 ? '' : 's'}
                      </p>
                    </nav>
                  )}
                </>
              )}
            </div>
          </div>
        </div>

        {/* Cross-link to Services */}
        <div className="mx-auto max-w-[1600px] px-4 sm:px-6 lg:px-10 pb-16">
          <div className="bg-secondary/60 p-8 md:p-10 flex flex-col md:flex-row items-start md:items-center justify-between gap-6 border border-border/60">
            <div>
              <p className="text-[11px] uppercase tracking-[0.25em] text-muted-foreground mb-2">
                Need help finding the right piece?
              </p>
              <h3 className="font-display text-2xl md:text-3xl tracking-tight">
                Explore our styling services.
              </h3>
              <p className="text-sm text-muted-foreground mt-2 max-w-md">
                Personal shopping, wardrobe consultations, home fittings, and distinguished sourcing — built around you.
              </p>
            </div>
            <Link
              href="/services"
              className="group inline-flex items-center gap-3 bg-foreground text-background px-8 py-4 text-[11px] uppercase tracking-[0.2em] hover:bg-foreground/90 transition-colors flex-shrink-0"
            >
              Explore Services
              <ArrowRight className="h-3.5 w-3.5 group-hover:translate-x-1 transition-transform" />
            </Link>
          </div>
        </div>
      </main>
      <Footer />
    </>
  )
}
