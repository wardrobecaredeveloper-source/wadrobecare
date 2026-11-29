/**
 * Wardrobecare Prisma client — lazy-loading async Proxy.
 *
 * `db` is a special Proxy that supports Prisma's method-chaining API
 * (e.g. `await db.product.findMany({ ... })`) while deferring the
 * PrismaClient construction (and the 380KB Wasm compile) to the
 * first actual method call.
 *
 * Importing this module is free. The Wasm engine only loads when
 * a query method is invoked.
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
      console.error('[db] Workers Prisma path failed:', e?.message)
    }
    const { PrismaClient } = await import(/* @vite-ignore */ '@prisma/client')
    return new PrismaClient({
      log: ['error'],
      datasources: process.env.DATABASE_URL
        ? { db: { url: process.env.DATABASE_URL } }
        : undefined,
    })
  }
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

/**
 * Create a deep async Proxy that resolves Prisma's method chain.
 *
 * When code does `await db.product.findMany({ where: ... })`:
 *   1. `db.product` → returns a sub-proxy for the 'product' property
 *   2. `.findMany({ where: ... })` → calls the proxy as a function
 *   3. The function call gets the real client, gets client.product,
 *      calls .findMany({ where: ... }), and returns the result
 *   4. `await` resolves the returned promise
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
  // Make the target thenable so `await db.X` works when X is not called as a function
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
