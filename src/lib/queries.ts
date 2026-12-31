// import type { OrderStatus } from '@prisma/client'
// import type { Prisma } from '@prisma/client'
import { query, queryOne, num, numOrNull } from '@/lib/db-pg'
import { resolveCategorySlug } from '@/lib/category-hubs'
import { cached } from '@/lib/ttl-cache'

// ============================================================
// CATALOGUE QUERIES
// ============================================================

/**
 * Pre-existing Category columns only — used in explicit `select` to avoid
 * fetching the new SEO Manager columns (seoH1, seoIntroText, seoOgImage,
 * noindex, inSitemap) that may not exist on the production DB yet.
 *
 * Without this, `(await getDb()).category.findUnique({ include: { ... } })` would emit
 * `SELECT * FROM Category` which fails on a DB that hasn't had the SEO
 * migration applied. With explicit `select`, Prisma only fetches the
 * columns listed here.
 *
 * Exported so other files (e.g. src/actions/store.ts) can reuse the same
 * safe column list.
 */
export const CATEGORY_SELECT_BASE = {
  id: true,
  name: true,
  slug: true,
  description: true,
  parentId: true,
  image: true,
  order: true,
  featured: true,
  active: true,
  seoTitle: true,
  seoDescription: true,
  seoKeywords: true,
  createdAt: true,
  updatedAt: true,
} as const

export const CATEGORY_SELECT_WITH_PARENT = {
  ...CATEGORY_SELECT_BASE,
  parent: { select: { name: true } },
} as const

/**
 * Pre-existing Product columns only — same rationale as above.
 * Exported for reuse in src/actions/store.ts and other files.
 */
export const PRODUCT_SELECT_BASE = {
  id: true,
  name: true,
  slug: true,
  description: true,
  sku: true,
  price: true,
  salePrice: true,
  costPrice: true,
  currency: true,
  categoryId: true,
  brandId: true,
  tags: true,
  featured: true,
  published: true,
  rating: true,
  reviewCount: true,
  outOfStock: true,
  freeShipping: true,
  seoTitle: true,
  seoDescription: true,
  seoKeywords: true,
  canonicalUrl: true,
  ogImage: true,
  status: true,
  createdAt: true,
  updatedAt: true,
} as const

export type ProductWithRelations = any

// ============================================================
// RAW PG HELPERS (no Prisma Wasm engine — works on Workers free tier)
// ============================================================

/**
 * Map a raw pg Product row to the same shape Prisma would return.
 * Converts numeric strings to numbers, handles nulls.
 */
