import { requireAdmin } from '@/lib/session'
import { getMyPermissionCodes } from '@/lib/permissions'
import { getAdminSettings } from '@/lib/queries'
import { AdminLayout } from '@/components/admin/admin-layout'
import { SettingsForm } from '@/components/admin/settings-form'
import { AdminHeaderToolbar } from '@/components/admin/admin-header-toolbar'
import { AdminSearchTrigger } from '@/components/admin/admin-search-trigger'
import { query, queryOne } from '@/lib/db-pg'
import { adminEmailDiagnostics } from '@/actions/admin'

export const dynamic = 'force-dynamic'

export const metadata = {
  title: 'Settings',
  robots: { index: false, follow: false },
}

export default async function AdminSettingsPage() {
  const admin = await requireAdmin()
  const perms = await getMyPermissionCodes()
  const settings = await getAdminSettings()

  // Live email/notification config snapshot for the diagnostics card
  const diagResult = await adminEmailDiagnostics().catch(() => null)
  const emailDiag = diagResult?.ok ? (diagResult as any).diagnostics : null

  const myNotifications = await query('SELECT id, type, title, body, link, read, "createdAt" FROM "Notification" WHERE "recipientId" = $1 ORDER BY "createdAt" DESC LIMIT 20', [admin]);
  const notifs = myNotifications.map((n) => ({
    ...n,
    createdAt: (n.createdAt instanceof Date ? n.createdAt.toISOString() : n.createdAt),
  }))

  return (
    <AdminLayout
      title="Settings"
      description="Store-wide configuration: contact, shipping, payments, social"
      permissions={perms}
      headerExtras={
        <div className="flex items-center gap-1">
          <AdminSearchTrigger />
          <AdminHeaderToolbar notifications={notifs} />
        </div>
      }
    >
      <SettingsForm initial={settings} emailDiag={emailDiag} />
    </AdminLayout>
  )
}
