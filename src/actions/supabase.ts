'use server'
import { query, queryOne } from '@/lib/db-pg'

import { revalidatePath } from 'next/cache'
import { getSession } from '@/lib/session'

// Lazy-load Supabase only when an admin actually calls an action that
// needs it. The Supabase client bundle is ~220 KB (49% of the main
// index.js's top-level dynamic imports), and this file is the only
// importer of @/lib/supabase/server. Loading it at module init bloats
// every cold Worker isolate. The admin image-upload and image-delete
// actions are called rarely and only from the admin product form, so
// we pay the import cost only when those actions actually run.
//
// Vite/Rollup will emit the Supabase chunk as a separate lazy-loaded
// file instead of a top-level dynamic import in the main bundle.
async function getSupabaseServer() {
  const { supabaseServer, PRODUCT_IMAGES_BUCKET } = await import('@/lib/supabase/server')
  return { supabaseServer, PRODUCT_IMAGES_BUCKET }
}

const MAX_FILE_SIZE = 5 * 1024 * 1024 // 5MB (Supabase path)
const ALLOWED_TYPES = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif']

/**
 * Inline-base64 fallback cap. Images stored as data: URIs in ProductImage
 * live in the database and ride along on EVERY storefront query — one 2 MB
 * upload used to add megabytes to the shop page payload and burn through the
 * DB egress allowance (Neon free tier caps egress at ~5 GB/month).
 * The 22 legacy blobs were already extracted to /products/*.jpg files; this
 * cap makes sure no new large ones can enter the database. Small thumbnails
 * (≤ 200 KB) are still accepted inline as a last-resort fallback.
 */
const MAX_INLINE_FALLBACK_SIZE = 200 * 1024 // 200KB

export type UploadResult = {
  ok: boolean
  url?: string
  path?: string
  error?: string
}

/**
 * Upload a product image.
 *
 * Storage strategy (in order of preference):
 *  1. If NEXT_PUBLIC_SUPABASE_URL is set → upload to Supabase Storage
 *  2. Otherwise → return a base64 data URL (works on any platform, including
 *     read-only filesystems like Cloudflare Workers)
 *
 * Only admins can call this — server-side session check.
 */
export async function adminUploadProductImage(file: File): Promise<UploadResult> {
  // 1. Auth check — admin only
  const session = await getSession()
  const role = (session?.user as any)?.role
  if (!session || role !== 'ADMIN') {
    return { ok: false, error: 'Unauthorized' }
  }

  // 2. Validate file
  if (file.size > MAX_FILE_SIZE) {
    return { ok: false, error: 'File too large (5MB max)' }
  }
  if (!ALLOWED_TYPES.includes(file.type)) {
    return { ok: false, error: 'Unsupported file type. Use JPG, PNG, WebP, or GIF.' }
  }

  // 3. Generate a unique filename — never trust the user's filename as-is
  const ext = file.name.split('.').pop()?.toLowerCase() ?? 'jpg'
  const safeExt = ['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext) ? ext : 'jpg'
  const filename = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${safeExt}`

  // 4. Try Supabase if configured
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (supabaseUrl && supabaseKey) {
    try {
      const { supabaseServer, PRODUCT_IMAGES_BUCKET } = await getSupabaseServer()
      const supabase = supabaseServer()
      const storagePath = `products/${filename}`
      const { error: uploadError } = await supabase.storage
        .from(PRODUCT_IMAGES_BUCKET)
        .upload(storagePath, file, {
          cacheControl: '3600',
          upsert: false,
          contentType: file.type,
        })

      if (uploadError) {
        return { ok: false, error: uploadError.message }
      }

      const { data: pub } = supabase.storage
        .from(PRODUCT_IMAGES_BUCKET)
        .getPublicUrl(storagePath)

      return { ok: true, url: pub.publicUrl, path: storagePath }
    } catch (e: any) {
      // Fall through to local storage if Supabase fails
      console.warn('Supabase upload failed, falling back to local:', e?.message)
    }
  }

  // 5. Fallback — return a base64 data URL
  // (Works on any platform, including read-only filesystems like Cloudflare
  //  Workers. The image is stored inline in the ProductImage.url column as
  //  `data:image/jpeg;base64,...`. Browsers and <img> tags render data URLs
  //  natively.)
  //
  //  EGRESS GUARD: base64 grows the file by ~37%, and every row stored this
  //  way is transferred out of the database on every storefront query that
  //  touches it. Reject anything above MAX_INLINE_FALLBACK_SIZE — ask the
  //  admin to compress instead. This is what keeps the DB-egress budget safe
  //  when no external storage (Supabase/R2) is configured.
  if (file.size > MAX_INLINE_FALLBACK_SIZE) {
    return {
      ok: false,
      error: `Image is ${(file.size / 1024).toFixed(0)} KB — too large to store inline (max ${MAX_INLINE_FALLBACK_SIZE / 1024} KB without cloud storage). Please compress it first (export as JPG/WebP around 70-80% quality, or resize to ~1200px) and upload again. Large images stored in the database inflate every page load and can exhaust the database's monthly data-transfer allowance.`,
    }
  }
  try {
    const bytes = await file.arrayBuffer()
    // Convert to base64 in chunks to avoid call-stack overflow on large files
    const chunkSize = 0x8000 // 32 KB per chunk
    let binary = ''
    const bytesView = new Uint8Array(bytes)
    for (let i = 0; i < bytesView.length; i += chunkSize) {
      binary += String.fromCharCode.apply(null, Array.from(bytesView.subarray(i, i + chunkSize)) as unknown as number[])
    }
    const base64 = btoa(binary)
    const dataUrl = `data:${file.type};base64,${base64}`
    return { ok: true, url: dataUrl, path: dataUrl }
  } catch (e: any) {
    return { ok: false, error: `Could not encode image: ${e?.message ?? 'Unknown error'}` }
  }
}

