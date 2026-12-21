import { requireStaffWithPermission } from '@/lib/permissions'
import { getMyPermissionCodes } from '@/lib/permissions'
import { query, queryOne } from '@/lib/db-pg'
import { AdminLayout } from '@/components/admin/admin-layout'
import { ConsultationTabNav, weekChips, SLOT_TIMES, fmtDateShort } from '../_shared'
import { CalendarClient } from './calendar-client'

export const dynamic = 'force-dynamic'

export const metadata = {
  title: 'Calendar & Availability',
  robots: { index: false, follow: false },
}

type SearchParams = Promise<{ weekOffset?: string; stylist?: string }>

export default async function AdminConsultationCalendarPage({
  searchParams,
}: {
  searchParams: SearchParams
}) {
  await requireStaffWithPermission('service.enquiry.view')
  const perms = await getMyPermissionCodes()
  const sp = await searchParams
  const weekOffset = parseInt(sp.weekOffset ?? '0', 10) || 0
  const stylistFilter = typeof sp.stylist === 'string' ? sp.stylist : 'all'

  // Compute the Monday of the current week (with optional offset)
  const monday = new Date()
  monday.setHours(0, 0, 0, 0)
  while (monday.getDay() !== 1) monday.setDate(monday.getDate() - 1)
  monday.setDate(monday.getDate() + weekOffset * 7)

  const days = weekChips(monday)

  // Stylists (staff users, excluding customer) — slim columns; the old
  // SELECT * pulled every user row including customers.
  const stylists = await query<any>(
    `SELECT id, name, email, role FROM "User" WHERE role <> 'CUSTOMER' ORDER BY name ASC`,
  )

  // Load all bookings for this week (Mon–Sat, all times)
  const startDate = new Date(days[0].key + 'T00:00:00Z')
  const endDate = new Date(days[5].key + 'T23:59:59Z')
  // Bookings for the week grid — newest slot dates first, capped at 500 as
  // an egress guardrail (a consultation business won't outgrow that soon).
  const bookings = await query<any>(
    'SELECT * FROM "ConsultationBooking" ORDER BY "slotDate" DESC LIMIT 500',
  )

  // Blocked slots for this week
  const blocked = await query('SELECT * FROM "ConsultationBlockedSlot"')

  // Availability rules (singleton)
  const availability = await queryOne(`SELECT * FROM "ConsultationAvailability" WHERE id = 'singleton'`)

  return (
    <AdminLayout
      title="Calendar & Availability"
      description="Week grid of consultation bookings. Block slots, manage availability rules."
      permissions={perms}
    >
      <ConsultationTabNav active="calendar" />

      <div className="p-6">
        <CalendarClient
          canManage={perms.includes('service.enquiry.manage')}
          days={days}
          weekOffset={weekOffset}
          stylistFilter={stylistFilter}
          stylists={stylists.map((s) => ({ id: s.id, name: s.name || s.email, role: s.role }))}
          bookings={bookings.map((b) => ({
            ...b,
            slotDate: b.slotDate.toISOString().slice(0, 10),
          }))}
          blocked={blocked.map((b) => ({
            ...b,
            slotDate: b.slotDate.toISOString().slice(0, 10),
          }))}
          availability={
            availability
              ? {
                  workingDays: availability.workingDays.split(','),
                  travelBufferMinutes: availability.travelBufferMinutes,
                  minNoticeHours: availability.minNoticeHours,
                  allowVideo: availability.allowVideo,
                  allowInPerson: availability.allowInPerson,
                }
              : {
                  workingDays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
                  travelBufferMinutes: 60,
                  minNoticeHours: 24,
                  allowVideo: true,
                  allowInPerson: true,
                }
          }
        />
      </div>
    </AdminLayout>
  )
}
