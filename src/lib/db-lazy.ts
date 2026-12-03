/**
 * Shared lazy Prisma import for server actions.
 * Uses dynamic import with no bundler hints so Vite keeps it lazy.
 */
export async function getDb() {
  const mod = await import(/* @vite-ignore */ '@/lib/db')
  return mod.db
}
