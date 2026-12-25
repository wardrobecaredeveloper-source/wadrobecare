import { requireAdmin } from '@/lib/session'
import { getMyPermissionCodes } from '@/lib/permissions'
import { query, queryOne } from '@/lib/db-pg'
import { AdminLayout } from '@/components/admin/admin-layout'
import { CampaignForm } from '@/components/admin/forms/campaign-form'

export const dynamic = 'force-dynamic'

export const metadata = {
  title: 'New Campaign',
  robots: { index: false, follow: false },
}

export default async function NewCampaignPage() {
  await requireAdmin()
  const perms = await getMyPermissionCodes()
  // Enriched picker data — category name + price + published state + first
  // product image (data: URIs rewritten to the lightweight image route) so
  // the form's product picker can group/filter and show identifiable rows.
  const products = await query<any>(`
    SELECT p.id, p.name, p.price, p.published, c.name AS "categoryName", img.url AS image
    FROM "Product" p
    LEFT JOIN "Category" c ON c.id = p."categoryId"
    LEFT JOIN LATERAL (
      SELECT CASE WHEN pi.url LIKE 'data:%' THEN '/api/product-images/' || pi.id ELSE pi.url END AS url
      FROM "ProductImage" pi
      WHERE pi."productId" = p.id
      ORDER BY pi.position ASC
      LIMIT 1
    ) img ON true
    ORDER BY p.name ASC
  `)

  return (
    <AdminLayout
      title="New Campaign"
      description="Create a promotion, flash sale, or featured collection."
      permissions={perms}
    >
      <CampaignForm campaign={null} products={products} />
    </AdminLayout>
  )
}
