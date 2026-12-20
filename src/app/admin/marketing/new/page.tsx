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
  const products = await query('SELECT id, name FROM "Product" ORDER BY name ASC')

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
