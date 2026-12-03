import { notFound } from 'next/navigation'
import { requireAdmin } from '@/lib/session'
import { getMyPermissionCodes } from '@/lib/permissions'
import { query, queryOne } from '@/lib/db-pg'
import { AdminLayout } from '@/components/admin/admin-layout'
import { CouponForm } from '@/components/admin/forms/coupon-form'

export const dynamic = 'force-dynamic'

export const metadata = {
  title: 'Edit Coupon',
  robots: { index: false, follow: false },
}

export default async function EditCouponPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  await requireAdmin()
  const perms = await getMyPermissionCodes()
  const { id } = await params

  const coupon = await queryOne('SELECT * FROM "Coupon" WHERE id = $1', [id])
  if (!coupon) notFound()

  return (
    <AdminLayout
      title={`Edit · ${coupon.code}`}
      description="Modify coupon details."
      permissions={perms}
    >
      <CouponForm coupon={coupon} />
    </AdminLayout>
  )
}