function mapProductRow(row: Record<string, any>): Record<string, any> {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    features: row.features,
    material: row.material,
    fit: row.fit,
    care: row.care,
    sku: row.sku,
    price: num(row.price),
    salePrice: numOrNull(row.salePrice),
    costPrice: numOrNull(row.costPrice),
    currency: row.currency,
    categoryId: row.categoryId,
    brandId: row.brandId,
    tags: row.tags,
    featured: row.featured,
    published: row.published,
    rating: numOrNull(row.rating),
    reviewCount: row.reviewCount,
    outOfStock: row.outOfStock,
    freeShipping: row.freeShipping,
    seoTitle: row.seoTitle,
    seoDescription: row.seoDescription,
    seoKeywords: row.seoKeywords,
    canonicalUrl: row.canonicalUrl,
    ogImage: row.ogImage,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function mapVariantRow(row: Record<string, any>): Record<string, any> {
  return {
    id: row.id,
    productId: row.productId,
    size: row.size,
    color: row.color,
    sku: row.sku,
    price: numOrNull(row.price),
    stock: row.stock,
    reservedStock: row.reservedStock,
    lowStockThreshold: row.lowStockThreshold,
    weightKg: numOrNull(row.weightKg),
    imageUrl: row.imageUrl,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function mapCategoryRow(row: Record<string, any>): Record<string, any> {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    parentId: row.parentId,
    image: row.image,
    order: row.order,
    featured: row.featured,
    active: row.active,
    seoTitle: row.seoTitle,
    seoDescription: row.seoDescription,
    seoKeywords: row.seoKeywords,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

/**
 * Fetch product relations (images, variants, categories) for a set of
 * product IDs and attach them to each product object. Uses batch queries
 * (WHERE ... = ANY($1::text[])) — only 3 extra queries regardless of
 * product count.
 */
async function attachProductRelations(products: Record<string, any>[]): Promise<Record<string, any>[]> {
  if (products.length === 0) return products

  const productIds = products.map(p => p.id)
  const categoryIds = [...new Set(products.map(p => p.categoryId).filter(Boolean))] as string[]

  // Fetch images (all products at once).
  // data: URI rows are rewritten to /api/product-images/<id> IN SQL — the
  // base64 blob never leaves the database inside page payloads (the
  // DB-egress lesson — see the 5 GB Neon cap). The tiny route URL rides
  // along instead, and the route itself serves the decoded binary with
  // immutable cache headers. Admin forms still see the raw data: URI.
  const imageRows = await query(
    `SELECT id, "productId",
            CASE WHEN url LIKE 'data:%' THEN '/api/product-images/' || id ELSE url END AS url,
            "altText", position
     FROM "ProductImage"
     WHERE "productId" = ANY($1::text[]) ORDER BY position ASC`,
    [productIds],
  )
  const imagesByProduct: Record<string, any[]> = {}
  for (const img of imageRows) {
    if (!imagesByProduct[img.productId]) imagesByProduct[img.productId] = []
    imagesByProduct[img.productId].push({
      id: img.id, url: img.url, altText: img.altText, position: img.position, productId: img.productId,
    })
  }

  // Fetch variants (all products at once). A variant imageUrl stored as a
  // data: URI used to drop the WHOLE ROW (sizes/stock/price vanished with
  // it — a product whose variants all had data: images showed no sizes at
  // all). Keep the row and null only the image: the blob never leaves the
  // DB, the variant data survives (2026-12-31 fix).
  const variantRows = await query(
    `SELECT id, "productId", size, color, sku, price, stock, "reservedStock",
            "lowStockThreshold", "weightKg",
            CASE WHEN "imageUrl" LIKE 'data:%' THEN NULL ELSE "imageUrl" END AS "imageUrl",
            "createdAt", "updatedAt"
     FROM "ProductVariant" WHERE "productId" = ANY($1::text[])`,
    [productIds],
  )
  const variantsByProduct: Record<string, any[]> = {}
  for (const v of variantRows) {
    if (!variantsByProduct[v.productId]) variantsByProduct[v.productId] = []
    variantsByProduct[v.productId].push(mapVariantRow(v))
  }

  // Fetch categories (all at once)
  let categoriesById: Record<string, any> = {}
  if (categoryIds.length > 0) {
    const catRows = await query(
      `SELECT id, name, slug, description, "parentId", image, "order", featured, active,
              "seoTitle", "seoDescription", "seoKeywords", "createdAt", "updatedAt"
       FROM "Category" WHERE id = ANY($1::text[])`,
      [categoryIds],
    )
    for (const c of catRows) {
      categoriesById[c.id] = mapCategoryRow(c)
    }
    // Fetch parent names
    const parentIds = [...new Set(Object.values(categoriesById).map((c: any) => c.parentId).filter(Boolean))] as string[]
    if (parentIds.length > 0) {
      const parentRows = await query(`SELECT id, name FROM "Category" WHERE id = ANY($1::text[])`, [parentIds])
      const parentsById: Record<string, string> = {}
      for (const p of parentRows) parentsById[p.id] = p.name
      for (const cId of Object.keys(categoriesById)) {
        const parentId = categoriesById[cId].parentId
        if (parentId && parentsById[parentId]) {
          categoriesById[cId].parent = { name: parentsById[parentId] }
        } else {
          categoriesById[cId].parent = null
        }
      }
    }
  }

  // Attach to products
  for (const p of products) {
    p.images = imagesByProduct[p.id] || []
    p.variants = variantsByProduct[p.id] || []
    p.category = p.categoryId ? (categoriesById[p.categoryId] || null) : null
  }

  return products
}

// ============================================================
// RAW PG QUERY FUNCTIONS (replace Prisma for customer-facing pages)
// ============================================================

const PRODUCT_COLUMNS = `id, name, slug, description, features, material, fit, care, sku, price, "salePrice", "costPrice",
  currency, "categoryId", "brandId", tags, featured, published, rating, "reviewCount",
  "outOfStock", "freeShipping",
  "seoTitle", "seoDescription", "seoKeywords",
  "canonicalUrl", "ogImage", status, "createdAt", "updatedAt"`

const CATEGORY_COLUMNS = `id, name, slug, description, "parentId", image, "order", featured,
  active, "seoTitle", "seoDescription", "seoKeywords", "createdAt", "updatedAt"`

export async function getCategories() {
  // Cached 60s per isolate — the category tree is rendered by the homepage
  // and the shop on every request; this is one of the biggest DB egress savers.
  return cached('catalogue:category-tree', 60_000, async () => {
    const parents = await query(`SELECT ${CATEGORY_COLUMNS} FROM "Category" WHERE "parentId" IS NULL ORDER BY "order" ASC`)
    const parentIds = parents.map((c: any) => c.id)
    let children: any[] = []
    if (parentIds.length > 0) {
      children = await query(`SELECT ${CATEGORY_COLUMNS} FROM "Category" WHERE "parentId" = ANY($1::text[]) ORDER BY name ASC`, [parentIds])
    }
    const childrenByParent: Record<string, any[]> = {}
    for (const c of children) {
      const mapped = mapCategoryRow(c)
      if (!childrenByParent[c.parentId]) childrenByParent[c.parentId] = []
      childrenByParent[c.parentId].push(mapped)
    }
    return parents.map((p: any) => ({
      ...mapCategoryRow(p),
      children: childrenByParent[p.id] || [],
    }))
  })
}

export async function getAllCategories() {
  const all = await query(`SELECT ${CATEGORY_COLUMNS} FROM "Category" ORDER BY name ASC`)
  const parents = all.filter((c: any) => !c.parentId)
  const children = all.filter((c: any) => c.parentId)
  const childrenByParent: Record<string, any[]> = {}
  for (const c of children) {
    const mapped = mapCategoryRow(c)
    if (!childrenByParent[c.parentId]) childrenByParent[c.parentId] = []
    childrenByParent[c.parentId].push(mapped)
  }
  // Fetch parent names
  const parentIds = [...new Set(all.map((c: any) => c.parentId).filter(Boolean))] as string[]
  let parentNames: Record<string, string> = {}
  if (parentIds.length > 0) {
    const parentRows = await query(`SELECT id, name FROM "Category" WHERE id = ANY($1::text[])`, [parentIds])
    for (const p of parentRows) parentNames[p.id] = p.name
  }
  return parents.map((p: any) => {
    const mapped = mapCategoryRow(p)
    mapped.parent = mapped.parentId ? { name: parentNames[mapped.parentId] || '' } : null
    mapped.children = childrenByParent[p.id] || []
    return mapped
  })
}

export async function getCategoryBySlug(slug: string) {
  const row = await queryOne(`SELECT ${CATEGORY_COLUMNS} FROM "Category" WHERE slug = $1`, [slug])
  if (!row) return null
  const cat = mapCategoryRow(row)
  // Fetch parent name
  if (cat.parentId) {
    const parent = await queryOne(`SELECT name FROM "Category" WHERE id = $1`, [cat.parentId])
    cat.parent = parent ? { name: parent.name } : null
  } else {
    cat.parent = null
  }
  // Fetch children
  const children = await query(`SELECT ${CATEGORY_COLUMNS} FROM "Category" WHERE "parentId" = $1 ORDER BY name ASC`, [cat.id])
  cat.children = children.map(mapCategoryRow)
  return cat
}


export type HubProduct = {
  id: string
  name: string
  slug: string
  price: number
  salePrice: number | null
  image: string | null
}

export type HubSection = {
  slug: string
  name: string
  description: string
  count: number
  products: HubProduct[]
}

export type HubGroupData = {
  label: string
  sections: HubSection[]
}

export type HubData = {
  totalProducts: number
  totalCategories: number
  groups: HubGroupData[]
}

export async function getHubData(rootSlug: string, groups: { label: string; subs: { slug: string; label: string; description: string }[] }[]): Promise<HubData> {
  return cached(`catalogue:hub:${rootSlug}`, 60_000, async () => {
  const sections = await Promise.all(
    groups.flatMap((group) =>
      group.subs.map(async (sub) => {
        const catRows = await query(`SELECT ${CATEGORY_COLUMNS} FROM "Category" WHERE slug = $1`, [sub.slug])
        const category = catRows[0] ? mapCategoryRow(catRows[0]) : null
        if (!category) return null
        // Product rail (4 thumbs) runs alongside the real published count for
        // this category — the rail is capped at 4, but the count shown to
        // shoppers must be the true catalogue size (e.g. "97 pieces"), not
        // the rail length.
        const [prodRows, countRow] = await Promise.all([
          query(
            `SELECT p.id, p.name, p.slug, p.price, p."salePrice"\n           FROM "Product" p WHERE p.published = true AND p."categoryId" = $1\n           ORDER BY p.featured DESC, p."createdAt" DESC LIMIT 4`,
            [category.id],
          ),
          queryOne<any>(
            `SELECT COUNT(*)::int AS count FROM "Product" p WHERE p.published = true AND p."categoryId" = $1`,
            [category.id],
          ),
        ])
        const imageRows = prodRows.length > 0
          ? await query(`SELECT "productId", id, CASE WHEN url LIKE 'data:%' THEN '/api/product-images/' || id ELSE url END AS url, "altText", position FROM "ProductImage" WHERE "productId" = ANY($1::text[]) ORDER BY position ASC`, [prodRows.map(p => p.id)])
          : []
        const imagesByProduct: Record<string, any> = {}
        for (const img of imageRows) { imagesByProduct[img.productId] = img }
        const mappedProducts = prodRows.map(p => ({
          id: p.id, name: p.name, slug: p.slug,
          price: num(p.price), salePrice: numOrNull(p.salePrice),
          image: imagesByProduct[p.id]?.url ?? null,
        }))
        return {
          groupLabel: group.label,
          section: {
            slug: category.slug, name: sub.label, description: sub.description,
            count: num(countRow?.count ?? 0), products: mappedProducts,
          },
        }
      }),
    ),
  )
  const byGroup = new Map<string, HubSection[]>()
  for (const item of sections) {
    if (!item) continue
    const current = byGroup.get(item.groupLabel) ?? []
    current.push(item.section)
    byGroup.set(item.groupLabel, current)
  }
  const dataGroups = groups
    .map((group) => ({ label: group.label, sections: byGroup.get(group.label) ?? [] }))
    .filter((group) => group.sections.length > 0)

  return {
    totalProducts: dataGroups.reduce(
      (sum, group) => sum + group.sections.reduce((n, section) => n + section.count, 0),
      0,
    ),
    totalCategories: dataGroups.reduce((sum, group) => sum + group.sections.length, 0),
    groups: dataGroups,
  }
  })
}

export type ProductQueryParams = {
  category?: string
  search?: string
  sort?: string
  minPrice?: number
  maxPrice?: number
  size?: string
  tag?: string
  limit?: number
  page?: number
  featuredOnly?: boolean
  publishedOnly?: boolean
}

/**
 * Shared WHERE builder for storefront product listings. Used by BOTH the
 * page query and the COUNT query so a paginated total always matches the
 * filtered result exactly.
 */
async function buildProductFilters(
  params: Pick<ProductQueryParams, 'category' | 'search' | 'tag' | 'minPrice' | 'maxPrice' | 'size' | 'featuredOnly' | 'publishedOnly'>,
): Promise<{ whereSql: string; paramsArr: any[] }> {
  const {
    category, search, tag, minPrice, maxPrice, size, featuredOnly, publishedOnly = true,
  } = params

  const conditions: string[] = []
  const paramsArr: any[] = []
  let paramIdx = 1

  if (publishedOnly) {
    conditions.push(`p.published = true`)
  }

  if (category) {
    // Resolve legacy slugs (e.g. old "mens-clothing-surulere-lagos") to the
    // current short DB slugs (e.g. "clothing") via the HUB_SLUG_MAP.
    const dbSlug = resolveCategorySlug(category)
    // Look up category by slug + children
    const cat = await queryOne(`SELECT id FROM "Category" WHERE slug = $1`, [dbSlug])
    if (cat) {
      const childCats = await query(`SELECT id FROM "Category" WHERE "parentId" = $1`, [cat.id])
      const catIds = [cat.id, ...childCats.map((c: any) => c.id)]
      conditions.push(`p."categoryId" = ANY($${paramIdx}::text[])`)
      paramsArr.push(catIds)
      paramIdx++
    } else {
      // Unknown category slug — return NO products rather than silently
      // dropping the filter (which used to render every product under a
      // "category" page). The shop shows its "No products found" state.
      conditions.push(`FALSE`)
    }
  }

  if (tag) {
    const tagNormalized = tag.replace(/-/g, ' ').toLowerCase()
    conditions.push(`p.tags ILIKE '%' || $${paramIdx} || '%'`)
    paramsArr.push(tagNormalized)
    paramIdx++
  }

  if (search) {
    conditions.push(`(p.name ILIKE '%' || $${paramIdx} || '%' OR p.description ILIKE '%' || $${paramIdx} || '%' OR p.tags ILIKE '%' || $${paramIdx} || '%' OR p.sku ILIKE '%' || $${paramIdx} || '%')`)
    paramsArr.push(search)
    paramIdx++
  }

  if (minPrice !== undefined) {
    conditions.push(`p.price >= $${paramIdx}`)
    paramsArr.push(minPrice)
    paramIdx++
  }

  if (maxPrice !== undefined) {
    conditions.push(`p.price <= $${paramIdx}`)
    paramsArr.push(maxPrice)
    paramIdx++
  }

  if (size) {
    conditions.push(`EXISTS (SELECT 1 FROM "ProductVariant" pv WHERE pv."productId" = p.id AND pv.size = $${paramIdx})`)
    paramsArr.push(size)
    paramIdx++
  }

  if (featuredOnly) {
    conditions.push(`p.featured = true`)
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
  return { whereSql, paramsArr }
}

/**
 * Deterministic ORDER BY for product listings. Every sort ends with a
 * createdAt + id tiebreaker — required so paginated pages are stable
 * (otherwise rows can repeat or vanish between pages).
 */
function productOrderBy(sort?: string): string {
  return (
    sort === 'newest' ? `ORDER BY p."createdAt" DESC, p.id DESC` :
    sort === 'price-asc' ? `ORDER BY p.price ASC, p."createdAt" DESC, p.id DESC` :
    sort === 'price-desc' ? `ORDER BY p.price DESC, p."createdAt" DESC, p.id DESC` :
    `ORDER BY p.featured DESC, p."createdAt" DESC, p.id DESC`
  )
}

/** Map raw rows and attach relations + campaign pricing. */
async function hydrateProducts(rows: Record<string, any>[]): Promise<Record<string, any>[]> {
  const products = rows.map(mapProductRow)
  await attachProductRelations(products)
  // Attach campaign prices: if a product is in a LIVE or SCHEDULED sale,
  // override its salePrice + add campaignPct/saleName so the ProductCard
  // shows the discounted price (not just the manual salePrice).
  await attachCampaignPrices(products)
  return products
}

export async function getProducts(params: ProductQueryParams) {
  const { sort = 'featured', limit = 50, page } = params
  const { whereSql, paramsArr } = await buildProductFilters(params)

  const offset = page && page > 1 ? (page - 1) * limit : 0
  let sql = `SELECT ${PRODUCT_COLUMNS} FROM "Product" p ${whereSql} ${productOrderBy(sort)} LIMIT $${paramsArr.length + 1}`
  const bindParams: any[] = [...paramsArr, limit]
  if (offset > 0) {
    sql += ` OFFSET $${paramsArr.length + 2}`
    bindParams.push(offset)
  }
  const rows = await query(sql, bindParams)
  return hydrateProducts(rows)
}

/**
 * Paginated storefront listing used by /shop. Returns the page slice AND the
 * filtered total so the grid can show "24 of 97 products" plus page
 * controls. The requested page is clamped to the last page, so a stale link
 * (e.g. a category that shrank) renders the last page instead of an empty
 * grid.
 */
export async function getProductsPage(
  params: ProductQueryParams & { page?: number; pageSize?: number },
): Promise<{
  products: Record<string, any>[]
  total: number
  page: number
  pageSize: number
  totalPages: number
}> {
  const { sort = 'featured', page = 1, pageSize = 24 } = params
  const { whereSql, paramsArr } = await buildProductFilters(params)

  const countRow = await queryOne<any>(
    `SELECT COUNT(*)::int AS total FROM "Product" p ${whereSql}`,
    paramsArr,
  )
  const total = num(countRow?.total ?? 0)
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const safePage = Math.min(Math.max(1, page), totalPages)

  const rows = await query(
    `SELECT ${PRODUCT_COLUMNS} FROM "Product" p ${whereSql} ${productOrderBy(sort)} LIMIT $${paramsArr.length + 1} OFFSET $${paramsArr.length + 2}`,
    [...paramsArr, pageSize, (safePage - 1) * pageSize],
  )
  const products = await hydrateProducts(rows)
  return { products, total, page: safePage, pageSize, totalPages }
}

/**
 * For each product, look up the LIVE/SCHEDULED sales and — if the product
 * is in any of them — set its `salePrice` to the campaign price and stamp
 * `campaignPct` + `campaignSaleName` so the UI can show "Sale -X%".
 *
 * This runs as a single SQL query (no N+1). If there are no active sales,
 * it returns the products unchanged.
 */
async function attachCampaignPrices(products: any[]) {
  if (products.length === 0) return
  try {
    // Pull all LIVE/SCHEDULED sales + their items, in one query.
    // Cached 30s per isolate — this query runs on EVERY storefront listing;
    // the cache keeps a burst of visitors to a single DB round trip.
    // invalidateSaleCache() clears it when campaigns change.
    const salesRows = await cached('campaign:active-pricing', 30_000, () => query<any>(`
      SELECT s.id AS "saleId", s.name AS "saleName", s."defaultPct", s.status, s."startsAt", s."endsAt", s."endedAt", s.kind,
             COALESCE((
               SELECT json_agg(json_build_object('productId', si."productId", 'pct', si.pct, 'reason', si.reason))
               FROM "SaleItem" si WHERE si."saleId" = s.id
             ), '[]') AS items
      FROM "Sale" s
      WHERE s.status IN ('LIVE', 'SCHEDULED')
    `))
    if (!salesRows || salesRows.length === 0) return

    // Clock rule (client's mockup): a sale's prices apply ONLY between its
    // own start and end. A SCHEDULED sale that hasn't started yet, or a
    // LIVE sale whose end has passed / that was ended early, must NOT
    // discount anything. No background job flips statuses — the clock
    // decides on every render.
    // Unified 2026-12-31: NULL start = already started, NULL end =
    // open-ended — IDENTICAL to src/lib/deals/status.ts inForce and
    // src/lib/pricing.ts cachedSaleInForce so every surface (listing,
    // PDP, cart, checkout, /sale page) shows the same price.
    const now = Date.now()
    const inForce = (s: any): boolean => {
      if (s.status !== 'LIVE' && s.status !== 'SCHEDULED') return false
      if (s.endedAt && new Date(s.endedAt).getTime() <= now) return false
      if (s.startsAt && new Date(s.startsAt).getTime() > now) return false
      if (s.endsAt && new Date(s.endsAt).getTime() <= now) return false
      return true
    }
    // Timed sales ending soonest first, then clearance — the customer sees
    // the most urgent discount when two sales overlap the clock (rare:
    // conflicts are blocked at publish, but keep a deterministic order).
    const orderedSales = salesRows
      .filter(inForce)
      .sort((a, b) => {
        const aTimed = a.kind === 'CAMPAIGN' ? 0 : 1
        const bTimed = b.kind === 'CAMPAIGN' ? 0 : 1
        if (aTimed !== bTimed) return aTimed - bTimed
        const aE = a.endsAt ? new Date(a.endsAt).getTime() : Number.MAX_SAFE_INTEGER
        const bE = b.endsAt ? new Date(b.endsAt).getTime() : Number.MAX_SAFE_INTEGER
        return aE - bE
      })

    const productIdToPct = new Map<string, { pct: number; saleName: string; reason: string | null }>()
    for (const s of orderedSales) {
      for (const it of (s.items || [])) {
        if (!productIdToPct.has(it.productId)) {
          productIdToPct.set(it.productId, {
            pct: Number(it.pct) || Number(s.defaultPct) || 0,
            saleName: s.saleName,
            reason: it.reason ?? null,
          })
        }
      }
    }

    for (const p of products) {
      const match = productIdToPct.get(p.id)
      if (!match || match.pct <= 0) continue
      const original = Number(p.price) || 0
      if (original <= 0) continue
      const salePrice = Math.round((original * (1 - match.pct / 100)) / 50) * 50
      // Only override if the campaign price is better than the manual salePrice
      if (p.salePrice && Number(p.salePrice) > 0 && Number(p.salePrice) <= salePrice) {
        // Manual salePrice is already lower — keep it
        continue
      }
      p.salePrice = salePrice
      p.campaignPct = match.pct
      p.campaignSaleName = match.saleName
      // Deal reason (e.g. "Final Clearance") — the client wants it stated
      // ON the product, not just on the sale page header.
      p.campaignReason = match.reason || undefined
    }
  } catch (e: any) {
    // Non-fatal: if the sales query fails, products fall back to manual salePrice
    console.warn('[queries] attachCampaignPrices failed:', e?.message?.slice(0, 100))
  }
}

export async function getProductBySlug(slug: string) {
  const row = await queryOne(`SELECT ${PRODUCT_COLUMNS} FROM "Product" WHERE slug = $1`, [slug])
  if (!row) return null
  const products = await attachProductRelations([mapProductRow(row)])
  const product = products[0] || null
  if (product) await attachCampaignPrices([product])
  return product
}

export async function getFeaturedProducts(limit = 8) {
  return cached(`catalogue:featured:${limit}`, 60_000, async () => {
    const rows = await query(
      `SELECT ${PRODUCT_COLUMNS} FROM "Product" p
       WHERE p.featured = true AND p.published = true
         AND p."categoryId" NOT IN (SELECT id FROM "Category" WHERE slug IN ('innerwear', 'pyjamas'))
         AND p.name NOT ILIKE '%underwear%' AND p.name NOT ILIKE '%boxer%'
       ORDER BY p."createdAt" DESC LIMIT $1`,
      [limit],
    )
    const products = rows.map(mapProductRow)
    await attachProductRelations(products)
    await attachCampaignPrices(products)
    return products
  })
}

export async function getNewArrivals(limit = 12) {
  return cached(`catalogue:new-arrivals:${limit}`, 60_000, async () => {
    const rows = await query(
      `SELECT ${PRODUCT_COLUMNS} FROM "Product" p
       WHERE p.published = true
         AND p."categoryId" NOT IN (SELECT id FROM "Category" WHERE slug IN ('innerwear', 'pyjamas'))
         AND p.name NOT ILIKE '%underwear%' AND p.name NOT ILIKE '%boxer%'
       ORDER BY p."createdAt" DESC LIMIT $1`,
      [limit],
    )
    const products = rows.map(mapProductRow)
    await attachProductRelations(products)
    await attachCampaignPrices(products)
    return products
  })
}

export async function getRelatedProducts(productId: string, categoryId: string, limit = 4) {
  const rows = await query(
    `SELECT ${PRODUCT_COLUMNS} FROM "Product" p
     WHERE p."categoryId" = $1 AND p.published = true AND p.status = 'ACTIVE' AND p.id != $2
     ORDER BY p."createdAt" DESC LIMIT $3`,
    [categoryId, productId, limit],
  )
  const products = rows.map(mapProductRow)
  await attachProductRelations(products)
  await attachCampaignPrices(products)
  return products
}

// ============================================================
// HOMEPAGE / CMS CONTENT
// ============================================================

export async function getHomepageContent() {
  return queryOne(`SELECT * FROM "HomepageContent" WHERE id = 'singleton'`)
}

export async function getAdminSettings() {
  return queryOne(`SELECT * FROM "AdminSettings" WHERE id = 'singleton'`)
}

export async function getActiveBanners() {
  return cached('catalogue:active-banners', 60_000, () =>
    query(
      `SELECT * FROM "PromotionalBanner" WHERE active = true\n     AND ("startsAt" IS NULL OR "startsAt" <= NOW())\n     AND ("endsAt" IS NULL OR "endsAt" >= NOW())\n     ORDER BY "order" ASC`,
    ),
  )
}

export async function getFAQs(category?: string) {
  if (category) {
    return cached(`catalogue:faqs:${category}`, 60_000, () =>
      query(
        `SELECT * FROM "FAQ" WHERE published = true AND category = $1 ORDER BY "order" ASC, "createdAt" ASC`,
        [category],
      ),
    )
  }
  return cached('catalogue:faqs:all', 60_000, () =>
    query(`SELECT * FROM "FAQ" WHERE published = true ORDER BY "order" ASC, "createdAt" ASC`),
  )
}

// ============================================================
// CART / WISHLIST (server-side snapshot for hydration)
// ============================================================

export async function getCartWithProducts(lines: { productId: string; variantId?: string | null; size?: string | null; quantity: number }[]) {
  if (!lines.length) return []
  const productIds = lines.map((l) => l.productId)
  const prodRows = await query(`SELECT ${PRODUCT_COLUMNS} FROM "Product" WHERE id = ANY($1::text[])`, [productIds])
  const products = prodRows.map(mapProductRow)
  await attachProductRelations(products)
  return lines.map((line) => {
    const p: any = products.find((p: any) => p.id === line.productId)
    if (!p) return null
    const variant = line.variantId
      ? p.variants?.find((v: any) => v.id === line.variantId)
      : undefined
    return {
      ...line,
      name: p.name,
      slug: p.slug,
      price: variant?.price ?? p.salePrice ?? p.price,
      originalPrice: p.salePrice ? p.price : undefined,
      image: p.images?.[0]?.url,
      sku: variant?.sku ?? p.sku,
      inStock: variant ? variant.stock > 0 : (p.variants?.some((v: any) => v.stock > 0) ?? false),
      maxQuantity: variant?.stock ?? Math.max(...(p.variants?.map((v: any) => v.stock) ?? [0]), 0),
    }
  }).filter(Boolean)
}

// ============================================================
// ANALYTICS (admin)
// ============================================================

export async function getAdminStats(daysBack: number = 30) {
  const since = new Date()
  since.setDate(since.getDate() - daysBack)

  const [
    totalOrdersR, pendingOrdersR, completedOrdersR, totalProductsR,
    lowStockR, outOfStockR, customersR, newCustomersR, recentOrdersR,
    revenueR, refundsR, avgOrderR, cancelledR, returningR,
  ] = await Promise.all([
    queryOne(`SELECT COUNT(*) as c FROM "Order" WHERE "createdAt" >= $1`, [since]),
    queryOne(`SELECT COUNT(*) as c FROM "Order" WHERE "createdAt" >= $1 AND status IN ('PENDING','PAID','PROCESSING','READY_FOR_DISPATCH')`, [since]),
    queryOne(`SELECT COUNT(*) as c FROM "Order" WHERE "createdAt" >= $1 AND status = 'DELIVERED'`, [since]),
    queryOne(`SELECT COUNT(*) as c FROM "Product" WHERE published = true`),
    queryOne(`SELECT COUNT(*) as c FROM "ProductVariant" WHERE stock <= 5 AND stock > 0`),
    queryOne(`SELECT COUNT(*) as c FROM "ProductVariant" WHERE stock <= 0`),
    queryOne(`SELECT COUNT(*) as c FROM "User" WHERE role = 'CUSTOMER'`),
    queryOne(`SELECT COUNT(*) as c FROM "User" WHERE role = 'CUSTOMER' AND "createdAt" >= $1`, [since]),
    query(`SELECT o.id, o."orderNumber", o.status, o.total, o."createdAt", o."userId",
            u.name as "userName", u.email as "userEmail"
           FROM "Order" o LEFT JOIN "User" u ON o."userId" = u.id
           WHERE o."createdAt" >= $1 ORDER BY o."createdAt" DESC LIMIT 8`, [since]),
    queryOne(`SELECT COALESCE(SUM(total), 0) as s FROM "Order" WHERE "createdAt" >= $1 AND status IN ('DELIVERED','SHIPPED','READY_FOR_DISPATCH')`, [since]),
    queryOne(`SELECT COALESCE(SUM(amount), 0) as s FROM "Refund" WHERE "createdAt" >= $1 AND status IN ('SUCCESS','PARTIAL')`, [since]),
    queryOne(`SELECT AVG(total) as a, COUNT(*) as c FROM "Order" WHERE "createdAt" >= $1 AND status != 'CANCELLED'`, [since]),
    queryOne(`SELECT COUNT(*) as c FROM "Order" WHERE "createdAt" >= $1 AND status = 'CANCELLED'`, [since]),
    queryOne(`SELECT COUNT(*) as c FROM (SELECT "userId" FROM "Order" WHERE "userId" IS NOT NULL AND "createdAt" >= $1 AND status != 'CANCELLED' GROUP BY "userId" HAVING COUNT(*) > 1) as sub`, [since]),
  ])

  return {
    totalOrders: Number(totalOrdersR?.c ?? 0),
    pendingOrders: Number(pendingOrdersR?.c ?? 0),
    completedOrders: Number(completedOrdersR?.c ?? 0),
    cancelledOrders: Number(cancelledR?.c ?? 0),
    totalProducts: Number(totalProductsR?.c ?? 0),
    lowStockProducts: Number(lowStockR?.c ?? 0),
    outOfStockProducts: Number(outOfStockR?.c ?? 0),
    customers: Number(customersR?.c ?? 0),
    newCustomers: Number(newCustomersR?.c ?? 0),
    returningCustomers: Number(returningR?.c ?? 0),
    recentOrders: recentOrdersR.map((o: any) => ({
      id: o.id, orderNumber: o.orderNumber, status: o.status,
      total: num(o.total), createdAt: o.createdAt,
      user: o.userId ? { name: o.userName, email: o.userEmail } : null,
      items: [],
    })),
    revenue: num(revenueR?.s),
    refunds: num(refundsR?.s),
    netRevenue: num(revenueR?.s) - num(refundsR?.s),
    avgOrderValue: num(avgOrderR?.a),
    ordersForAov: Number(avgOrderR?.c ?? 0),
  }
}

export async function getTopProducts(limit = 5, sinceDays: number | null = null) {
  let whereClause = ''
  const params: any[] = []
  if (sinceDays) {
    const since = new Date(Date.now() - sinceDays * 24 * 60 * 60 * 1000)
    whereClause = `WHERE o."createdAt" >= $1 AND o.status != 'CANCELLED'`
    params.push(since)
  }
  const paramIdx = params.length + 1
  const rows = await query(
    `SELECT "productId", "productName", "productSlug", "productImage",
            SUM(quantity) as "totalQuantity", SUM("totalPrice") as "totalRevenue",
            COUNT(*) as "orderCount"
     FROM "OrderItem" oi
     ${whereClause ? `JOIN "Order" o ON oi."orderId" = o.id ${whereClause}` : ''}
     GROUP BY "productId", "productName", "productSlug", "productImage"
     ORDER BY "totalQuantity" DESC LIMIT $${paramIdx}`,
    [...params, limit],
  )
  // Normalize to the shape the dashboard / analytics / TopProductsBarChart
  // render: they read Prisma-style `_sum` and `_count` fields. Raw pg rows
  // never have those — reading p._sum.quantity off them was the 500 that
  // killed /admin and /admin/analytics the moment one order existed.
  return rows.map((r: any) => ({
    productId: r.productId,
    productName: r.productName,
    productSlug: r.productSlug,
    productImage: r.productImage,
    totalQuantity: Number(r.totalQuantity) || 0,
    totalRevenue: num(r.totalRevenue),
    orderCount: Number(r.orderCount) || 0,
    _sum: {
      quantity: Number(r.totalQuantity) || 0,
      totalPrice: num(r.totalRevenue),
    },
    _count: Number(r.orderCount) || 0,
  }))
}

export async function getSalesByCategory() {
  const items = await query(
    `SELECT oi.quantity, oi."totalPrice", c.name as "catName", pc.name as "parentName"
     FROM "OrderItem" oi
     JOIN "Product" p ON oi."productId" = p.id
     JOIN "Category" c ON p."categoryId" = c.id
     LEFT JOIN "Category" pc ON c."parentId" = pc.id`,
  )
  const byCat = new Map<string, { revenue: number; quantity: number }>()
  for (const it of items) {
    const catName = it.parentName ?? it.catName
    const existing = byCat.get(catName) ?? { revenue: 0, quantity: 0 }
    existing.revenue += num(it.totalPrice)
    existing.quantity += it.quantity
    byCat.set(catName, existing)
  }
  return Array.from(byCat.entries()).map(([name, v]) => ({ name, ...v }))
}

export async function getRevenueTrend(days = 30) {
  const since = new Date()
  since.setDate(since.getDate() - days)
  const orders = await query(
    `SELECT "createdAt", total FROM "Order" WHERE "createdAt" >= $1 AND status != 'CANCELLED' ORDER BY "createdAt" ASC`,
    [since],
  )
  const byDay = new Map<string, number>()
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date()
    d.setDate(d.getDate() - i)
    const key = d.toISOString().slice(0, 10)
    byDay.set(key, 0)
  }
  for (const o of orders) {
    const key = new Date(o.createdAt).toISOString().slice(0, 10)
    byDay.set(key, (byDay.get(key) ?? 0) + num(o.total))
  }
  return Array.from(byDay.entries()).map(([date, revenue]) => ({ date, revenue }))
}

export async function getMyNotifications(userId: string) {
  return query(
    'SELECT id, type, title, body, link, read, "createdAt" FROM "Notification" WHERE "recipientId" = $1 ORDER BY "createdAt" DESC LIMIT 20',
    [userId],
  )
}
