import { queryOne } from '@/lib/db-pg'
import type { Metadata } from 'next'
import { Navbar } from '@/components/layout/navbar'
import { Footer } from '@/components/layout/footer'
import { AccountShell } from '@/components/account/account-shell'
import { ProfileForm } from '@/components/account/profile-form'
import { requireUser } from '@/lib/session'

export const dynamic = 'force-dynamic'
export const metadata: Metadata = {
  title: 'My Profile',
  robots: { index: false, follow: false },
}

export default async function ProfilePage() {
  const user = await requireUser()

  // Raw pg: replaces Prisma's
  //   `user.findUnique({ where: { id }, select: { name, email, phone, whatsappNumber } })`.
  const dbUser = await queryOne<{
    name: string | null
    email: string
    phone: string | null
    whatsappNumber: string | null
  }>(
    `SELECT name, email, phone, "whatsappNumber"
       FROM "User"
      WHERE id = $1`,
    [user.id],
  )

  return (
    <>
      <Navbar />
      <AccountShell
        title="Profile"
        description="Update your personal and contact details."
      >
        <ProfileForm
          initialName={dbUser?.name ?? null}
          initialEmail={dbUser?.email ?? user.email}
          initialPhone={dbUser?.phone ?? null}
          initialWhatsapp={dbUser?.whatsappNumber ?? null}
        />
      </AccountShell>
      <Footer />
    </>
  )
}