/**
 * Restore a product from Trash (status: ARCHIVED → ACTIVE).
 * Used by the product edit form's "Restore from Trash" button.
 */
export async function adminRestoreProduct(productId: string): Promise<{ ok: boolean; error?: string }> {
  const session = await getSession()
  const role = (session?.user as any)?.role
  if (!session || role !== 'ADMIN') {
    return { ok: false, error: 'Unauthorized' }
  }
  try {
    const product = await queryOne<{ name: string; status: string }>(
      `SELECT name, status FROM "Product" WHERE id = $1`,
      [productId],
    )
    if (!product) return { ok: false, error: 'Product not found' }
    if (product.status !== 'ARCHIVED') {
      return { ok: false, error: `Product is not in Trash (current status: ${product.status})` }
    }
    await query(
      `UPDATE "Product" SET status = $1, "updatedAt" = NOW() WHERE id = $2`,
      ['ACTIVE', productId],
    )
    revalidatePath('/admin/products')
    revalidatePath('/shop')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'Could not restore product' }
  }
}

/**
 * Delete a product image from Supabase Storage.
 * Useful when admin removes an image from a product edit form.
 */
export async function adminDeleteProductImage(path: string): Promise<{ ok: boolean; error?: string }> {
  const session = await getSession()
  const role = (session?.user as any)?.role
  if (!session || role !== 'ADMIN') {
    return { ok: false, error: 'Unauthorized' }
  }

  // If it's a local /products/* path, /images/* path, or a data: URL,
  // no remote deletion needed (the file is no longer referenced by the
  // product). Skip without error.
  if (path.startsWith('/products/') || path.startsWith('/images/') || path.startsWith('data:')) {
    return { ok: true }
  }

  // Strip any leading slash — Supabase paths shouldn't start with /
  const cleanPath = path.replace(/^\/+/, '')

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!supabaseUrl || !supabaseKey) {
    return { ok: true } // No Supabase configured — nothing to delete
  }

  const { supabaseServer, PRODUCT_IMAGES_BUCKET } = await getSupabaseServer()
  const supabase = supabaseServer()
  const { error } = await supabase.storage
    .from(PRODUCT_IMAGES_BUCKET)
    .remove([cleanPath])

  if (error) {
    return { ok: false, error: error.message }
  }

  revalidatePath('/admin/products')
  return { ok: true }
}
