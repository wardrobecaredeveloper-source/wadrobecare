'use server'
import { getDb } from '@/lib/db-lazy'
import { query, queryOne, num } from '@/lib/db-pg'
import { invalidateReadCache } from '@/lib/ttl-cache'

/**
 * Admin server actions for all NEW entities introduced in the dashboard upgrade.
 *
 * Pattern (every action):
 *   1. requireStaffWithPermission(code)  — auth + RBAC
 *   2. Validate input (zod)
 *   3. DB transaction for multi-step ops
 *   4. auditLog({...})  — always write an audit trail
 *   5. revalidatePath(...)  — refresh affected pages
 *   6. Return { ok: true } | { ok: false, error: string }
 */
import { requireStaffWithPermission, requireStaff, requireSuperAdmin } from '@/lib/permissions'
import {
  sendTrackingUpdate,
  sendRefundConfirmation,
  type EmailOrder,
  type EmailOrderItem,
} from '@/lib/email'
import { auditLog, diffChangedFields, describeChanges } from '@/lib/audit'
import { z } from 'zod'
import { revalidatePath } from 'next/cache'
import { slugify } from '@/lib/format'
type Role = string
import { randomUUID } from 'crypto'
import type { SearchResult } from '@/lib/admin-search'

// ============================================================
// GLOBAL SEARCH
// ============================================================

const LIMIT_PER_TYPE = 5

/**
 * Search across all admin entities (products, orders, customers,
 * categories, brands, coupons, reviews). Returns a flat list of
 * results grouped by type, ready for the admin search overlay.
 *
 * Server action — cannot be imported directly by client components
 * without going through the 'use server' boundary.
 */
export async function adminSearch(searchQuery: string): Promise<SearchResult[]> {
  await requireStaff()
  const q = searchQuery.trim()
  if (q.length < 2) return []

  const like = `%${q}%`
  const [
    products,
    orders,
    customers,
    categories,
    brands,
    coupons,
    reviews,
  ] = await Promise.all([
    query<any>(
      `SELECT id, name, sku, slug, price, "salePrice" FROM "Product"
       WHERE name ILIKE $1 OR sku ILIKE $1 OR slug ILIKE $1 OR tags ILIKE $1
       LIMIT $2`,
      [like, LIMIT_PER_TYPE],
    ),
    query<any>(
      `SELECT id, "orderNumber", "customerName", total, status, "createdAt" FROM "Order"
       WHERE "orderNumber" ILIKE $1 OR "customerName" ILIKE $1 OR email ILIKE $1 OR phone ILIKE $1
       LIMIT $2`,
      [like, LIMIT_PER_TYPE],
    ),
    query<any>(
      `SELECT id, name, email, phone FROM "User"
       WHERE role = 'CUSTOMER' AND (name ILIKE $1 OR email ILIKE $1 OR phone ILIKE $1)
       LIMIT $2`,
      [like, LIMIT_PER_TYPE],
    ),
    query<any>(
      `SELECT id, name, slug FROM "Category"
       WHERE name ILIKE $1 OR slug ILIKE $1
       LIMIT $2`,
      [like, LIMIT_PER_TYPE],
    ),
    query<any>(
      `SELECT id, name, slug, country FROM "Brand"
       WHERE name ILIKE $1 OR slug ILIKE $1
       LIMIT $2`,
      [like, LIMIT_PER_TYPE],
    ),
    query<any>(
      `SELECT id, code, type, value, active FROM "Coupon"
       WHERE code ILIKE $1
       LIMIT $2`,
      [like, LIMIT_PER_TYPE],
    ),
    query<any>(
      `SELECT r.id, r.title, r."authorName", r.rating, p.name AS "productName" FROM "Review" r
       JOIN "Product" p ON p.id = r."productId"
       WHERE r."authorName" ILIKE $1 OR r.title ILIKE $1 OR r.comment ILIKE $1
       LIMIT $2`,
      [like, LIMIT_PER_TYPE],
    ),
  ])

  const results: SearchResult[] = []

  for (const p of products) {
    results.push({
      type: 'product',
      id: p.id,
      title: p.name,
      subtitle: `${p.sku} · ₦${(num(p.salePrice) || num(p.price)).toLocaleString()}`,
      href: `/admin/products/${p.id}`,
    })
  }
  for (const o of orders) {
    results.push({
      type: 'order',
      id: o.id,
      title: o.orderNumber,
      subtitle: `${o.customerName} · ₦${num(o.total).toLocaleString()} · ${o.status}`,
      href: `/admin/orders/${o.id}`,
    })
  }
  for (const c of customers) {
    results.push({
      type: 'customer',
      id: c.id,
      title: c.name ?? c.email,
      subtitle: `${c.email}${c.phone ? ` · ${c.phone}` : ''}`,
      href: `/admin/customers/${c.id}`,
    })
  }
  for (const c of categories) {
    results.push({
      type: 'category',
      id: c.id,
      title: c.name,
      subtitle: c.slug,
      href: `/admin/categories/${c.id}`,
    })
  }
  for (const b of brands) {
    results.push({
      type: 'brand',
      id: b.id,
      title: b.name,
      subtitle: b.country ?? b.slug,
      href: `/admin/brands/${b.id}`,
    })
  }
  for (const c of coupons) {
    results.push({
      type: 'coupon',
      id: c.id,
      title: c.code,
      subtitle: `${c.type} ${num(c.value)}${c.active ? '' : ' · inactive'}`,
      href: `/admin/coupons/${c.id}`,
    })
  }
  for (const r of reviews) {
    results.push({
      type: 'review',
      id: r.id,
      title: r.title ?? `Rating: ${num(r.rating)}★`,
      subtitle: `${r.authorName} on ${r.productName}`,
      href: `/admin/reviews`,
    })
  }

  return results
}

// ============================================================
// CATEGORIES
// ============================================================

const categorySchema = z.object({
  name: z.string().min(1),
  slug: z.string().min(1),
  description: z.string().optional(),
  parentId: z.string().optional().nullable(),
  image: z.string().optional().nullable(),
  order: z.coerce.number().int().optional(),
  featured: z.coerce.boolean().optional(),
  active: z.coerce.boolean().optional(),
  seoTitle: z.string().optional(),
  seoDescription: z.string().optional(),
  seoKeywords: z.string().optional(),
})

export async function adminCreateCategory(input: Record<string, any>) {
  const user = await requireStaffWithPermission('category.manage')
  const parsed = categorySchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' }
  const data = parsed.data
  try {
    const newId = crypto.randomUUID()
    const created = await queryOne<any>(
      `INSERT INTO "Category" (id, name, slug, description, "parentId", image, "order", featured, active, "seoTitle", "seoDescription", "seoKeywords", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW(), NOW())
       RETURNING id, name, slug`,
      [
        newId,
        data.name,
        data.slug || slugify(data.name),
        data.description ?? null,
        data.parentId || null,
        data.image ?? null,
        data.order ?? 0,
        data.featured ?? false,
        data.active ?? true,
        data.seoTitle ?? null,
        data.seoDescription ?? null,
        data.seoKeywords ?? null,
      ],
    )
    await auditLog({
      actorId: user.id,
      action: 'category.create',
      entityType: 'Category',
      entityId: created.id,
      after: { name: created.name, slug: created.slug },
      description: `Created category "${created.name}"`,
    })
    invalidateReadCache()
    revalidatePath('/admin/categories')
    return { ok: true, id: created.id }
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'Could not create category' }
  }
}

export async function adminUpdateCategory(id: string, input: Record<string, any>) {
  const user = await requireStaffWithPermission('category.manage')
  const parsed = categorySchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' }
  const data = parsed.data
  try {
    const before = await queryOne<any>(`SELECT * FROM "Category" WHERE id = $1`, [id])
    if (!before) return { ok: false, error: 'Category not found' }
    await query(
      `UPDATE "Category" SET name = $1, slug = $2, description = $3, "parentId" = $4, image = $5, "order" = $6, featured = $7, active = $8, "seoTitle" = $9, "seoDescription" = $10, "seoKeywords" = $11, "updatedAt" = NOW() WHERE id = $12`,
      [
        data.name,
        data.slug || slugify(data.name),
        data.description ?? null,
        data.parentId || null,
        data.image ?? null,
        data.order ?? 0,
        data.featured ?? false,
        data.active ?? true,
        data.seoTitle ?? null,
        data.seoDescription ?? null,
        data.seoKeywords ?? null,
        id,
      ],
    )
    await auditLog({
      actorId: user.id,
      action: 'category.update',
      entityType: 'Category',
      entityId: id,
      before: { name: before.name, slug: before.slug, featured: before.featured },
      after: { name: data.name, slug: data.slug, featured: data.featured },
      description: `Updated category "${data.name}"`,
    })
    invalidateReadCache()
    revalidatePath('/admin/categories')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'Could not update category' }
  }
}

