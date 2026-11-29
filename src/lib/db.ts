/**
 * Wardrobecare Prisma client — runtime-aware + lazy-loading.
 *
 * PrismaClient is imported STATICALLY so Vite bundles the Wasm engine.
 * The actual PrismaClient construction (and Wasm compile) is deferred
 * to first use via the lazy getDb() pattern.
 */

import { PrismaClient } from '@prisma/client'
import { Pool } from 'pg'
import { PrismaPg } from '@prisma/adapter-pg'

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
        const pool = new Pool({
          connectionString: hyperdrive.connectionString,
          max: 1,
          idleTimeoutMillis: 10000,
          connectionTimeoutMillis: 10000,
        })
        const adapter = new PrismaPg(pool)
        return new PrismaClient({ adapter, log: ['error'] })
      }
    } catch (e: any) {
      console.error('[db] Workers Prisma path failed:', e?.message)
    }
    return new PrismaClient({
      log: ['error'],
      datasources: process.env.DATABASE_URL
        ? { db: { url: process.env.DATABASE_URL } }
        : undefined,
    })
  }
  // Node / Vercel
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
 * Deep async Proxy that supports Prisma's method-chaining API while
 * deferring PrismaClient construction to first method call.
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
