/**
 * Wardrobecare Prisma client — fully lazy, zero static Prisma imports.
 *
 * No top-level import of PrismaClient, pg, or @prisma/adapter-pg.
 * Everything is loaded dynamically on first use.
 * This ensures the Prisma runtime is NEVER bundled into the main chunk.
 */

const globalForPrisma = globalThis as unknown as {
  prisma: any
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

let _client: any = null
let _clientPromise: Promise<any> | null = null

async function getClient(): Promise<any> {
  if (_client) return _client
  if (!_clientPromise) {
    _clientPromise = buildClient()
  }
  _client = await _clientPromise
  _clientPromise = null
  return _client
}

async function buildClient(): Promise<any> {
  if (isCloudflareWorkers()) {
    try {
      const cfModule: any = await import('cloudflare:workers')
      const hyperdrive = cfModule?.env?.HYPERDRIVE
      if (hyperdrive?.connectionString) {
        const pgMod: any = await import('pg')
        const adapterMod: any = await import('@prisma/adapter-pg')
        const pool = new pgMod.Pool({
          connectionString: hyperdrive.connectionString,
          max: 1,
          idleTimeoutMillis: 10000,
          connectionTimeoutMillis: 10000,
        })
        const adapter = new adapterMod.PrismaPg(pool)
        const prismaMod: any = await import('@prisma/client')
        return new prismaMod.PrismaClient({ adapter, log: ['error'] })
      }
    } catch (e: any) {
      console.error('[db] Workers Prisma path failed:', e?.message)
    }
    const prismaMod: any = await import('@prisma/client')
    return new prismaMod.PrismaClient({
      log: ['error'],
      datasources: process.env.DATABASE_URL
        ? { db: { url: process.env.DATABASE_URL } }
        : undefined,
    })
  }
  // Node / Vercel
  const prismaMod: any = await import('@prisma/client')
  const client =
    globalForPrisma.prisma ??
    new prismaMod.PrismaClient({
      log: process.env.NODE_ENV === 'development' ? ['error', 'warn'] : ['error'],
      datasources: process.env.DATABASE_URL
        ? { db: { url: process.env.DATABASE_URL } }
        : undefined,
    })
  if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = client
  return client
}

/**
 * Deep async Proxy that supports Prisma's method-chaining API while
 * deferring PrismaClient construction to first method call.
 * Importing this module is free — zero Prisma code loaded at import time.
 */
function makeAsyncProxy(path: PropertyKey[]): any {
  const target = async (...args: any[]) => {
    const client = await getClient()
    let cur: any = client
    for (const p of path) {
      cur = cur[p]
      if (cur === undefined) {
        throw new Error(`Property '${String(p)}' not found on PrismaClient at path: ${path.map(String).join('.')}`)
      }
    }
    if (typeof cur !== 'function') {
      throw new Error(`Path ${path.map(String).join('.')} is not callable on PrismaClient`)
    }
    return cur(...args)
  }
  target.then = (onFulfilled: any, onRejected: any) =>
    Promise.resolve().then(() => getClient()).then((client) => {
      let cur: any = client
      for (const p of path) {
        cur = cur[p]
        if (cur === undefined) {
          throw new Error(`Property '${String(p)}' not found on PrismaClient at path: ${path.map(String).join('.')}`)
        }
      }
      return cur
    }).then(onFulfilled, onRejected)

  return new Proxy(target, {
    get(_t, prop: string | symbol) {
      if (typeof prop === 'symbol') return (target as any)[prop]
      if (prop === 'then' || prop === 'catch' || prop === 'finally') {
        return (target as any)[prop]
      }
      return makeAsyncProxy([...path, prop])
    },
    apply(_t, _thisArg, args) {
      return target(...args)
    },
  })
}

export const db = makeAsyncProxy([]) as any
