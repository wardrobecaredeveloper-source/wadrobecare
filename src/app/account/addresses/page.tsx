import { query } from '@/lib/db-pg'
import type { Metadata } from 'next'
import { Navbar } from '@/components/layout/navbar'
import { Footer } from '@/components/layout/footer'
import { AccountShell } from '@/components/account/account-shell'
import { AddressManager } from '@/components/account/address-manager'
import { requireUser } from '@/lib/session'

export const dynamic = 'force-dynamic'
export const metadata: Metadata = {
  title: 'My Addresses',
  robots: { index: false, follow: false },
}

export default async function AddressesPage() {
  const user = await requireUser()

  // Raw pg: replaces Prisma's
  //   `address.findMany({ where: { userId }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }] })`.
  const addresses = await query<any>(
    `SELECT * FROM "Address"
       WHERE "userId" = $1
       ORDER BY "isDefault" DESC, "createdAt" DESC`,
    [user.id],
  )

  // Pass plain serializable objects
  const serializable = addresses.map((a) => ({
    id: a.id,
    fullName: a.fullName,
    phone: a.phone,
    state: a.state,
    city: a.city,
    address: a.address,
    landmark: a.landmark,
    isDefault: a.isDefault,
  }))

  return (
    <>
      <Navbar />
      <AccountShell
        title="Addresses"
        description="Saved delivery details for faster checkout."
      >
        <AddressManager initialAddresses={serializable} />
      </AccountShell>
      <Footer />
    </>
  )
}
