import { requireStaffWithPermission } from '@/lib/permissions'
import { getMyPermissionCodes } from '@/lib/permissions'
import { query, queryOne } from '@/lib/db-pg'
import { AdminLayout } from '@/components/admin/admin-layout'
import { ConsultationTabNav, statusPill, fmtNGN, fmtDateLabel, SLOT_TIMES } from '../_shared'
import { SessionWorkspaceClient } from './session-client'

export const dynamic = 'force-dynamic'

export const metadata = {
  title: 'Session Workspace',
  robots: { index: false, follow: false },
}

type SearchParams = Promise<{ selected?: string }>

export default async function AdminConsultationSessionPage({
  searchParams,
}: {
  searchParams: SearchParams
}) {
  await requireStaffWithPermission('service.enquiry.view')
  const perms = await getMyPermissionCodes()
  const sp = await searchParams
  const selectedId = typeof sp.selected === 'string' ? sp.selected : null

  // Confirmed or in-session bookings only — filtered in SQL (was fetching
  // every booking row then discarding most of them; fat booking rows are the
  // egress cost here, so filter + cap at the DB).
  const sessions = await query<any>(
    `SELECT * FROM "ConsultationBooking" WHERE status IN ('CONFIRMED', 'IN_SESSION') ORDER BY "createdAt" DESC LIMIT 100`,
  )

  // Fees (for extra-time billing).
  const settings = await queryOne(`SELECT * FROM "ConsultationServiceSetting" WHERE id = 'singleton'`)
  const fees = {
    baseFee: settings?.baseFee ?? 45000,
    extraHourFee: settings?.extraHourFee ?? 10000,
    extraTimeRounding: (settings?.extraTimeRounding ?? 'started') as 'started' | 'full',
  }

  return (
    <AdminLayout
      title="Session Workspace"
      description="Run a confirmed session: client brief, time tracker, audit, outfit photos, gap list, finish."
      permissions={perms}
    >
      <ConsultationTabNav active="session" />

      <div className="p-6">
        <SessionWorkspaceClient
          canManage={perms.includes('service.enquiry.manage')}
          sessions={sessions.map((b) => ({
            ...b,
            slotDate: b.slotDate.toISOString().slice(0, 10),
            sessionStartedAt: b.sessionStartedAt ? b.sessionStartedAt.toISOString() : null,
            auditItems: b.auditItems as any,
            outfitPhotos: b.outfitPhotos as any,
            gapItems: b.gapItems as any,
          }))}
          fees={fees}
          initialSelectedId={selectedId}
        />
      </div>
    </AdminLayout>
  )
}
