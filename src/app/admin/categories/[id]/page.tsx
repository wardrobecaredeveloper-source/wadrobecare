import { notFound } from 'next/navigation'
import { requireAdmin } from '@/lib/session'
import { getMyPermissionCodes } from '@/lib/permissions'
import { query, queryOne } from '@/lib/db-pg'
import { AdminLayout } from '@/components/admin/admin-layout'
import { CategoryForm } from '@/components/admin/forms/category-form'

export const dynamic = 'force-dynamic'

export const metadata = {
  title: 'Edit Category',
  robots: { index: false, follow: false },
}

export default async function EditCategoryPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  await requireAdmin()
  const perms = await getMyPermissionCodes()
  const { id } = await params

  const [category, parents] = await Promise.all([
    queryOne<any>('SELECT * FROM "Category" WHERE id = $1', [id]),
    query<any>('SELECT id, name, "parentId" FROM "Category" WHERE "parentId" IS NULL AND id <> $1 ORDER BY name ASC', [id]),
  ])
  if (!category) notFound()

  return (
    <AdminLayout
      title={`Edit · ${category.name}`}
      description="Modify category details, hierarchy, and SEO."
      permissions={perms}
    >
      <CategoryForm category={category} parents={parents} />
    </AdminLayout>
  )
}