export async function adminDeleteCategory(id: string) {
  const user = await requireStaffWithPermission('category.manage')
  try {
    const cat = await queryOne<any>(`SELECT name, slug FROM "Category" WHERE id = $1`, [id])
    if (!cat) return { ok: false, error: 'Category not found' }
    // Set children's parent to null to avoid cascade delete
    await query(`UPDATE "Category" SET "parentId" = NULL WHERE "parentId" = $1`, [id])
    await query(`DELETE FROM "Category" WHERE id = $1`, [id])
    await auditLog({
      actorId: user.id,
      action: 'category.delete',
      entityType: 'Category',
      entityId: id,
      before: cat,
      description: `Deleted category "${cat.name}"`,
    })
    invalidateReadCache()
    revalidatePath('/admin/categories')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminReorderCategory(id: string, direction: 'up' | 'down') {
  const user = await requireStaffWithPermission('category.manage')
  try {
    const cat = await queryOne<any>(`SELECT id, name, "parentId", "order" FROM "Category" WHERE id = $1`, [id])
    if (!cat) return { ok: false, error: 'Category not found' }
    const siblings = await query<any>(
      `SELECT id, "order" FROM "Category" WHERE "parentId" IS NOT DISTINCT FROM $1 ORDER BY "order" ASC`,
      [cat.parentId],
    )
    const idx = siblings.findIndex((s) => s.id === id)
    if (idx < 0) return { ok: false, error: 'Category not in siblings list' }
    const swapIdx = direction === 'up' ? idx - 1 : idx + 1
    if (swapIdx < 0 || swapIdx >= siblings.length) return { ok: true }
    const other = siblings[swapIdx]
    await query(`UPDATE "Category" SET "order" = $1, "updatedAt" = NOW() WHERE id = $2`, [other.order, cat.id])
    await query(`UPDATE "Category" SET "order" = $1, "updatedAt" = NOW() WHERE id = $2`, [cat.order, other.id])
    await auditLog({
      actorId: user.id,
      action: 'category.reorder',
      entityType: 'Category',
      entityId: id,
      description: `Moved category "${cat.name}" ${direction}`,
    })
    invalidateReadCache()
    revalidatePath('/admin/categories')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

// ============================================================
// BRANDS
// ============================================================

const brandSchema = z.object({
  name: z.string().min(1),
  slug: z.string().min(1),
  description: z.string().optional(),
  logoUrl: z.string().optional().nullable(),
  country: z.string().optional(),
  active: z.coerce.boolean().optional(),
})

export async function adminCreateBrand(input: Record<string, any>) {
  const user = await requireStaffWithPermission('brand.manage')
  const parsed = brandSchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' }
  const data = parsed.data
  try {
    const newId = crypto.randomUUID()
    const created = await queryOne<any>(
      `INSERT INTO "Brand" (id, name, slug, description, "logoUrl", country, active, "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW())
       RETURNING id, name, slug`,
      [
        newId,
        data.name,
        data.slug || slugify(data.name),
        data.description ?? null,
        data.logoUrl ?? null,
        data.country ?? null,
        data.active ?? true,
      ],
    )
    await auditLog({
      actorId: user.id,
      action: 'brand.create',
      entityType: 'Brand',
      entityId: created.id,
      after: { name: created.name, slug: created.slug },
      description: `Created brand "${created.name}"`,
    })
    revalidatePath('/admin/brands')
    return { ok: true, id: created.id }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminUpdateBrand(id: string, input: Record<string, any>) {
  const user = await requireStaffWithPermission('brand.manage')
  const parsed = brandSchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' }
  const data = parsed.data
  try {
    const before = await queryOne<any>(`SELECT * FROM "Brand" WHERE id = $1`, [id])
    if (!before) return { ok: false, error: 'Brand not found' }
    await query(
      `UPDATE "Brand" SET name = $1, slug = $2, description = $3, "logoUrl" = $4, country = $5, active = $6, "updatedAt" = NOW() WHERE id = $7`,
      [
        data.name,
        data.slug || slugify(data.name),
        data.description ?? null,
        data.logoUrl ?? null,
        data.country ?? null,
        data.active ?? true,
        id,
      ],
    )
    await auditLog({
      actorId: user.id,
      action: 'brand.update',
      entityType: 'Brand',
      entityId: id,
      before: { name: before.name, slug: before.slug, active: before.active },
      after: { name: data.name, slug: data.slug, active: data.active },
      description: `Updated brand "${data.name}"`,
    })
    revalidatePath('/admin/brands')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminDeleteBrand(id: string) {
  const user = await requireStaffWithPermission('brand.manage')
  try {
    const brand = await queryOne<any>(`SELECT name, slug FROM "Brand" WHERE id = $1`, [id])
    if (!brand) return { ok: false, error: 'Brand not found' }
    // Null out brandId on products to avoid cascade delete
    await query(`UPDATE "Product" SET "brandId" = NULL WHERE "brandId" = $1`, [id])
    await query(`DELETE FROM "Brand" WHERE id = $1`, [id])
    await auditLog({
      actorId: user.id,
      action: 'brand.delete',
      entityType: 'Brand',
      entityId: id,
      before: brand,
      description: `Deleted brand "${brand.name}"`,
    })
    revalidatePath('/admin/brands')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

// ============================================================
// INVENTORY ADJUSTMENTS
// ============================================================

const inventoryAdjustSchema = z.object({
  variantId: z.string().min(1),
  newQty: z.coerce.number().int().min(0),
  reason: z.string().min(1),
  note: z.string().optional(),
  reference: z.string().optional(),
})

export async function adminAdjustInventory(input: Record<string, any>) {
  const user = await requireStaffWithPermission('inventory.adjust')
  const parsed = inventoryAdjustSchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' }
  const data = parsed.data
  try {
    const variant = await queryOne<any>(
      `SELECT pv.id, pv."productId", pv.size, pv.stock, pv."lowStockThreshold", p.name AS "productName"
       FROM "ProductVariant" pv
       JOIN "Product" p ON p.id = pv."productId"
       WHERE pv.id = $1`,
      [data.variantId],
    )
    if (!variant) return { ok: false, error: 'Variant not found' }
    const previousQty = num(variant.stock)
    const newQty = data.newQty
    const difference = newQty - previousQty

    await query(`UPDATE "ProductVariant" SET stock = $1, "updatedAt" = NOW() WHERE id = $2`, [newQty, data.variantId])
    await query(
      `INSERT INTO "InventoryAdjustment" (id, "productId", "variantId", "previousQty", "newQty", difference, reason, note, reference, "authorId", "createdAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())`,
      [
        crypto.randomUUID(),
        variant.productId,
        variant.id,
        previousQty,
        newQty,
        difference,
        data.reason,
        data.note ?? null,
        data.reference ?? null,
        user.id,
      ],
    )

    await auditLog({
      actorId: user.id,
      action: 'inventory.adjust',
      entityType: 'ProductVariant',
      entityId: data.variantId,
      before: { stock: previousQty },
      after: { stock: newQty },
      description: `Adjusted stock on "${variant.productName}" (${variant.size ?? 'default'}): ${previousQty} → ${newQty} (${difference > 0 ? '+' : ''}${difference}, reason: ${data.reason})`,
    })

    // Auto-create notification if low/out of stock
    if (newQty <= 0) {
      await createSystemNotifications({
        type: 'OUT_OF_STOCK',
        title: `"${variant.productName}" is out of stock`,
        body: `Variant ${variant.size ?? 'default'} dropped to 0 (was ${previousQty})`,
        link: `/admin/inventory?variant=${variant.id}`,
        metadata: { variantId: variant.id, productId: variant.productId },
      })
    } else if (newQty <= num(variant.lowStockThreshold)) {
      await createSystemNotifications({
        type: 'LOW_INVENTORY',
        title: `"${variant.productName}" is low on stock`,
        body: `Variant ${variant.size ?? 'default'} has ${newQty} units (threshold ${num(variant.lowStockThreshold)})`,
        link: `/admin/inventory?variant=${variant.id}`,
        metadata: { variantId: variant.id, productId: variant.productId },
      })
    }

    revalidatePath('/admin/inventory')
    return { ok: true, previousQty, newQty, difference }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminBulkAdjustInventory(items: Record<string, any>[]) {
  const user = await requireStaffWithPermission('inventory.adjust')
  try {
    let processed = 0
    for (const item of items) {
      const result = await adminAdjustInventory({ ...item, _bypassAuth: true, _actorId: user.id } as any)
      if (result.ok) processed++
    }
    await auditLog({
      actorId: user.id,
      action: 'inventory.bulk_adjust',
      entityType: 'ProductVariant',
      description: `Bulk-adjusted ${processed}/${items.length} variants`,
    })
    revalidatePath('/admin/inventory')
    return { ok: true, processed }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

// ============================================================
// COUPONS
// ============================================================

const couponSchema = z.object({
  code: z.string().min(2),
  description: z.string().optional(),
  type: z.enum(['PERCENTAGE', 'FIXED', 'FREE_SHIPPING']),
  value: z.coerce.number().min(0),
  minOrder: z.coerce.number().optional(),
  maxDiscount: z.coerce.number().optional(),
  usageLimit: z.coerce.number().int().optional(),
  perCustomerLimit: z.coerce.number().int().optional(),
  active: z.coerce.boolean().optional(),
  startsAt: z.string().optional().nullable(),
  endsAt: z.string().optional().nullable(),
  appliesToProducts: z.string().optional(),
  appliesToCategories: z.string().optional(),
  freeShipping: z.coerce.boolean().optional(),
})

export async function adminCreateCoupon(input: Record<string, any>) {
  const user = await requireStaffWithPermission('coupon.manage')
  const parsed = couponSchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' }
  const data = parsed.data
  try {
    const newId = crypto.randomUUID()
    const created = await queryOne<any>(
      `INSERT INTO "Coupon" (id, code, description, type, value, "minOrder", "maxDiscount", "usageLimit", "perCustomerLimit", active, "startsAt", "endsAt", "appliesToProducts", "appliesToCategories", "freeShipping", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, NOW(), NOW())
       RETURNING id, code, type, value`,
      [
        newId,
        data.code.toUpperCase(),
        data.description ?? null,
        data.type,
        data.value,
        data.minOrder ?? null,
        data.maxDiscount ?? null,
        data.usageLimit ?? null,
        data.perCustomerLimit ?? null,
        data.active ?? true,
        data.startsAt ? new Date(data.startsAt) : null,
        data.endsAt ? new Date(data.endsAt) : null,
        data.appliesToProducts ?? null,
        data.appliesToCategories ?? null,
        data.freeShipping ?? (data.type === 'FREE_SHIPPING'),
      ],
    )
    await auditLog({
      actorId: user.id,
      action: 'coupon.create',
      entityType: 'Coupon',
      entityId: created.id,
      after: { code: created.code, type: created.type, value: num(created.value) },
      description: `Created coupon "${created.code}" (${created.type} ${num(created.value)})`,
    })
    revalidatePath('/admin/coupons')
    return { ok: true, id: created.id }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminUpdateCoupon(id: string, input: Record<string, any>) {
  const user = await requireStaffWithPermission('coupon.manage')
  const parsed = couponSchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' }
  const data = parsed.data
  try {
    const before = await queryOne<any>(`SELECT * FROM "Coupon" WHERE id = $1`, [id])
    if (!before) return { ok: false, error: 'Coupon not found' }
    await query(
      `UPDATE "Coupon" SET code = $1, description = $2, type = $3, value = $4, "minOrder" = $5, "maxDiscount" = $6, "usageLimit" = $7, "perCustomerLimit" = $8, active = $9, "startsAt" = $10, "endsAt" = $11, "appliesToProducts" = $12, "appliesToCategories" = $13, "freeShipping" = $14, "updatedAt" = NOW() WHERE id = $15`,
      [
        data.code.toUpperCase(),
        data.description ?? null,
        data.type,
        data.value,
        data.minOrder ?? null,
        data.maxDiscount ?? null,
        data.usageLimit ?? null,
        data.perCustomerLimit ?? null,
        data.active ?? true,
        data.startsAt ? new Date(data.startsAt) : null,
        data.endsAt ? new Date(data.endsAt) : null,
        data.appliesToProducts ?? null,
        data.appliesToCategories ?? null,
        data.freeShipping ?? (data.type === 'FREE_SHIPPING'),
        id,
      ],
    )
    await auditLog({
      actorId: user.id,
      action: 'coupon.update',
      entityType: 'Coupon',
      entityId: id,
      before: { code: before.code, value: before.value, active: before.active },
      after: { code: data.code, value: data.value, active: data.active },
      description: `Updated coupon "${data.code}"`,
    })
    revalidatePath('/admin/coupons')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminDeleteCoupon(id: string) {
  const user = await requireStaffWithPermission('coupon.manage')
  try {
    const c = await queryOne<any>(`SELECT code FROM "Coupon" WHERE id = $1`, [id])
    if (!c) return { ok: false, error: 'Coupon not found' }
    await query(`DELETE FROM "Coupon" WHERE id = $1`, [id])
    await auditLog({
      actorId: user.id,
      action: 'coupon.delete',
      entityType: 'Coupon',
      entityId: id,
      before: c,
      description: `Deleted coupon "${c.code}"`,
    })
    revalidatePath('/admin/coupons')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

// ============================================================
// REVIEWS MODERATION
// ============================================================

export async function adminModerateReview(
  reviewId: string,
  action: 'approve' | 'reject' | 'hide' | 'delete' | 'verify',
  reply?: string,
) {
  const user = await requireStaffWithPermission('review.moderate')
  try {
    const review = await queryOne<any>(
      `SELECT r.id, r.title, r."authorName", r.rating, p.name AS "productName" FROM "Review" r
       JOIN "Product" p ON p.id = r."productId"
       WHERE r.id = $1`,
      [reviewId],
    )
    if (!review) return { ok: false, error: 'Review not found' }

    const updateParts: string[] = []
    const updateParams: any[] = []
    let idx = 1
    let descAction = ''
    switch (action) {
      case 'approve':
        updateParts.push(`published = $${idx++}`, `rejected = $${idx++}`)
        updateParams.push(true, false)
        descAction = 'approved'
        break
      case 'reject':
        updateParts.push(`published = $${idx++}`, `rejected = $${idx++}`)
        updateParams.push(false, true)
        descAction = 'rejected'
        break
      case 'hide':
        updateParts.push(`published = $${idx++}`)
        updateParams.push(false)
        descAction = 'hidden'
        break
      case 'verify':
        updateParts.push(`verified = $${idx++}`)
        updateParams.push(true)
        descAction = 'verified'
        break
      case 'delete':
        await query(`DELETE FROM "Review" WHERE id = $1`, [reviewId])
        await auditLog({
          actorId: user.id,
          action: 'review.delete',
          entityType: 'Review',
          entityId: reviewId,
          description: `Deleted review on "${review.productName}" (rating ${num(review.rating)})`,
        })
        revalidatePath('/admin/reviews')
        return { ok: true }
    }
    if (reply !== undefined) {
      updateParts.push(`reply = $${idx++}`, `"replyAuthorId" = $${idx++}`, `"repliedAt" = $${idx++}`)
      updateParams.push(reply, user.id, new Date())
    }
    if (updateParts.length > 0) {
      updateParts.push(`"updatedAt" = NOW()`)
      updateParams.push(reviewId)
      await query(`UPDATE "Review" SET ${updateParts.join(', ')} WHERE id = $${idx}`, updateParams)
    }
    await auditLog({
      actorId: user.id,
      action: `review.${descAction}`,
      entityType: 'Review',
      entityId: reviewId,
      description: `${descAction.charAt(0).toUpperCase() + descAction.slice(1)} review on "${review.productName}" (rating ${num(review.rating)})`,
    })
    revalidatePath('/admin/reviews')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

// ============================================================
// SHIPPING ZONES + METHODS
// ============================================================

const shippingZoneSchema = z.object({
  name: z.string().min(1),
  states: z.string(), // JSON array
  countries: z.string().optional(),
  active: z.coerce.boolean().optional(),
})

export async function adminCreateShippingZone(input: Record<string, any>) {
  const user = await requireStaffWithPermission('shipping.manage')
  const parsed = shippingZoneSchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' }
  const data = parsed.data
  try {
    const newId = crypto.randomUUID()
    const created = await queryOne<any>(
      `INSERT INTO "ShippingZone" (id, name, states, countries, active, "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
       RETURNING id, name`,
      [newId, data.name, data.states, data.countries ?? null, data.active ?? true],
    )
    await auditLog({
      actorId: user.id,
      action: 'shipping_zone.create',
      entityType: 'ShippingZone',
      entityId: created.id,
      after: { name: created.name },
      description: `Created shipping zone "${created.name}"`,
    })
    revalidatePath('/admin/shipping')
    return { ok: true, id: created.id }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminUpdateShippingZone(id: string, input: Record<string, any>) {
  const user = await requireStaffWithPermission('shipping.manage')
  const parsed = shippingZoneSchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' }
  const data = parsed.data
  try {
    const before = await queryOne<any>(`SELECT * FROM "ShippingZone" WHERE id = $1`, [id])
    if (!before) return { ok: false, error: 'Zone not found' }
    await query(
      `UPDATE "ShippingZone" SET name = $1, states = $2, countries = $3, active = $4, "updatedAt" = NOW() WHERE id = $5`,
      [data.name, data.states, data.countries ?? null, data.active ?? true, id],
    )
    await auditLog({
      actorId: user.id,
      action: 'shipping_zone.update',
      entityType: 'ShippingZone',
      entityId: id,
      before: { name: before.name, active: before.active },
      after: { name: data.name, active: data.active },
      description: `Updated shipping zone "${data.name}"`,
    })
    revalidatePath('/admin/shipping')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminDeleteShippingZone(id: string) {
  const user = await requireStaffWithPermission('shipping.manage')
  try {
    const zone = await queryOne<any>(`SELECT name FROM "ShippingZone" WHERE id = $1`, [id])
    if (!zone) return { ok: false, error: 'Zone not found' }
    await query(`DELETE FROM "ShippingZone" WHERE id = $1`, [id])
    await auditLog({
      actorId: user.id,
      action: 'shipping_zone.delete',
      entityType: 'ShippingZone',
      entityId: id,
      before: zone,
      description: `Deleted shipping zone "${zone.name}"`,
    })
    revalidatePath('/admin/shipping')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

const shippingMethodSchema = z.object({
  zoneId: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  carrier: z.string().optional(),
  baseCost: z.coerce.number().min(0),
  perKgCost: z.coerce.number().optional(),
  perItemCost: z.coerce.number().optional(),
  freeThreshold: z.coerce.number().optional(),
  estimatedDaysMin: z.coerce.number().int().optional(),
  estimatedDaysMax: z.coerce.number().int().optional(),
  active: z.coerce.boolean().optional(),
})

export async function adminCreateShippingMethod(input: Record<string, any>) {
  const user = await requireStaffWithPermission('shipping.manage')
  const parsed = shippingMethodSchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' }
  const data = parsed.data
  try {
    const newId = crypto.randomUUID()
    const created = await queryOne<any>(
      `INSERT INTO "ShippingMethod" (id, "zoneId", name, description, carrier, "baseCost", "perKgCost", "perItemCost", "freeThreshold", "estimatedDaysMin", "estimatedDaysMax", active, "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW(), NOW())
       RETURNING id, name, "baseCost"`,
      [
        newId,
        data.zoneId,
        data.name,
        data.description ?? null,
        data.carrier ?? null,
        data.baseCost,
        data.perKgCost ?? 0,
        data.perItemCost ?? 0,
        data.freeThreshold ?? null,
        data.estimatedDaysMin ?? null,
        data.estimatedDaysMax ?? null,
        data.active ?? true,
      ],
    )
    await auditLog({
      actorId: user.id,
      action: 'shipping_method.create',
      entityType: 'ShippingMethod',
      entityId: created.id,
      after: { name: created.name, baseCost: num(created.baseCost) },
      description: `Created shipping method "${created.name}" (₦${num(created.baseCost)})`,
    })
    revalidatePath('/admin/shipping')
    return { ok: true, id: created.id }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminUpdateShippingMethod(id: string, input: Record<string, any>) {
  const user = await requireStaffWithPermission('shipping.manage')
  const parsed = shippingMethodSchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' }
  const data = parsed.data
  try {
    const before = await queryOne<any>(`SELECT * FROM "ShippingMethod" WHERE id = $1`, [id])
    if (!before) return { ok: false, error: 'Method not found' }
    await query(
      `UPDATE "ShippingMethod" SET name = $1, description = $2, carrier = $3, "baseCost" = $4, "perKgCost" = $5, "perItemCost" = $6, "freeThreshold" = $7, "estimatedDaysMin" = $8, "estimatedDaysMax" = $9, active = $10, "updatedAt" = NOW() WHERE id = $11`,
      [
        data.name,
        data.description ?? null,
        data.carrier ?? null,
        data.baseCost,
        data.perKgCost ?? 0,
        data.perItemCost ?? 0,
        data.freeThreshold ?? null,
        data.estimatedDaysMin ?? null,
        data.estimatedDaysMax ?? null,
        data.active ?? true,
        id,
      ],
    )
    await auditLog({
      actorId: user.id,
      action: 'shipping_method.update',
      entityType: 'ShippingMethod',
      entityId: id,
      description: `Updated shipping method "${data.name}"`,
    })
    revalidatePath('/admin/shipping')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminDeleteShippingMethod(id: string) {
  const user = await requireStaffWithPermission('shipping.manage')
  try {
    const m = await queryOne<any>(`SELECT name FROM "ShippingMethod" WHERE id = $1`, [id])
    if (!m) return { ok: false, error: 'Method not found' }
    await query(`DELETE FROM "ShippingMethod" WHERE id = $1`, [id])
    await auditLog({
      actorId: user.id,
      action: 'shipping_method.delete',
      entityType: 'ShippingMethod',
      entityId: id,
      description: `Deleted shipping method "${m.name}"`,
    })
    revalidatePath('/admin/shipping')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

// ============================================================
// CAMPAIGNS (Marketing)
// ============================================================

const campaignSchema = z.object({
  name: z.string().min(2),
  description: z.string().optional(),
  type: z.enum(['PROMOTION', 'FLASH_SALE', 'FEATURED', 'SEASONAL']),
  active: z.coerce.boolean().optional(),
  startsAt: z.string(),
  endsAt: z.string(),
  discountType: z.enum(['PERCENTAGE', 'FIXED', 'FREE_SHIPPING']),
  discountValue: z.coerce.number().min(0),
  appliesToProducts: z.string().optional(),
  appliesToCategories: z.string().optional(),
  audienceTags: z.string().optional(),
  usageLimit: z.coerce.number().int().optional(),
  productIds: z.array(z.string()).optional(),
})

export async function adminCreateCampaign(input: Record<string, any>) {
  const user = await requireStaffWithPermission('campaign.manage')
  const parsed = campaignSchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' }
  const data = parsed.data
  try {
    const newId = crypto.randomUUID()
    const created = await queryOne<any>(
      `INSERT INTO "Campaign" (id, name, description, type, active, "startsAt", "endsAt", "discountType", "discountValue", "appliesToProducts", "appliesToCategories", "audienceTags", "usageLimit", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW(), NOW())
       RETURNING id, name, type, "discountValue"`,
      [
        newId,
        data.name,
        data.description ?? null,
        data.type,
        data.active ?? true,
        new Date(data.startsAt),
        new Date(data.endsAt),
        data.discountType,
        data.discountValue,
        data.appliesToProducts ?? null,
        data.appliesToCategories ?? null,
        data.audienceTags ?? null,
        data.usageLimit ?? null,
      ],
    )
    // Nested create of CampaignProduct rows
    if (data.productIds?.length) {
      for (let i = 0; i < data.productIds.length; i++) {
        await query(
          `INSERT INTO "CampaignProduct" (id, "campaignId", "productId", "displayOrder") VALUES ($1, $2, $3, $4)`,
          [crypto.randomUUID(), created.id, data.productIds[i], i],
        )
      }
    }
    await auditLog({
      actorId: user.id,
      action: 'campaign.create',
      entityType: 'Campaign',
      entityId: created.id,
      after: { name: created.name, type: created.type, discountValue: num(created.discountValue) },
      description: `Created ${data.type} campaign "${data.name}" (${data.discountType} ${data.discountValue})`,
    })
    revalidatePath('/admin/marketing')
    return { ok: true, id: created.id }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminUpdateCampaign(id: string, input: Record<string, any>) {
  const user = await requireStaffWithPermission('campaign.manage')
  const parsed = campaignSchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' }
  const data = parsed.data
  try {
    const before = await queryOne<any>(`SELECT * FROM "Campaign" WHERE id = $1`, [id])
    if (!before) return { ok: false, error: 'Campaign not found' }
    await query(
      `UPDATE "Campaign" SET name = $1, description = $2, type = $3, active = $4, "startsAt" = $5, "endsAt" = $6, "discountType" = $7, "discountValue" = $8, "appliesToProducts" = $9, "appliesToCategories" = $10, "audienceTags" = $11, "usageLimit" = $12, "updatedAt" = NOW() WHERE id = $13`,
      [
        data.name,
        data.description ?? null,
        data.type,
        data.active ?? true,
        new Date(data.startsAt),
        new Date(data.endsAt),
        data.discountType,
        data.discountValue,
        data.appliesToProducts ?? null,
        data.appliesToCategories ?? null,
        data.audienceTags ?? null,
        data.usageLimit ?? null,
        id,
      ],
    )
    // Sync products: delete existing then insert fresh
    await query(`DELETE FROM "CampaignProduct" WHERE "campaignId" = $1`, [id])
    if (data.productIds?.length) {
      for (let i = 0; i < data.productIds.length; i++) {
        await query(
          `INSERT INTO "CampaignProduct" (id, "campaignId", "productId", "displayOrder") VALUES ($1, $2, $3, $4)`,
          [crypto.randomUUID(), id, data.productIds[i], i],
        )
      }
    }
    await auditLog({
      actorId: user.id,
      action: 'campaign.update',
      entityType: 'Campaign',
      entityId: id,
      description: `Updated campaign "${data.name}"`,
    })
    revalidatePath('/admin/marketing')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminDeleteCampaign(id: string) {
  const user = await requireStaffWithPermission('campaign.manage')
  try {
    const c = await queryOne<any>(`SELECT name, type FROM "Campaign" WHERE id = $1`, [id])
    if (!c) return { ok: false, error: 'Campaign not found' }
    // Delete child rows explicitly — the live DB's FK (created by raw SQL,
    // not prisma migrate) lacks ON DELETE CASCADE, so deleting a campaign
    // that has products otherwise fails on the constraint.
    await query(`DELETE FROM "CampaignProduct" WHERE "campaignId" = $1`, [id])
    await query(`DELETE FROM "Campaign" WHERE id = $1`, [id])
    await auditLog({
      actorId: user.id,
      action: 'campaign.delete',
      entityType: 'Campaign',
      entityId: id,
      before: c,
      description: `Deleted ${c.type} campaign "${c.name}"`,
    })
    revalidatePath('/admin/marketing')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

// ============================================================
// BANNERS (CMS) + FAQs
// ============================================================

const bannerSchema = z.object({
  title: z.string().min(1),
  subtitle: z.string().optional(),
  image: z.string().optional().nullable(),
  ctaText: z.string().optional(),
  ctaHref: z.string().optional(),
  active: z.coerce.boolean().optional(),
  order: z.coerce.number().int().optional(),
  startsAt: z.string().optional().nullable(),
  endsAt: z.string().optional().nullable(),
})

export async function adminCreateBanner(input: Record<string, any>) {
  const user = await requireStaffWithPermission('banner.manage')
  const parsed = bannerSchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' }
  const data = parsed.data
  try {
    const newId = crypto.randomUUID()
    const created = await queryOne<any>(
      `INSERT INTO "PromotionalBanner" (id, title, subtitle, image, "ctaText", "ctaHref", active, "order", "startsAt", "endsAt", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW(), NOW())
       RETURNING id, title`,
      [
        newId,
        data.title,
        data.subtitle ?? null,
        data.image ?? null,
        data.ctaText ?? null,
        data.ctaHref ?? null,
        data.active ?? true,
        data.order ?? 0,
        data.startsAt ? new Date(data.startsAt) : null,
        data.endsAt ? new Date(data.endsAt) : null,
      ],
    )
    await auditLog({
      actorId: user.id,
      action: 'banner.create',
      entityType: 'PromotionalBanner',
      entityId: created.id,
      description: `Created banner "${created.title}"`,
    })
    invalidateReadCache()
    revalidatePath('/admin/banners')
    return { ok: true, id: created.id }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminUpdateBanner(id: string, input: Record<string, any>) {
  const user = await requireStaffWithPermission('banner.manage')
  const parsed = bannerSchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' }
  const data = parsed.data
  try {
    const before = await queryOne<any>(`SELECT * FROM "PromotionalBanner" WHERE id = $1`, [id])
    if (!before) return { ok: false, error: 'Banner not found' }
    await query(
      `UPDATE "PromotionalBanner" SET title = $1, subtitle = $2, image = $3, "ctaText" = $4, "ctaHref" = $5, active = $6, "order" = $7, "startsAt" = $8, "endsAt" = $9, "updatedAt" = NOW() WHERE id = $10`,
      [
        data.title,
        data.subtitle ?? null,
        data.image ?? null,
        data.ctaText ?? null,
        data.ctaHref ?? null,
        data.active ?? true,
        data.order ?? 0,
        data.startsAt ? new Date(data.startsAt) : null,
        data.endsAt ? new Date(data.endsAt) : null,
        id,
      ],
    )
    await auditLog({
      actorId: user.id,
      action: 'banner.update',
      entityType: 'PromotionalBanner',
      entityId: id,
      description: `Updated banner "${data.title}"`,
    })
    invalidateReadCache()
    revalidatePath('/admin/banners')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminDeleteBanner(id: string) {
  const user = await requireStaffWithPermission('banner.manage')
  try {
    const b = await queryOne<any>(`SELECT title FROM "PromotionalBanner" WHERE id = $1`, [id])
    if (!b) return { ok: false, error: 'Banner not found' }
    await query(`DELETE FROM "PromotionalBanner" WHERE id = $1`, [id])
    await auditLog({
      actorId: user.id,
      action: 'banner.delete',
      entityType: 'PromotionalBanner',
      entityId: id,
      description: `Deleted banner "${b.title}"`,
    })
    invalidateReadCache()
    revalidatePath('/admin/banners')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

const faqSchema = z.object({
  question: z.string().min(5),
  answer: z.string().min(5),
  category: z.string().default('General'),
  order: z.coerce.number().int().optional(),
  published: z.coerce.boolean().optional(),
})

export async function adminCreateFaq(input: Record<string, any>) {
  const user = await requireStaffWithPermission('faq.manage')
  const parsed = faqSchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' }
  const data = parsed.data
  try {
    const newId = crypto.randomUUID()
    const created = await queryOne<any>(
      `INSERT INTO "FAQ" (id, question, answer, category, "order", published, "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
       RETURNING id`,
      [newId, data.question, data.answer, data.category, data.order ?? 0, data.published ?? true],
    )
    await auditLog({
      actorId: user.id,
      action: 'faq.create',
      entityType: 'FAQ',
      entityId: created.id,
      description: `Created FAQ "${data.question.slice(0, 50)}…"`,
    })
    invalidateReadCache()
    revalidatePath('/admin/faqs')
    return { ok: true, id: created.id }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminUpdateFaq(id: string, input: Record<string, any>) {
  const user = await requireStaffWithPermission('faq.manage')
  const parsed = faqSchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' }
  const data = parsed.data
  try {
    await query(
      `UPDATE "FAQ" SET question = $1, answer = $2, category = $3, "order" = $4, published = $5, "updatedAt" = NOW() WHERE id = $6`,
      [data.question, data.answer, data.category, data.order ?? 0, data.published ?? true, id],
    )
    await auditLog({
      actorId: user.id,
      action: 'faq.update',
      entityType: 'FAQ',
      entityId: id,
      description: `Updated FAQ`,
    })
    invalidateReadCache()
    revalidatePath('/admin/faqs')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminDeleteFaq(id: string) {
  const user = await requireStaffWithPermission('faq.manage')
  try {
    await query(`DELETE FROM "FAQ" WHERE id = $1`, [id])
    await auditLog({
      actorId: user.id,
      action: 'faq.delete',
      entityType: 'FAQ',
      entityId: id,
      description: `Deleted FAQ`,
    })
    invalidateReadCache()
    revalidatePath('/admin/faqs')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

// ============================================================
// NOTIFICATIONS
// ============================================================

export async function adminMarkNotificationRead(id: string) {
  await requireStaff()
  try {
    await query(`UPDATE "Notification" SET read = true WHERE id = $1`, [id])
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminMarkAllNotificationsRead() {
  const user = await requireStaff()
  try {
    await query(`UPDATE "Notification" SET read = true WHERE "recipientId" = $1 AND read = false`, [user.id])
    revalidatePath('/admin/notifications')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminDeleteNotification(id: string) {
  await requireStaff()
  try {
    await query(`DELETE FROM "Notification" WHERE id = $1`, [id])
    revalidatePath('/admin/notifications')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

/**
 * Create notifications for all staff members with notification.view permission.
 * Used by other actions (e.g. when order created, inventory low, etc.)
 */
async function createSystemNotifications(input: {
  type: any
  title: string
  body?: string
  link?: string
  metadata?: any
}) {
  try {
    // Notify all staff (any non-CUSTOMER user) — they all have notification.view
    const staff = await query<any>(`SELECT id FROM "User" WHERE role <> 'CUSTOMER' AND active = true`)
    if (staff.length === 0) return
    for (const s of staff) {
      await query(
        `INSERT INTO "Notification" (id, "recipientId", type, title, body, link, read, metadata, "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $6, false, $7, NOW(), NOW())`,
        [
          crypto.randomUUID(),
          s.id,
          input.type,
          input.title,
          input.body ?? null,
          input.link ?? null,
          input.metadata ? JSON.stringify(input.metadata) : null,
        ],
      )
    }
  } catch (e) {
    console.error('[createSystemNotifications] failed:', e)
  }
}

// ============================================================
// STAFF MANAGEMENT
// ============================================================

const staffSchema = z.object({
  name: z.string().min(1),
  email: z.string().email(),
  password: z.string().min(8),
  role: z.enum(['ADMIN', 'MANAGER', 'SALES', 'INVENTORY_MANAGER', 'CUSTOMER_SUPPORT', 'CONTENT_MANAGER']),
  phone: z.string().optional(),
  jobTitle: z.string().optional(),
  department: z.string().optional(),
})

export async function adminCreateStaff(input: Record<string, any>) {
  const user = await requireSuperAdmin()
  const parsed = staffSchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' }
  const data = parsed.data
  try {
    // Check for existing email
    const existing = await queryOne<any>(`SELECT id FROM "User" WHERE email = $1`, [data.email.toLowerCase()])
    if (existing) return { ok: false, error: 'A user with that email already exists' }

    const bcrypt = await import('bcryptjs')
    const passwordHash = await bcrypt.hash(data.password, 10)
    const newId = crypto.randomUUID()
    const created = await queryOne<any>(
      `INSERT INTO "User" (id, email, name, "passwordHash", role, phone, "jobTitle", department, active, "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, NOW(), NOW())
       RETURNING id, name, email, role`,
      [newId, data.email.toLowerCase(), data.name, passwordHash, data.role, data.phone ?? null, data.jobTitle ?? null, data.department ?? null],
    )
    await auditLog({
      actorId: user.id,
      action: 'staff.create',
      entityType: 'User',
      entityId: created.id,
      after: { name: created.name, email: created.email, role: created.role },
      description: `Created staff account "${created.name}" (${created.email}) with role ${created.role}`,
    })
    revalidatePath('/admin/staff')
    return { ok: true, id: created.id }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminUpdateStaff(id: string, input: Record<string, any>) {
  const user = await requireSuperAdmin()
  try {
    const before = await queryOne<any>(`SELECT name, role, active, email FROM "User" WHERE id = $1`, [id])
    if (!before) return { ok: false, error: 'Staff not found' }

    const data: any = {
      name: input.name,
      role: input.role,
      phone: input.phone,
      jobTitle: input.jobTitle,
      department: input.department,
      active: input.active,
    }
    // If password provided, hash it
    if (input.password && input.password.length >= 8) {
      const bcrypt = await import('bcryptjs')
      data.passwordHash = await bcrypt.hash(input.password, 10)
    }
    const keys = Object.keys(data)
    const setParts = keys.map((k, i) => `"${k}" = $${i + 1}`)
    const params = keys.map((k) => data[k])
    setParts.push(`"updatedAt" = NOW()`)
    params.push(id)
    await query(`UPDATE "User" SET ${setParts.join(', ')} WHERE id = $${params.length}`, params)
    await auditLog({
      actorId: user.id,
      action: 'staff.update',
      entityType: 'User',
      entityId: id,
      before: { name: before.name, role: before.role, active: before.active },
      after: { name: input.name, role: input.role, active: input.active },
      description: `Updated staff "${input.name}" (${input.email ?? before.email})`,
    })
    revalidatePath('/admin/staff')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminDeleteStaff(id: string) {
  const user = await requireSuperAdmin()
  try {
    if (id === user.id) return { ok: false, error: 'You cannot delete yourself' }
    const s = await queryOne<any>(`SELECT name, email, role FROM "User" WHERE id = $1`, [id])
    if (!s) return { ok: false, error: 'Staff not found' }
    // Disable rather than hard delete to preserve audit history
    await query(`UPDATE "User" SET active = false, role = 'CUSTOMER', "updatedAt" = NOW() WHERE id = $1`, [id])
    await auditLog({
      actorId: user.id,
      action: 'staff.disable',
      entityType: 'User',
      entityId: id,
      before: s,
      description: `Disabled staff account "${s.name}" (${s.email})`,
    })
    revalidatePath('/admin/staff')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminInviteStaff(input: Record<string, any>) {
  const user = await requireSuperAdmin()
  try {
    const token = randomUUID()
    const expiresAt = new Date()
    expiresAt.setDate(expiresAt.getDate() + 7)
    const newId = crypto.randomUUID()
    const invite = await queryOne<any>(
      `INSERT INTO "StaffInvite" (id, email, role, token, "invitedById", "expiresAt", "createdAt")
       VALUES ($1, $2, $3, $4, $5, $6, NOW())
       RETURNING id`,
      [newId, input.email.toLowerCase(), input.role, token, user.id, expiresAt],
    )
    await auditLog({
      actorId: user.id,
      action: 'staff.invite',
      entityType: 'StaffInvite',
      entityId: invite.id,
      after: { email: input.email, role: input.role },
      description: `Invited ${input.email} as ${input.role}`,
    })
    return { ok: true, token, expiresAt: expiresAt.toISOString() }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

// ============================================================
// CUSTOMER MANAGEMENT
// ============================================================

export async function adminUpdateCustomer(id: string, input: Record<string, any>) {
  const user = await requireStaffWithPermission('customer.update')
  try {
    const before = await queryOne<any>(`SELECT name, email, phone, tags FROM "User" WHERE id = $1`, [id])
    if (!before) return { ok: false, error: 'Customer not found' }
    await query(
      `UPDATE "User" SET name = $1, phone = $2, "whatsappNumber" = $3, tags = $4, notes = $5, "updatedAt" = NOW() WHERE id = $6`,
      [
        input.name,
        input.phone ?? null,
        input.whatsappNumber ?? null,
        input.tags ?? null,
        input.notes ?? null,
        id,
      ],
    )
    await auditLog({
      actorId: user.id,
      action: 'customer.update',
      entityType: 'User',
      entityId: id,
      before: { name: before.name, phone: before.phone, tags: before.tags },
      after: { name: input.name, phone: input.phone, tags: input.tags },
      description: `Updated customer "${input.name}" (${before.email})`,
    })
    revalidatePath(`/admin/customers/${id}`)
    revalidatePath('/admin/customers')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminToggleCustomerActive(id: string) {
  const user = await requireStaffWithPermission('customer.disable')
  try {
    const before = await queryOne<any>(`SELECT name, email, active FROM "User" WHERE id = $1`, [id])
    if (!before) return { ok: false, error: 'Customer not found' }
    const next = !before.active
    await query(`UPDATE "User" SET active = $1, "updatedAt" = NOW() WHERE id = $2`, [next, id])
    await auditLog({
      actorId: user.id,
      action: next ? 'customer.enable' : 'customer.disable',
      entityType: 'User',
      entityId: id,
      before,
      after: { active: next },
      description: `${next ? 'Enabled' : 'Disabled'} customer "${before.name}" (${before.email})`,
    })
    revalidatePath(`/admin/customers/${id}`)
    revalidatePath('/admin/customers')
    return { ok: true, active: next }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminCreateCustomerNote(customerId: string, body: string, pinned: boolean = false) {
  const user = await requireStaffWithPermission('customer.note')
  try {
    const newId = crypto.randomUUID()
    const note = await queryOne<any>(
      `INSERT INTO "CustomerNote" (id, "customerId", "authorId", body, pinned, "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
       RETURNING id`,
      [newId, customerId, user.id, body, pinned],
    )
    await auditLog({
      actorId: user.id,
      action: 'customer.note',
      entityType: 'CustomerNote',
      entityId: note.id,
      after: { customerId, body: body.slice(0, 80) },
      description: `Added note to customer`,
    })
    revalidatePath(`/admin/customers/${customerId}`)
    return { ok: true, id: note.id }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminDeleteCustomerNote(id: string) {
  await requireStaffWithPermission('customer.note')
  try {
    const note = await queryOne<any>(`SELECT "customerId" FROM "CustomerNote" WHERE id = $1`, [id])
    if (!note) return { ok: false, error: 'Note not found' }
    await query(`DELETE FROM "CustomerNote" WHERE id = $1`, [id])
    revalidatePath(`/admin/customers/${note.customerId}`)
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

// ============================================================
// BULK OPERATIONS — PRODUCTS
// ============================================================

export async function adminBulkProductAction(
  action: 'publish' | 'unpublish' | 'archive' | 'delete' | 'feature' | 'unfeature',
  productIds: string[],
) {
  const user = await requireStaffWithPermission(
    action === 'delete' ? 'product.delete' : 'product.publish',
  )
  try {
    let updated = 0
    const updateData: any = {}
    switch (action) {
      case 'publish': updateData.published = true; break
      case 'unpublish': updateData.published = false; break
      case 'feature': updateData.featured = true; break
      case 'unfeature': updateData.featured = false; break
      case 'archive':
        updateData.status = 'ARCHIVED'
        updateData.published = false
        break
    }

    if (action === 'delete') {
      // Batch delete
      const r = await query<any>(`DELETE FROM "Product" WHERE id = ANY($1::text[]) RETURNING id`, [productIds])
      updated = r.length
    } else {
      const setParts: string[] = []
      const params: any[] = []
      let idx = 1
      if (updateData.published !== undefined) {
        setParts.push(`published = $${idx++}`)
        params.push(updateData.published)
      }
      if (updateData.featured !== undefined) {
        setParts.push(`featured = $${idx++}`)
        params.push(updateData.featured)
      }
      if (updateData.status !== undefined) {
        setParts.push(`status = $${idx++}`)
        params.push(updateData.status)
      }
      setParts.push(`"updatedAt" = NOW()`)
      params.push(productIds)
      const r = await query<any>(
        `UPDATE "Product" SET ${setParts.join(', ')} WHERE id = ANY($${idx}::text[]) RETURNING id`,
        params,
      )
      updated = r.length
    }

    await auditLog({
      actorId: user.id,
      action: `product.bulk_${action}`,
      entityType: 'Product',
      after: { ids: productIds, count: updated, action },
      description: `Bulk ${action} on ${updated} product(s)`,
    })
    revalidatePath('/admin/products')
    revalidatePath('/shop')
    return { ok: true, count: updated }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

// ============================================================
// ORDER — additional actions (add tracking, internal notes)
// ============================================================

export async function adminUpdateOrderTracking(
  orderId: string,
  tracking: { trackingNumber?: string; trackingUrl?: string; carrier?: string; internalNote?: string },
) {
  const user = await requireStaffWithPermission('order.update_tracking')
  try {
    const before = await queryOne<any>(
      `SELECT "orderNumber", "trackingNumber", carrier, "internalNotes", email, "customerName" FROM "Order" WHERE id = $1`,
      [orderId],
    )
    if (!before) return { ok: false, error: 'Order not found' }
    const setParts: string[] = []
    const params: any[] = []
    let idx = 1
    if (tracking.trackingNumber !== undefined) { setParts.push(`"trackingNumber" = $${idx++}`); params.push(tracking.trackingNumber) }
    if (tracking.trackingUrl !== undefined) { setParts.push(`"trackingUrl" = $${idx++}`); params.push(tracking.trackingUrl) }
    if (tracking.carrier !== undefined) { setParts.push(`carrier = $${idx++}`); params.push(tracking.carrier) }
    if (tracking.internalNote !== undefined) { setParts.push(`"internalNotes" = $${idx++}`); params.push(tracking.internalNote) }
    if (setParts.length > 0) {
      setParts.push(`"updatedAt" = NOW()`)
      params.push(orderId)
      await query(`UPDATE "Order" SET ${setParts.join(', ')} WHERE id = $${idx}`, params)
    }
    await auditLog({
      actorId: user.id,
      action: 'order.update_tracking',
      entityType: 'Order',
      entityId: orderId,
      before: { trackingNumber: before.trackingNumber, carrier: before.carrier },
      after: tracking,
      description: `Updated tracking on order ${before.orderNumber}`,
    })

    // ── Shipping email: only when a NEW tracking number was set or changed
    // (editing an internal note must not email the customer) ──
    if (tracking.trackingNumber && tracking.trackingNumber !== before.trackingNumber) {
      try {
        const fullOrder = await queryOne<any>(`SELECT * FROM "Order" WHERE id = $1`, [orderId])
        if (fullOrder) {
          const items = await query<any>(`SELECT * FROM "OrderItem" WHERE "orderId" = $1`, [orderId])
          fullOrder.items = items
          const settings = await queryOne<any>(`SELECT * FROM "AdminSettings" WHERE id = 'singleton'`)
          await sendTrackingUpdate(
            fullOrder as unknown as EmailOrder,
            {
              trackingNumber: tracking.trackingNumber,
              trackingUrl: tracking.trackingUrl,
              carrier: tracking.carrier,
            },
            settings?.supportEmail ?? undefined,
          )
        }
      } catch (e: any) {
        console.error('[email] tracking update error:', e?.message)
      }
    }

    revalidatePath('/admin/orders')
    revalidatePath(`/admin/orders/${orderId}`)
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

// ============================================================
// REFUNDS — full + partial, with Paystack integration
// ============================================================

const refundSchema = z.object({
  orderId: z.string().min(1),
  amount: z.coerce.number().min(1),
  reason: z.string().min(2),
  note: z.string().optional(),
  items: z.string().optional(), // JSON array of {orderItemId, qty, amount}
})

export async function adminRefundOrder(input: Record<string, any>) {
  const user = await requireStaffWithPermission('order.refund')
  const parsed = refundSchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' }
  const data = parsed.data

  try {
    const order = await queryOne<any>(`SELECT * FROM "Order" WHERE id = $1`, [data.orderId])
    if (!order) return { ok: false, error: 'Order not found' }

    const payments = await query<any>(
      `SELECT * FROM "Payment" WHERE "orderId" = $1 AND status = 'SUCCESS'`,
      [order.id],
    )
    const refunds = await query<any>(
      `SELECT amount FROM "Refund" WHERE "orderId" = $1 AND status IN ('SUCCESS', 'PARTIAL', 'PENDING')`,
      [order.id],
    )
    order.payments = payments
    order.refunds = refunds

    const successfulPayment = order.payments[0]
    if (!successfulPayment) {
      return { ok: false, error: 'No successful payment to refund' }
    }

    // Sum already-refunded amounts
    const alreadyRefunded = order.refunds.reduce((s: number, r: any) => s + num(r.amount), 0)
    const refundableMax = num(order.total) - alreadyRefunded
    if (data.amount > refundableMax) {
      return { ok: false, error: `Cannot refund more than ${refundableMax.toFixed(2)} (total minus already-refunded)` }
    }
    if (data.amount > num(order.total)) {
      return { ok: false, error: 'Refund cannot exceed order total' }
    }

    // Generate refund reference
    const refundReference = `RFN-${order.orderNumber}-${Date.now().toString(36).toUpperCase()}`

    // Call Paystack refund API
    const { refundPaystackTransaction } = await import('@/lib/paystack/server')
    const gatewayResp = await refundPaystackTransaction({
      reference: successfulPayment.reference,
      amount: data.amount,
      merchant_note: data.reason,
    })

    if (!gatewayResp || !gatewayResp.status) {
      // Record failed refund attempt
      const failed = await queryOne<any>(
        `INSERT INTO "Refund" (id, "orderId", reference, amount, reason, note, status, "authorId", items, "rawResponse", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW(), NOW())
         RETURNING id`,
        [
          crypto.randomUUID(),
          order.id,
          refundReference,
          data.amount,
          data.reason,
          data.note ?? null,
          'FAILED',
          user.id,
          data.items ?? null,
          gatewayResp ? JSON.stringify(gatewayResp) : 'no response',
        ],
      )
      await auditLog({
        actorId: user.id,
        action: 'order.refund_failed',
        entityType: 'Refund',
        entityId: failed.id,
        after: { amount: data.amount, reason: data.reason },
        description: `Refund attempt on order ${order.orderNumber} FAILED (₦${data.amount})`,
      })
      await createSystemNotifications({
        type: 'REFUND_FAILED',
        title: `Refund failed on order ${order.orderNumber}`,
        body: `Refund of ₦${data.amount} failed. Reason: ${data.reason}`,
        link: `/admin/orders/${order.id}`,
      })
      return { ok: false, error: gatewayResp?.message ?? 'Paystack refund failed' }
    }

    // Refund succeeded — record + update order + update inventory if full refund
    const isFull = data.amount + alreadyRefunded >= num(order.total)
    const refundStatus = gatewayResp.data.status === 'processed' ? 'SUCCESS' : 'PENDING'
    const refundRecord = await queryOne<any>(
      `INSERT INTO "Refund" (id, "orderId", reference, amount, reason, note, status, "authorId", "gatewayReference", "rawResponse", "processedAt", items, "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW(), NOW())
       RETURNING id, status`,
      [
        crypto.randomUUID(),
        order.id,
        refundReference,
        data.amount,
        data.reason,
        data.note ?? null,
        refundStatus,
        user.id,
        gatewayResp.data.refund_reference ?? null,
        JSON.stringify(gatewayResp),
        gatewayResp.data.status === 'processed' ? new Date() : null,
        data.items ?? null,
      ],
    )

    // Update order status + payment status, add a status history entry
    const newStatus = isFull ? 'REFUNDED' : 'PARTIALLY_REFUNDED'
    const newPaymentStatus = isFull ? 'REFUNDED' : 'PARTIALLY_REFUNDED'
    await query(
      `UPDATE "Order" SET status = $1, "paymentStatus" = $2, "updatedAt" = NOW() WHERE id = $3`,
      [newStatus, newPaymentStatus, order.id],
    )
    await query(
      `INSERT INTO "OrderStatusHistory" (id, "orderId", status, note, "createdAt")
       VALUES ($1, $2, $3, $4, NOW())`,
      [crypto.randomUUID(), order.id, newStatus, `Refund of ₦${data.amount} (${data.reason})`],
    )

    // If full refund, restore stock on all order items
    if (isFull) {
      const orderItems = await query<any>(`SELECT * FROM "OrderItem" WHERE "orderId" = $1`, [order.id])
      for (const item of orderItems) {
        if (item.variantId) {
          const variant = await queryOne<any>(
            `UPDATE "ProductVariant" SET stock = stock + $1, "updatedAt" = NOW() WHERE id = $2
             RETURNING id, "productId", stock, size`,
            [num(item.quantity), item.variantId],
          )
          if (variant) {
            const newStock = num(variant.stock)
            const prevStock = newStock - num(item.quantity)
            await query(
              `INSERT INTO "InventoryAdjustment" (id, "productId", "variantId", "previousQty", "newQty", difference, reason, reference, "authorId", "createdAt")
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())`,
              [
                crypto.randomUUID(),
                variant.productId,
                variant.id,
                prevStock,
                newStock,
                num(item.quantity),
                'return',
                `refund:${refundReference}`,
                user.id,
              ],
            )
          }
        }
      }
    }

    await auditLog({
      actorId: user.id,
      action: 'order.refund',
      entityType: 'Refund',
      entityId: refundRecord.id,
      after: { amount: data.amount, reason: data.reason, isFull },
      description: `Refunded ₦${data.amount} on order ${order.orderNumber} (${isFull ? 'full' : 'partial'} · ${data.reason})`,
    })

    await createSystemNotifications({
      type: 'REFUND_ISSUED',
      title: `Refund issued on order ${order.orderNumber}`,
      body: `₦${data.amount} (${isFull ? 'full' : 'partial'}) — reason: ${data.reason}`,
      link: `/admin/orders/${order.id}`,
    })

    // ── Refund confirmation email to the customer ──
    try {
      const settings = await queryOne<any>(`SELECT * FROM "AdminSettings" WHERE id = 'singleton'`)
      await sendRefundConfirmation(
        order as unknown as EmailOrder,
        { amount: data.amount, reason: data.reason, full: isFull },
        settings?.supportEmail ?? undefined,
      )
    } catch (e: any) {
      console.error('[email] refund confirmation error:', e?.message)
    }

    revalidatePath('/admin/orders')
    revalidatePath(`/admin/orders/${order.id}`)
    revalidatePath(`/admin/orders?status=REFUNDED`)
    return { ok: true, refundId: refundRecord.id, status: refundRecord.status }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

// ============================================================
// SERVICES — admin actions for service enquiries
// ============================================================

export async function adminUpdateServiceEnquiryStatus(id: string, status: string, internalNotes?: string) {
  const user = await requireStaffWithPermission('service.enquiry.manage')
  try {
    const enquiry = await queryOne<any>(`SELECT "enquiryNumber" FROM "ServiceEnquiry" WHERE id = $1`, [id])
    if (!enquiry) return { ok: false, error: 'Enquiry not found' }

    await query(
      `UPDATE "ServiceEnquiry" SET status = $1, ${internalNotes !== undefined ? '"internalNotes" = $2, ' : ''}"updatedAt" = NOW() WHERE id = ${internalNotes !== undefined ? '$3' : '$2'}`,
      internalNotes !== undefined ? [status, internalNotes, id] : [status, id],
    )
    await auditLog({
      actorId: user.id,
      action: 'service_enquiry.update_status',
      entityType: 'ServiceEnquiry',
      entityId: id,
      description: `Updated enquiry ${enquiry.enquiryNumber} → ${status}`,
    })
    revalidatePath('/admin/services/enquiries')
    revalidatePath(`/admin/services/enquiries/${id}`)
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminAssignServiceEnquiry(id: string, assignedToId: string | null) {
  const user = await requireStaffWithPermission('service.enquiry.manage')
  try {
    const enquiry = await queryOne<any>(`SELECT "enquiryNumber" FROM "ServiceEnquiry" WHERE id = $1`, [id])
    if (!enquiry) return { ok: false, error: 'Enquiry not found' }
    await query(
      `UPDATE "ServiceEnquiry" SET "assignedToId" = $1, "updatedAt" = NOW() WHERE id = $2`,
      [assignedToId, id],
    )
    await auditLog({
      actorId: user.id,
      action: 'service_enquiry.assign',
      entityType: 'ServiceEnquiry',
      entityId: id,
      description: `Assigned enquiry ${enquiry.enquiryNumber} → ${assignedToId ?? 'unassigned'}`,
    })
    revalidatePath('/admin/services/enquiries')
    revalidatePath(`/admin/services/enquiries/${id}`)
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminDeleteServiceEnquiry(id: string) {
  const user = await requireStaffWithPermission('service.enquiry.manage')
  try {
    const enquiry = await queryOne<any>(`SELECT "enquiryNumber" FROM "ServiceEnquiry" WHERE id = $1`, [id])
    if (!enquiry) return { ok: false, error: 'Enquiry not found' }
    await query(`DELETE FROM "ServiceEnquiry" WHERE id = $1`, [id])
    await auditLog({
      actorId: user.id,
      action: 'service_enquiry.delete',
      entityType: 'ServiceEnquiry',
      entityId: id,
      description: `Deleted enquiry ${enquiry.enquiryNumber}`,
    })
    revalidatePath('/admin/services/enquiries')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

// ============================================================
// EMAIL — order-notification diagnostics + test send
// ============================================================

/**
 * Read-only snapshot of the email configuration on THIS deployment:
 * is the provider configured, what from-address is in use, where do
 * new-order alerts go, and which base URL do email links point at.
 * Never reveals secret values (only booleans / addresses).
 */
export async function adminEmailDiagnostics() {
  await requireStaffWithPermission('settings.manage')
  try {
    const settings = await queryOne<any>(
      `SELECT "supportEmail" FROM "AdminSettings" WHERE id = 'singleton'`,
    )
    const { emailDiagnostics } = await import('@/lib/email')
    const diag = await emailDiagnostics(settings?.supportEmail ?? null)
    return { ok: true, diagnostics: diag }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

/**
 * Send a real test email through the same pipeline used for order
 * confirmations — proves end-to-end delivery from this deployment.
 */
export async function adminSendTestEmail(to: string) {
  const user = await requireStaffWithPermission('settings.manage')
  try {
    const target = String(to || '').trim()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(target)) {
      return { ok: false, error: 'Enter a valid email address.' }
    }
    const { sendTestEmail } = await import('@/lib/email')
    const result = await sendTestEmail(target)
    await auditLog({
      actorId: user.id,
      action: 'settings.email_test',
      entityType: 'AdminSettings',
      entityId: 'singleton',
      after: { to: target, ok: result.ok, error: result.error ?? null },
      description: `Test email to ${target}: ${result.ok ? 'sent' : `failed (${result.error})`}`,
    })
    if (!result.ok) {
      return { ok: false, error: result.error ?? 'Send failed — check the provider configuration.' }
    }
    return { ok: true, id: result.id ?? null }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}
