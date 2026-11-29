/**
 * Raw pg.Pool wrapper for Cloudflare Workers + Vercel/Node.
 *
 * WHY THIS EXISTS:
 *   Prisma's Wasm query engine takes ~1.6s of CPU time to compile on
 *   cold Worker isolates. The Cloudflare Workers free-tier CPU limit
 *   is 10ms per request. Every cold-start request that uses Prisma
 *   fails with error 1102 (exceededResources).
 *
 *   This module provides raw `pg` query access WITHOUT Prisma. The
 *   `pg` package is pure JavaScript (no Wasm, no compilation). Cold
 *   starts use ~10ms CPU (just a TCP connection through Hyperdrive).
 *
 * USAGE:
 *   import { query } from '@/lib/db-pg'
 *   const rows = await query('SELECT * FROM "Product" WHERE published = $1', [true])
 *
 * On Cloudflare Workers: uses env.HYPERDRIVE.connectionString (from cloudflare:workers)
 * On Node/Vercel: uses process.env.DATABASE_URL
 *
 * The pool is cached per-isolate (on globalThis). Hyperdrive's
 * connection string is stable per-isolate, so the pool survives
 * across requests in the same isolate.
 */

import type { Pool, PoolConfig, QueryResult } from 'pg'

const globalForPg = globalThis as unknown as {
  __pgPool?: Pool
}

function isCloudflareWorkers(): boolean {
  try {
    const nav = (globalThis as { navigator?: { userAgent?: string } }).navigator
    if (nav?.userAgent?.includes('Cloudflare-Workers')) return true
  } catch {}
  return false
}

async function getPool(): Promise<Pool> {
  if (globalForPg.__pgPool) return globalForPg.__pgPool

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

  const pgMod: typeof import('pg') = await import('pg')
  const config: PoolConfig = {
    connectionString,
    max: 5,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  }
  const pool = new pgMod.Pool(config)
  globalForPg.__pgPool = pool
  return pool
}

/**
 * Execute a parameterized SQL query. Returns the rows array.
 *
 * @param text  SQL query with $1, $2, ... placeholders
 * @param params  Array of parameter values
 * @returns Array of row objects (column names as keys)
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
 * Prisma wraps these in Prisma.Decimal; we use plain numbers instead.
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
