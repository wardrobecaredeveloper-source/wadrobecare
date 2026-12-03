import { requireAdmin } from '@/lib/session'
import { getMyPermissionCodes } from '@/lib/permissions'
import { getHomepageContent } from '@/lib/queries'
import { AdminLayout } from '@/components/admin/admin-layout'
import { CmsForm } from '@/components/admin/cms-form'
import { AdminHeaderToolbar } from '@/components/admin/admin-header-toolbar'
import { AdminSearchTrigger } from '@/components/admin/admin-search-trigger'
import { query, queryOne } from '@/lib/db-pg'

export const dynamic = 'force-dynamic'

export const metadata = {
  title: 'CMS',
  robots: { index: false, follow: false },
}

export default async function AdminCmsPage() {
  const admin = await requireAdmin()
  const perms = await getMyPermissionCodes()
  const content = await getHomepageContent()

  const myNotifications = await query('SELECT id, type, title, body, link, read, "createdAt" FROM "Notification" WHERE "recipientId" = $1 ORDER BY "createdAt" DESC LIMIT 20', [admin]);
  const notifs = myNotifications.map((n) => ({
    ...n,
    createdAt: (n.createdAt instanceof Date ? n.createdAt.toISOString() : n.createdAt),
  }))

  return (
    <AdminLayout
      title="Content Management"
      description="Edit homepage hero, featured collection, Instagram block"
      permissions={perms}
      headerExtras={
        <div className="flex items-center gap-1">
          <AdminSearchTrigger />
          <AdminHeaderToolbar notifications={notifs} />
        </div>
      }
    >
      <CmsForm initial={content} />
    </AdminLayout>
  )
}
