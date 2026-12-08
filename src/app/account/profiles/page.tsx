import { queryOne, num } from '@/lib/db-pg'
import type { Metadata } from 'next'
import { Navbar } from '@/components/layout/navbar'
import { Footer } from '@/components/layout/footer'
import { AccountShell } from '@/components/account/account-shell'
import { requireUser } from '@/lib/session'
import { ProfilesClient } from './profiles-client'

export const dynamic = 'force-dynamic'
export const metadata: Metadata = {
  title: 'Account & Managed Profiles',
  robots: { index: false, follow: false },
}

// ─── /account/profiles — Mockup 32 structure 1:1 ─────────────────────────────
// "Shopping-for-someone-else pattern: profile switcher, retrofit checklist."

export default async function ProfilesPage() {
  const user = await requireUser()

  // Raw pg: replaces Prisma's `address.count({ where: { userId } })`.
  // COUNT(*) returns bigint in Postgres, which pg returns as a string —
  // `num()` parses it into a JS number.
  const countRow = await queryOne<{ count: string }>(
    'SELECT COUNT(*) AS count FROM "Address" WHERE "userId" = $1',
    [user.id],
  )
  const addressesCount = num(countRow?.count ?? 0)
  const hasContact = Boolean((user as any).phone || (user as any).whatsappNumber)
  const userName = user.name?.trim() || 'You'

  return (
    <>
      <Navbar />
      <AccountShell
        title="Account & Profiles"
        description="Shop for yourself — or for someone else — with each profile kept in its place."
      >
        <ProfilesClient
          userName={userName}
          addressesCount={addressesCount}
          hasContact={hasContact}
        />
      </AccountShell>
      <Footer />
    </>
  )
}
