import Link from 'next/link'
import { Plus, Star } from 'lucide-react'
import { requireAdmin } from '@/lib/session'
import { getMyPermissionCodes } from '@/lib/permissions'
import { query, num } from '@/lib/db-pg'
import { AdminLayout } from '@/components/admin/admin-layout'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { CategoryActions } from '@/components/admin/category-actions'

export const dynamic = 'force-dynamic'

export const metadata = {
  title: 'Categories',
  robots: { index: false, follow: false },
}

export default async function AdminCategoriesPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string }>
}) {
  await requireAdmin()
  const perms = await getMyPermissionCodes()
  const { q } = await searchParams

  // Fetch every category, plus parent name, product count, child count
  const categories = await query<any>(`
    SELECT
      c.*,
      p.name AS "parentName",
      (SELECT COUNT(*)::int FROM "Product" pr WHERE pr."categoryId" = c.id) AS "productCount",
      (SELECT COUNT(*)::int FROM "Category" ch WHERE ch."parentId" = c.id) AS "childCount"
    FROM "Category" c
    LEFT JOIN "Category" p ON c."parentId" = p.id
    ORDER BY c."order" ASC, c.name ASC
  `)

  // Apply search filter in memory so we can still display the full hierarchy
  const visible = categories.filter((c) => {
    if (!q) return true
    const needle = q.toLowerCase()
    return (
      (c.name ?? '').toLowerCase().includes(needle) ||
      (c.slug ?? '').toLowerCase().includes(needle) ||
      (c.description ?? '').toLowerCase().includes(needle)
    )
  })

  const topLevelCount = visible.filter((c) => !c.parentId).length
  const featuredCount = visible.filter((c) => c.featured).length

  return (
    <AdminLayout
      title="Categories"
      description={`${visible.length} categor${visible.length === 1 ? 'y' : 'ies'} · ${topLevelCount} top-level · ${featuredCount} featured`}
      permissions={perms}
      actions={
        <Button asChild size="sm">
          <Link href="/admin/categories/new">
            <Plus className="size-4" />
            New Category
          </Link>
        </Button>
      }
    >
      <div className="flex flex-col gap-6">
        <form className="flex gap-2" role="search">
          <div className="relative flex-1 max-w-md">
            <Input
              type="search"
              name="q"
              defaultValue={q ?? ''}
              placeholder="Search by name, slug, description…"
              className="pl-3"
            />
          </div>
          <Button type="submit" variant="outline" size="default">Search</Button>
          {q && (
            <Button asChild variant="ghost" size="default">
              <Link href="/admin/categories">Clear</Link>
            </Button>
          )}
        </form>

        <Card>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-6 w-[60px]">Order</TableHead>
                  <TableHead>Name</TableHead>
                  <TableHead>Slug</TableHead>
                  <TableHead>Parent</TableHead>
                  <TableHead className="text-right">Products</TableHead>
                  <TableHead className="text-right">Children</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="pr-6 text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visible.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={8} className="py-16 text-center">
                      <p className="text-sm text-muted-foreground mb-4">
                        {q ? `No categories match "${q}".` : 'No categories yet.'}
                      </p>
                      <Button asChild size="sm">
                        <Link href="/admin/categories/new">
                          <Plus className="size-4" />
                          New Category
                        </Link>
                      </Button>
                    </TableCell>
                  </TableRow>
                ) : (
                  visible.map((c) => (
                    <TableRow key={c.id}>
                      <TableCell className="pl-6 tabular-nums text-muted-foreground">
                        {c.order ?? 0}
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center gap-2">
                          {c.image && (
                            <div className="size-8 shrink-0 rounded bg-secondary overflow-hidden" />
                          )}
                          <div className="flex flex-col">
                            <span className="font-medium">{c.name}</span>
                            {c.description && (
                              <span className="text-xs text-muted-foreground truncate max-w-[280px]">
                                {c.description.slice(0, 80)}
                              </span>
                            )}
                          </div>
                          {c.featured && (
                            <Badge variant="secondary" className="ml-1 text-[10px]">
                              <Star className="size-3 mr-1" /> Featured
                            </Badge>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="font-mono text-xs text-muted-foreground">
                        {c.slug}
                      </TableCell>
                      <TableCell className="text-sm">
                        {c.parentName ? (
                          c.parentName
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {num(c.productCount)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {num(c.childCount)}
                      </TableCell>
                      <TableCell>
                        {c.active ? (
                          <Badge variant="outline" className="bg-emerald-50 text-emerald-900 border-emerald-200">
                            Active
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="bg-secondary text-muted-foreground">
                            Inactive
                          </Badge>
                        )}
                      </TableCell>
                      <TableCell className="pr-6 text-right">
                        <CategoryActions
                          category={{
                            id: c.id,
                            name: c.name,
                            slug: c.slug,
                            parentId: c.parentId ?? null,
                          }}
                        />
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </div>
    </AdminLayout>
  )
}
