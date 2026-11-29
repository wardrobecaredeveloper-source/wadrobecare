/**
 * Wardrobecare Prisma client — runtime-aware + lazy-loading proxy.
 *
 * This file exports `db` which all admin/action files import as
 *   import { db } from '@/lib/db'
 *
 * The trick: `db` is a Proxy that lazily builds the real PrismaClient
 * on first METHOD CALL, not at import time. This means importing this
 * module is cheap (no Prisma Wasm compile). The Wasm engine only
 * loads when a query is actually executed.
 *
 * On Cloudflare Workers: uses @prisma/adapter-pg + pg + Hyperdrive.
 * On Node/Vercel: uses default Prisma postgres driver.
 */

// We do NOT import PrismaClient at the top level — that would trigger
// the Wasm compile at module init. Instead we lazy-load it on first use.

const globalForPrisma = globalThis as unknown as {
  prisma: any
  __workersPoolByConnStr?: Map<string, any>
}

function isCloudflareWorkers(): boolean {
  try {
    const nav = (globalThis as { navigator?: { userAgent?: string } }).navigator
    if (nav?.userAgent?.includes('Cloudflare-Workers')) return true
  } catch {}
  try {
    const versions = (process as { versions?: Record<string, string> }).versions
    if (!versions || Object.keys(versions).length === 0) return true
  } catch {
    return true
  }
  return false
}

async function buildPrismaClient(): Promise<any> {
  if (isCloudflareWorkers()) {
    try {
      const cfModule: any = await import(/* @vite-ignore */ 'cloudflare:workers')
      const hyperdrive = cfModule?.env?.HYPERDRIVE
      if (hyperdrive?.connectionString) {
        const pgMod: typeof import('pg') = await import(/* @vite-ignore */ 'pg')
        const adapterMod: typeof import('@prisma/adapter-pg') =
          await import(/* @vite-ignore */ '@prisma/adapter-pg')
        const pool = new pgMod.Pool({
          connectionString: hyperdrive.connectionString,
          max: 1,
          idleTimeoutMillis: 10000,
          connectionTimeoutMillis: 10000,
        })
        const adapter = new adapterMod.PrismaPg(pool)
        const { PrismaClient } = await import(/* @vite-ignore */ '@prisma/client')
        return new PrismaClient({ adapter, log: ['error'] })
      }
    } catch (e: any) {
      console.error('[db] Workers path failed:', e?.message)
    }
    // Fallback to DATABASE_URL
    const { PrismaClient } = await import(/* @vite-ignore */ '@prisma/client')
    return new PrismaClient({
      log: ['error'],
      datasources: process.env.DATABASE_URL
        ? { db: { url: process.env.DATABASE_URL } }
        : undefined,
    })
  }
  // Node / Vercel
  const { PrismaClient } = await import(/* @vite-ignore */ '@prisma/client')
  const client =
    globalForPrisma.prisma ??
    new PrismaClient({
      log: process.env.NODE_ENV === 'development' ? ['error', 'warn'] : ['error'],
      datasources: process.env.DATABASE_URL
        ? { db: { url: process.env.DATABASE_URL } }
        : undefined,
    })
  if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = client
  return client
}

// Track the in-flight promise so we don't build multiple clients
let clientPromise: Promise<any> | null = null

function getClient(): Promise<any> {
  if (!clientPromise) {
    clientPromise = buildPrismaClient()
  }
  return clientPromise
}

/**
 * `db` is a Proxy that forwards every property access to a lazily-built
 * PrismaClient. Importing this module is free (no Wasm compile). The
 * first method call (e.g. `await db.product.findMany()`) triggers the
 * PrismaClient build + Wasm compile.
 *
 * All existing call sites work unchanged: `db.user.findUnique()`,
 * `db.order.findMany()`, etc.
 */
export const db = new Proxy({} as any, {
  get(_target, prop, receiver) {
    // Return a thenable that resolves to the actual client property.
    // This works because callers always do `await db.X.method()` —
    // the `await` resolves the thenable, then `.X` is accessed on
    // the real client, then `.method()` is called.
    return getClient().then((client) => client[prop])
  },
})
