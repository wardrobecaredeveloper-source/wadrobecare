/**
 * Add the emailVerified column to the User table on the live Neon DB.
 *
 * This is a one-time migration. Safe to re-run (uses IF NOT EXISTS).
 *
 * Usage:
 *   DATABASE_URL="postgresql://..." node scripts/add-email-verified.mjs
 */
import { Pool } from 'pg'

const DATABASE_URL = process.env.DATABASE_URL
if (!DATABASE_URL) {
  console.error('Error: DATABASE_URL is not set.')
  process.exit(1)
}

const pool = new Pool({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false } })

async function main() {
  console.log('Adding emailVerified column to "User" table...')
  await pool.query(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "emailVerified" TIMESTAMP`)
  console.log('Backfilling existing users with emailVerified = NOW() so they can log in immediately...')
  await pool.query(`UPDATE "User" SET "emailVerified" = NOW() WHERE "emailVerified" IS NULL`)
  console.log('Done.')
  // Also verify the VerificationToken table exists (Prisma migration should have made it)
  const { rows } = await pool.query(`
    SELECT column_name FROM information_schema.columns
    WHERE table_name = 'VerificationToken' ORDER BY ordinal_position
  `)
  console.log('VerificationToken columns:', rows.map((r) => r.column_name))
  await pool.end()
}
main().catch((e) => { console.error(e); process.exit(1) })
