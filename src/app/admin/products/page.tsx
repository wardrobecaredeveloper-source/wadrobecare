type ProductStatus = string
import Link from 'next/link'
import { Plus, Search } from 'lucide-react'
import { requireAdmin } from '@/lib/session'
import { getMyPermissionCodes } from '@/lib/permissions'
import { query, queryOne, num } from '@/lib/db-pg'
import { AdminLayout } from '@/components/admin/admin-layout'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ProductsTable } from '@/components/admin/products-table'
import { AdminHeaderToolbar } from '@/components/admin/admin-header-toolbar'
import { AdminSearchTrigger } from '@/components/admin/admin-search-trigger'

export const dynamic = 'force-dynamic'

export const metadata = {
  title: 'Products',
  robots: { index: false, follow: false },
}

const PAGE_SIZE = 25

export default async function AdminProductsPage({
  searchParams,
}: {
  searchParams: Promise<{
    q?: string
    page?: string
    status?: string
    stock?: string
    category?: string
  }>
}) {
  const admin = await requireAdmin()
  const perms = await getMyPermissionCodes()
  const { q, page, status, category } = await searchParams
  const pageNum = Math.max(1, parseInt(page ?? '1') || 1)
  const offset = (pageNum - 1) * PAGE_SIZE

  // Build WHERE clause — mirror the original Prisma filter
  const conditions: string[] = []
  const params: any[] = []
  let paramIdx = 1

  if (q) {
    conditions.push(
      `(p.name ILIKE $${paramIdx} OR p.sku ILIKE $${paramIdx} OR p.slug ILIKE $${paramIdx} OR p.tags ILIKE $${paramIdx})`,
    )
    params.push(`%${q}%`)
    paramIdx++
  }
  if (status === 'published') {
    conditions.push(`p.published = true`)
    conditions.push(`p.status <> 'ARCHIVED'`)
  } else if (status === 'draft') {
    conditions.push(`p.published = false`)
    conditions.push(`p.status <> 'ARCHIVED'`)
  } else if (status === 'featured') {
    conditions.push(`p.featured = true`)
    conditions.push(`p.status <> 'ARCHIVED'`)
  } else if (status === 'active') {
    conditions.push(`p.status = 'ACTIVE'`)
  } else if (status === 'archived') {
    conditions.push(`p.status = 'ARCHIVED'`)
  } else {
    // Default view: hide ARCHIVED products so they only show in Trash
    conditions.push(`p.status <> 'ARCHIVED'`)
  }
  if (category) {
    conditions.push(`p."categoryId" = $${paramIdx}`)
    params.push(category)
    paramIdx++
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''

  // Fetch products with first image, all variants, and category (with parent)
  const productsQuery = `
    SELECT
      p.*,
      c.name AS "categoryName",
      c.slug AS "categorySlug",
      cp.name AS "categoryParentName",
      (
        SELECT json_agg(json_build_object('url', pi.url, 'altText', pi."altText", 'position', pi.position, 'id', pi.id))
        FROM "ProductImage" pi
        WHERE pi."productId" = p.id
        ORDER BY pi.position ASC
        LIMIT 1
      ) AS "firstImage",
      (
        SELECT json_agg(json_build_object('stock', pv.stock, 'lowStockThreshold', pv."lowStockThreshold"))
        FROM "ProductVariant" pv
        WHERE pv."productId" = p.id
      ) AS "variants"
    FROM "Product" p
    LEFT JOIN "Category" c ON p."categoryId" = c.id
    LEFT JOIN "Category" cp ON c."parentId" = cp.id
    ${whereSql}
    ORDER BY p."createdAt" DESC
    LIMIT $${paramIdx} OFFSET $${paramIdx + 1}
  `
  params.push(PAGE_SIZE)
  params.push(offset)

  // Count query (without LIMIT/OFFSET)
  const countParams = params.slice(0, paramIdx - 1)
  const countQuery = `SELECT COUNT(*)::int as c FROM "Product" p ${whereSql}`

  const [products, countRow] = await Promise.all([
    query<any>(productsQuery, params),
    queryOne<any>(countQuery, countParams),
  ])

  const totalCount = num(countRow?.c)
  const totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE))

  // Categories with their children — for the filter dropdown
  const allCategories = await query<any>(`
    SELECT c.id, c.name, c."parentId",
      COALESCE(
        json_agg(json_build_object('id', ch.id, 'name', ch.name)) FILTER (WHERE ch.id IS NOT NULL),
        '[]'
      ) AS children
    FROM "Category" c
    LEFT JOIN "Category" ch ON ch."parentId" = c.id
    WHERE c."parentId" IS NULL
    GROUP BY c.id, c.name, c."parentId"
    ORDER BY c.name ASC
  `)
  const categoryOptions: { id: string; name: string }[] = allCategories.flatMap((c) => [
    { id: c.id, name: c.name },
    ...(c.children || []).map((ch: any) => ({ id: ch.id, name: `${c.name} → ${ch.name}` })),
  ])

  const myNotifications = await query<any>(
    'SELECT id, type, title, body, link, read, "createdAt" FROM "Notification" WHERE "recipientId" = $1 ORDER BY "createdAt" DESC LIMIT 20',
    [admin],
  )
  const notifs = myNotifications.map((n) => ({
    ...n,
    createdAt: n.createdAt instanceof Date ? n.createdAt.toISOString() : n.createdAt,
  }))

  // Serialize for the ProductsTable component
  // ProductsTable expects:
  //   images: { url: string }[]
  //   variants: { stock: number; lowStockThreshold: number }[]
  //   category: { name: string; parent: { name: string } | null }
  const serialized = products.map((p) => {
    const firstImg = p.firstImage
    return {
      ...p,
      createdAt: p.createdAt instanceof Date ? p.createdAt.toISOString() : p.createdAt,
      categoryName: p.categoryName || 'Uncategorized',
      category: {
        name: p.categoryName || 'Uncategorized',
        parent: p.categoryParentName ? { name: p.categoryParentName } : null,
      },
      images: firstImg ? [{ url: firstImg.url }] : [],
      variants: Array.isArray(p.variants) ? p.variants : [],
    }
  })

  const emptyMsg = q
    ? `No products match "${q}".`
    : status === 'archived'
      ? 'Trash is empty. Archived products will appear here and can be restored.'
      : 'No products yet. Create your first product.'

  return (
    <AdminLayout
      title="Products"
      description={`${totalCount} product${totalCount === 1 ? '' : 's'}${status === 'archived' ? ' in trash' : ' in catalogue'} · page ${pageNum} of ${totalPages}`}
      permissions={perms}
      headerExtras={
        <div className="flex items-center gap-1">
          <AdminSearchTrigger />
          <AdminHeaderToolbar notifications={notifs} />
        </div>
      }
      actions={
        <Button asChild size="sm">
          <Link href="/admin/products/new">
            <Plus className="size-4" />
            Create Product
          </Link>
        </Button>
      }
    >
      <div className="flex flex-col gap-6">
        {/* Search + filters */}
        <form className="flex flex-wrap gap-2" role="search">
          <div className="relative flex-1 min-w-[200px] max-w-md">
            <Search className="size-4 absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none" />
            <Input
              type="search"
              name="q"
              defaultValue={q ?? ''}
              placeholder="Search by name, SKU, tag…"
              className="pl-9"
            />
          </div>
          <select
            name="status"
            defaultValue={status ?? ''}
            className="border border-border rounded-md px-3 py-2 text-sm bg-background"
          >
            <option value="">All status</option>
            <option value="published">Published</option>
            <option value="draft">Draft</option>
            <option value="featured">Featured</option>
            <option value="active">Active</option>
            <option value="archived">🗑️ Trash</option>
          </select>
          <select
            name="category"
            defaultValue={category ?? ''}
            className="border border-border rounded-md px-3 py-2 text-sm bg-background max-w-[200px]"
          >
            <option value="">All categories</option>
            {categoryOptions.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          <Button type="submit" variant="outline" size="default">
            Filter
          </Button>
          {(q || status || category) && (
            <Button asChild variant="ghost" size="default">
              <Link href="/admin/products">Clear</Link>
            </Button>
          )}
        </form>

        {/* Bulk-selectable products table */}
        <ProductsTable products={serialized} emptyMessage={emptyMsg} />

        {/* Pagination */}
        {totalPages > 1 && (
          <div className="flex items-center justify-between">
            <p className="text-sm text-muted-foreground">
              Page {pageNum} of {totalPages} · {totalCount} total
            </p>
            <div className="flex gap-2">
              {pageNum > 1 && (
                <Button asChild variant="outline" size="sm">
                  <Link
                    href={`/admin/products?${new URLSearchParams({
                      ...(q ? { q } : {}),
                      ...(status ? { status } : {}),
                      ...(category ? { category } : {}),
                      page: String(pageNum - 1),
                    }).toString()}`}
                  >
                    ← Prev
                  </Link>
                </Button>
              )}
              {pageNum < totalPages && (
                <Button asChild variant="outline" size="sm">
                  <Link
                    href={`/admin/products?${new URLSearchParams({
                      ...(q ? { q } : {}),
                      ...(status ? { status } : {}),
                      ...(category ? { category } : {}),
                      page: String(pageNum + 1),
                    }).toString()}`}
                  >
                    Next →
                  </Link>
                </Button>
              )}
            </div>
          </div>
        )}
      </div>
    </AdminLayout>
  )
}
