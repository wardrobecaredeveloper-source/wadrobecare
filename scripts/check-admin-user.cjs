// Check admin user in local SQLite DB
const { PrismaClient } = require('@prisma/client')
const prisma = new PrismaClient({
  datasources: { db: { url: 'file:/home/z/my-project/db/custom.db' } },
})

async function main() {
  const admin = await prisma.user.findMany({
    where: { role: 'ADMIN' },
    select: { id: true, email: true, name: true, role: true, active: true, passwordHash: true, lastLoginAt: true }
  })
  console.log('Admin users in DB:')
  console.log(JSON.stringify(admin, null, 2))
  // Try bcrypt compare
  const bcrypt = require('bcryptjs')
  if (admin.length > 0) {
    const result = bcrypt.compareSync('wardrobecare2026', admin[0].passwordHash)
    console.log(`Password "wardrobecare2026" matches: ${result}`)
  }
}

main().catch(e => console.error(e)).finally(() => prisma.$disconnect())
