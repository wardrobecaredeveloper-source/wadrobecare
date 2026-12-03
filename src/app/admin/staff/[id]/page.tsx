import { notFound } from 'next/navigation'
import { requireAdmin } from '@/lib/session'
import { getMyPermissionCodes } from '@/lib/permissions'
import { queryOne } from '@/lib/db-pg'
import { AdminLayout } from '@/components/admin/admin-layout'
import { StaffForm } from '@/components/admin/forms/staff-form'

export const dynamic = 'force-dynamic'

export const metadata = {
  title: 'Edit Staff',
  robots: { index: false, follow: false },
}

export default async function EditStaffPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const admin = await requireAdmin()
  const perms = await getMyPermissionCodes()
  const { id } = await params

  // Filter by id and exclude CUSTOMER role (only staff can be edited here)
  const staff = await queryOne<any>(
    `SELECT * FROM "User" WHERE id = $1 AND role <> 'CUSTOMER'`,
    [id],
  )
  if (!staff) notFound()

  const canAssignAdmin = admin.role === 'ADMIN'

  return (
    <AdminLayout
      title={`Edit · ${staff.name ?? staff.email}`}
      description="Modify staff details."
      permissions={perms}
    >
      <StaffForm staff={staff as any} canAssignAdmin={canAssignAdmin} />
    </AdminLayout>
  )
}
