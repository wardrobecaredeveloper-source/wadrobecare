import { notFound } from 'next/navigation'
import { requireAdmin } from '@/lib/session'
import { getMyPermissionCodes } from '@/lib/permissions'
import { query, queryOne } from '@/lib/db-pg'
import { AdminLayout } from '@/components/admin/admin-layout'
import { CampaignForm } from '@/components/admin/forms/campaign-form'

export const dynamic = 'force-dynamic'

export const metadata = {
  title: 'Edit Campaign',
  robots: { index: false, follow: false },
}

export default async function EditCampaignPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  await requireAdmin()
  const perms = await getMyPermissionCodes()
  const { id } = await params

  const [campaign, products] = await Promise.all([
    queryOne<any>(
      `
      SELECT
        c.*,
        COALESCE((
          SELECT json_agg(json_build_object('productId', cp."productId", 'displayOrder', cp."displayOrder", 'featured', cp.featured))
          FROM "CampaignProduct" cp
          WHERE cp."campaignId" = c.id
        ), '[]') AS products
      FROM "Campaign" c
      WHERE c.id = $1
      `,
      [id],
    ),
    query<any>(`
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
    `),
  ])
  if (!campaign) notFound()

  return (
    <AdminLayout
      title={`Edit · ${campaign.name}`}
      description="Modify campaign details."
      permissions={perms}
    >
      <CampaignForm
        campaign={{
          ...campaign,
          productIds: (campaign.products || []).map((p: any) => p.productId),
        }}
        products={products}
      />
    </AdminLayout>
  )
}
