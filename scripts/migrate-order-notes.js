/**
 * Direct additive schema migration via raw SQL — bypasses the slow prisma
 * db push interactive flow. ONLY adds the new OrderNote table + relation
 * columns. Does NOT touch any existing data.
 */
const { Pool } = require('pg')

const DATABASE_URL =
  process.env.DATABASE_URL ||
  'postgresql://postgres.msaqfdjwizvzdjnpzkvg:Onyemanelso@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?pgbouncer=true'

async function main() {
  // Use direct connection (not pgbouncer) for DDL
  const url = DATABASE_URL.replace('?pgbouncer=true', '').replace('&pgbouncer=true', '')
  const pool = new Pool({
    connectionString: url,
    max: 1,
    connectionTimeoutMillis: 30000,
  })

  const statements = [
    // 1. OrderNote table — additive only
    `CREATE TABLE IF NOT EXISTS "OrderNote" (
      "id" TEXT NOT NULL DEFAULT '',
      "orderId" TEXT NOT NULL,
      "authorId" TEXT NOT NULL,
      "body" TEXT NOT NULL,
      "pinned" BOOLEAN NOT NULL DEFAULT false,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "OrderNote_pkey" PRIMARY KEY ("id")
    );`,
    // Prisma uses cuid() defaults generated client-side, so no DB default needed.
    `CREATE INDEX IF NOT EXISTS "OrderNote_orderId_idx" ON "OrderNote"("orderId");`,
    // 2. Foreign keys — additive
    `DO $$ BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'OrderNote_orderId_fkey'
      ) THEN
        ALTER TABLE "OrderNote"
          ADD CONSTRAINT "OrderNote_orderId_fkey"
          FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE;
      END IF;
    END $$;`,
    `DO $$ BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'OrderNote_authorId_fkey'
      ) THEN
        ALTER TABLE "OrderNote"
          ADD CONSTRAINT "OrderNote_authorId_fkey"
          FOREIGN KEY ("authorId") REFERENCES "User"("id") ON DELETE CASCADE;
      END IF;
    END $$;`,
  ]

  for (const sql of statements) {
    try {
      await pool.query(sql)
      console.log('OK:', sql.slice(0, 80).replace(/\s+/g, ' '))
    } catch (e) {
      console.error('FAIL:', e.message, '— SQL:', sql.slice(0, 120).replace(/\s+/g, ' '))
      // continue — idempotent IF NOT EXISTS should make most of these skip
    }
  }

  await pool.end()
  console.log('Done.')
}

main().catch((e) => {
  console.error('Fatal:', e)
  process.exit(1)
})
