/**
 * Raw pg.Pool wrapper for Cloudflare Workers + Vercel/Node.
 *
 * WHY THIS EXISTS:
 *   Prisma's Wasm query engine takes ~1.6s of CPU time to compile on
 *   cold Worker isolates. This module provides raw `pg` query access
 *   WITHOUT Prisma — pure JavaScript, no Wasm, no compilation.
 *
 * WORKERS POOL STRATEGY:
 *   Hyperdrive's connection string is per-request (short-lived token).
 *   We cache the pool keyed by connection string — when the string
 *   matches (same isolate, same request batch), we reuse the cached
 *   pool. When it changes (new token), we create a new pool.
 *
 * USAGE:
 *   import { query } from '@/lib/db-pg'
 *   const rows = await query('SELECT * FROM "Product" WHERE published = $1', [true])
 */

import type { Pool, PoolConfig, QueryResult } from 'pg'

const globalForPg = globalThis as unknown as {
  __pgPool?: Pool
  __pgConnStr?: string
}

function isCloudflareWorkers(): boolean {
  try {
    const nav = (globalThis as { navigator?: { userAgent?: string } }).navigator
    if (nav?.userAgent?.includes('Cloudflare-Workers')) return true
  } catch {}
  return false
}

async function getPool(): Promise<Pool> {
  let connectionString: string | undefined

  if (isCloudflareWorkers()) {
    try {
      const cfModule: any = await import('cloudflare:workers')
      connectionString = cfModule?.env?.HYPERDRIVE?.connectionString
    } catch (e: any) {
      console.error('[db-pg] cloudflare:workers import failed:', e?.message)
    }
  }

  if (!connectionString) {
    connectionString = process.env.DATABASE_URL
  }

  if (!connectionString) {
    throw new Error('[db-pg] No connection string available (no Hyperdrive binding, no DATABASE_URL)')
  }

  // On Workers: create a fresh pool per request. Hyperdrive pools the real
  // TCP connections at the edge, so creating a new pg.Pool is cheap.
  // Caching the pool across requests causes stale connection string issues
  // (Hyperdrive rotates the token per request).
  if (isCloudflareWorkers()) {
    const pgMod: typeof import('pg') = await import('pg')
    return new pgMod.Pool({
      connectionString,
      max: 1,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 30000,
      // Supabase pooler needs these to avoid pool exhaustion
      allowExitOnIdle: true,
    })
  }

  // On Node/Vercel: cache the pool (connection string is stable).
  if (globalForPg.__pgPool && globalForPg.__pgConnStr === connectionString) {
    return globalForPg.__pgPool
  }

  if (globalForPg.__pgPool) {
    try { await globalForPg.__pgPool.end() } catch {}
  }

  const pgMod: typeof import('pg') = await import('pg')
  const pool = new pgMod.Pool({
    connectionString,
    max: 5,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  })
  globalForPg.__pgPool = pool
  globalForPg.__pgConnStr = connectionString
  return pool
}

/**
 * Execute a parameterized SQL query. Returns the rows array.
 */
export async function query<T = Record<string, any>>(
  text: string,
  params?: any[],
): Promise<T[]> {
  const pool = await getPool()
  const result: QueryResult<T> = await pool.query(text, params ?? [])
  return result.rows
}

/**
 * Execute a query and return the first row, or null.
 */
export async function queryOne<T = Record<string, any>>(
  text: string,
  params?: any[],
): Promise<T | null> {
  const rows = await query<T>(text, params)
  return rows[0] ?? null
}

/**
 * Convert a Postgres numeric (returned as string by pg) to a JS number.
 */
export function num(val: any): number {
  if (val === null || val === undefined) return 0
  if (typeof val === 'number') return val
  return parseFloat(val) || 0
}

/**
 * Convert a Postgres numeric or null to a JS number or null.
 */
export function numOrNull(val: any): number | null {
  if (val === null || val === undefined) return null
  if (typeof val === 'number') return val
  return parseFloat(val) || null
}
