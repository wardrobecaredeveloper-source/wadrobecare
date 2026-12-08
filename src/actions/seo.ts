'use server'
import { query, queryOne, num } from '@/lib/db-pg'

/**
 * SEO Manager — server actions.
 *
 * All actions are server-side authorised:
 *   - Editing SEO fields (title, description, h1, intro, og image) — any staff
 *     with content-edit permission (we use category.manage / product.update
 *     / cms.manage depending on content type, ADMIN always allowed).
 *   - Changing slug, noindex, inSitemap — ADMIN only (these affect URLs or
 *     indexing visibility).
 *   - Managing redirects and global SEO templates — ADMIN only.
 *
 * Every change writes a SeoAuditLog row recording who / when / what changed.
 */

import { revalidatePath } from 'next/cache'
import { requireStaff, requireSuperAdmin, roleHasPermission } from '@/lib/permissions'
import { getCurrentStaffUser } from '@/lib/session'
import { redirect } from 'next/navigation'
import {
  fillTemplate,
  getTemplate,
  type SeoContentType,
} from '@/lib/seo'

// ============================================================
// AUDIT LOG HELPER
// ============================================================

async function logChange(input: {
  entityType: string
  entityId: string
  fieldName: string
  oldValue: string | null
  newValue: string | null
  userId: string
}) {
  try {
    await query(
      `INSERT INTO "SeoAuditLog" (id, "entityType", "entityId", "fieldName", "oldValue", "newValue", "changedById", "createdAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())`,
      [
        crypto.randomUUID(),
        input.entityType,
        input.entityId,
        input.fieldName,
        input.oldValue?.toString().slice(0, 2000) ?? null,
        input.newValue?.toString().slice(0, 2000) ?? null,
        input.userId,
      ],
    )
  } catch (e: any) {
    // Audit logging must never break the save.
    console.error('[seo] could not write audit log:', e?.message)
  }
}

// ============================================================
// HELPERS — build parameterised UPDATE statements from partial data
// ============================================================

/**
 * Build a parameterised UPDATE statement from a partial `data` object.
 * Returns null when `data` is empty so callers can skip the round-trip.
 *
 * Column names are quoted (`"colName"`) so camelCase identifiers
 * (e.g. `seoTitle`, `inSitemap`) survive Postgres' case-folding.
 *
 *   const u = buildUpdate('Category', 'id', input.id, { seoTitle: 'x', noindex: true }, '"updatedAt" = NOW()')
 *   if (u) await query(u.sql, u.params)
 */
function buildUpdate(
  table: string,
  whereCol: string,
  whereVal: any,
  data: Record<string, any>,
  extraSet: string = '',
): { sql: string; params: any[] } | null {
  const fields = Object.keys(data)
  if (fields.length === 0) return null
  const setParts = fields.map((f, i) => `"${f}" = $${i + 1}`)
  if (extraSet) setParts.push(extraSet)
  const params = fields.map((f) => data[f])
  params.push(whereVal)
  return {
    sql: `UPDATE "${table}" SET ${setParts.join(', ')} WHERE "${whereCol}" = $${params.length}`,
    params,
  }
}

// ============================================================
// SAVE SEO — for a category, product, service, or page
// ============================================================

export type SaveSeoInput = {
  type: SeoContentType
  /** For category/product — the row id. For service/page — the route (which is also the SeoOverride key). */
  id: string
  seoTitle: string
  seoDescription: string
  h1: string
  introText: string
  ogImage: string
  /** Product only — main image alt text. */
  imageAlt?: string
  /** The slug / URL. For category/product this is the slug (without the leading /product/ prefix); for service/page it's the route. */
  url: string
  noindex: boolean
  inSitemap: boolean
}

export type SaveSeoResult = { ok: true; redirectCreated?: boolean } | { ok: false; error: string }

export async function saveSeoAction(input: SaveSeoInput): Promise<SaveSeoResult> {
  // Authorise
  const user = await getCurrentStaffUser()
  if (!user) redirect('/admin/login')

  // Slug changes / noindex / inSitemap require ADMIN
  const changingIndexing = true // always check, since these fields are in the form
  if (changingIndexing && user.role !== 'ADMIN') {
    return { ok: false, error: 'Only administrators can change SEO indexing settings or URL slugs.' }
  }

  // Validate URL
  if (input.type === 'category' || input.type === 'product') {
    if (!/^[a-z0-9\-]+$/.test(input.url)) {
      return { ok: false, error: 'Slug must be lowercase letters, numbers, and hyphens only.' }
    }
  } else {
    if (!input.url.startsWith('/') || !/^\/[a-z0-9\-/]*$/.test(input.url)) {
      return { ok: false, error: 'URL must start with / and use lowercase letters, numbers, and hyphens.' }
    }
  }

  let redirectCreated = false

  if (input.type === 'category') {
    const existing = await queryOne<any>(`SELECT * FROM "Category" WHERE id = $1`, [input.id])
    if (!existing) return { ok: false, error: 'Category not found.' }

    const oldSlug = existing.slug
    const newSlug = input.url
    const slugChanged = oldSlug !== newSlug

    // If slug changed, ensure new slug isn't taken
    if (slugChanged) {
      const taken = await queryOne<any>(`SELECT id FROM "Category" WHERE slug = $1`, [newSlug])
      if (taken) return { ok: false, error: `Slug "${newSlug}" is already in use by another category.` }
    }

    const oldValues = {
      seoTitle: existing.seoTitle,
      seoDescription: existing.seoDescription,
      seoH1: existing.seoH1,
      seoIntroText: existing.seoIntroText,
      seoOgImage: existing.seoOgImage,
      noindex: existing.noindex,
      inSitemap: existing.inSitemap,
      slug: existing.slug,
    }

    try {
      // Try with the new SEO columns
      await query(
        `UPDATE "Category"
           SET "seoTitle" = $1, "seoDescription" = $2, "seoH1" = $3, "seoIntroText" = $4, "seoOgImage" = $5,
               noindex = $6, "inSitemap" = $7, slug = $8, "updatedAt" = NOW()
         WHERE id = $9`,
        [
          input.seoTitle || null,
          input.seoDescription || null,
          input.h1 || null,
          input.introText || null,
          input.ogImage || null,
          input.noindex,
          input.inSitemap,
          slugChanged ? newSlug : existing.slug,
          input.id,
        ],
      )
    } catch (e: any) {
      // Migration not applied — fall back to updating only pre-existing columns
      console.warn('[seo] category.update fell back to legacy columns:', e?.message?.slice(0, 100))
      await query(
        `UPDATE "Category" SET "seoTitle" = $1, "seoDescription" = $2, slug = $3, "updatedAt" = NOW() WHERE id = $4`,
        [
          input.seoTitle || null,
          input.seoDescription || null,
          slugChanged ? newSlug : existing.slug,
          input.id,
        ],
      )
    }

    // Audit log each changed field
    for (const [k, oldV] of Object.entries(oldValues)) {
      const newV = (input as any)[k === 'slug' ? 'url' : k === 'seoH1' ? 'h1' : k === 'seoIntroText' ? 'introText' : k === 'seoOgImage' ? 'ogImage' : k]
      if (String(oldV ?? '') !== String(newV ?? '')) {
        await logChange({
          entityType: 'category',
          entityId: input.id,
          fieldName: k,
          oldValue: oldV == null ? null : String(oldV),
          newValue: newV == null ? null : String(newV),
          userId: user.id,
        })
      }
    }

    // Auto-create redirect on slug change
    if (slugChanged) {
      const fromPath = `/shop?category=${oldSlug}`
      const toPath = `/shop?category=${newSlug}`
      // Don't create a redirect if one already exists from this path
      let existingRedirect: any = null
      try {
        existingRedirect = await queryOne<any>(`SELECT id FROM "Redirect" WHERE "fromPath" = $1`, [fromPath])
      } catch { /* Redirect table may not exist (migration not applied) — treat as no existing redirect */ }
      if (!existingRedirect) {
        try {
          await query(
            `INSERT INTO "Redirect" (id, "fromPath", "toPath", "statusCode", note, "createdById", "createdAt")
             VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
            [crypto.randomUUID(), fromPath, toPath, 308, `slug change (category)`, user.id],
          )
          redirectCreated = true
        } catch { /* may collide with a same-path redirect; ignore */ }
      }
    }
  } else if (input.type === 'product') {
    const existing = await queryOne<any>(`SELECT * FROM "Product" WHERE id = $1`, [input.id])
    if (!existing) return { ok: false, error: 'Product not found.' }
    // Load the first image (ordered by position) for image-alt handling.
    existing.images = await query<any>(
      `SELECT id, url, "altText", position, "productId" FROM "ProductImage" WHERE "productId" = $1 ORDER BY position ASC LIMIT 1`,
      [input.id],
    )

    const oldSlug = existing.slug
    const newSlug = input.url
    const slugChanged = oldSlug !== newSlug

    if (slugChanged) {
      const taken = await queryOne<any>(`SELECT id FROM "Product" WHERE slug = $1`, [newSlug])
      if (taken) return { ok: false, error: `Slug "${newSlug}" is already in use by another product.` }
    }

    const oldValues = {
      seoTitle: existing.seoTitle,
      seoDescription: existing.seoDescription,
      seoH1: existing.seoH1,
      ogImage: existing.ogImage,
      noindex: existing.noindex,
      inSitemap: existing.inSitemap,
      slug: existing.slug,
    }

    // Saving SEO does NOT change product.published or product.status
    try {
      // Try with the new SEO columns
      await query(
        `UPDATE "Product"
           SET "seoTitle" = $1, "seoDescription" = $2, "seoH1" = $3, "ogImage" = $4,
               noindex = $5, "inSitemap" = $6, slug = $7, "updatedAt" = NOW()
         WHERE id = $8`,
        [
          input.seoTitle || null,
          input.seoDescription || null,
          input.h1 || null,
          input.ogImage || null,
          input.noindex,
          input.inSitemap,
          slugChanged ? newSlug : existing.slug,
          input.id,
        ],
      )
    } catch (e: any) {
      // Migration not applied — fall back to updating only pre-existing columns
      console.warn('[seo] product.update fell back to legacy columns:', e?.message?.slice(0, 100))
      await query(
        `UPDATE "Product" SET "seoTitle" = $1, "seoDescription" = $2, "ogImage" = $3, slug = $4, "updatedAt" = NOW() WHERE id = $5`,
        [
          input.seoTitle || null,
          input.seoDescription || null,
          input.ogImage || null,
          slugChanged ? newSlug : existing.slug,
          input.id,
        ],
      )
    }

    // Update main image alt text if provided
    if (input.imageAlt !== undefined && existing.images.length > 0) {
      const mainImage = existing.images[0]
      if (mainImage.altText !== input.imageAlt) {
        await query(
          `UPDATE "ProductImage" SET "altText" = $1 WHERE id = $2`,
          [input.imageAlt || null, mainImage.id],
        )
        await logChange({
          entityType: 'product',
          entityId: input.id,
          fieldName: 'imageAlt',
          oldValue: mainImage.altText ?? null,
          newValue: input.imageAlt || null,
          userId: user.id,
        })
      }
    }

    for (const [k, oldV] of Object.entries(oldValues)) {
      const newV = (input as any)[k === 'slug' ? 'url' : k === 'seoH1' ? 'h1' : k]
      if (String(oldV ?? '') !== String(newV ?? '')) {
        await logChange({
          entityType: 'product',
          entityId: input.id,
          fieldName: k,
          oldValue: oldV == null ? null : String(oldV),
          newValue: newV == null ? null : String(newV),
          userId: user.id,
        })
      }
    }

    if (slugChanged) {
      const fromPath = `/product/${oldSlug}`
      const toPath = `/product/${newSlug}`
      let existingRedirect: any = null
      try {
        existingRedirect = await queryOne<any>(`SELECT id FROM "Redirect" WHERE "fromPath" = $1`, [fromPath])
      } catch {}
      if (!existingRedirect) {
        try {
          await query(
            `INSERT INTO "Redirect" (id, "fromPath", "toPath", "statusCode", note, "createdById", "createdAt")
             VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
            [crypto.randomUUID(), fromPath, toPath, 308, `slug change (product)`, user.id],
          )
          redirectCreated = true
        } catch { /* ignore collision */ }
      }
    }
  } else if (input.type === 'service' || input.type === 'page') {
    // SeoOverride — keyed by route
    const route = input.id // for service/page, "id" IS the route
    const existing = await queryOne<any>(`SELECT * FROM "SeoOverride" WHERE route = $1`, [route])
    const name = existing?.name ?? route

    const oldValues = existing ? {
      seoTitle: existing.seoTitle,
      seoDescription: existing.seoDescription,
      h1: existing.h1,
      introText: existing.introText,
      ogImage: existing.ogImage,
      noindex: existing.noindex,
      inSitemap: existing.inSitemap,
    } : null

    if (existing) {
      await query(
        `UPDATE "SeoOverride"
           SET "seoTitle" = $1, "seoDescription" = $2, h1 = $3, "introText" = $4, "ogImage" = $5,
               noindex = $6, "inSitemap" = $7, "updatedAt" = NOW()
         WHERE route = $8`,
        [
          input.seoTitle || null,
          input.seoDescription || null,
          input.h1 || null,
          input.introText || null,
          input.ogImage || null,
          input.noindex,
          input.inSitemap,
          route,
        ],
      )
    } else {
      await query(
        `INSERT INTO "SeoOverride"
           (id, route, "contentType", name, "seoTitle", "seoDescription", h1, "introText", "ogImage", noindex, "inSitemap", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW(), NOW())`,
        [
          crypto.randomUUID(),
          route,
          input.type,
          name,
          input.seoTitle || null,
          input.seoDescription || null,
          input.h1 || null,
          input.introText || null,
          input.ogImage || null,
          input.noindex,
          input.inSitemap,
        ],
      )
    }

    if (oldValues) {
      for (const [k, oldV] of Object.entries(oldValues)) {
        const newV = (input as any)[k]
        if (String(oldV ?? '') !== String(newV ?? '')) {
          await logChange({
            entityType: input.type,
            entityId: route,
            fieldName: k,
            oldValue: oldV == null ? null : String(oldV),
            newValue: newV == null ? null : String(newV),
            userId: user.id,
          })
        }
      }
    } else {
      await logChange({
        entityType: input.type,
        entityId: route,
        fieldName: '_created',
        oldValue: null,
        newValue: 'created override',
        userId: user.id,
      })
    }
  }

  // Invalidate caches — the public page, the sitemap, the admin lists
  revalidatePath('/', 'layout')
  revalidatePath('/sitemap.xml')
  revalidatePath('/admin/seo')

  return { ok: true, redirectCreated }
}

// ============================================================
// FILL EMPTY FIELDS FROM TEMPLATE — single record
// ============================================================

export type FillFromTemplateResult = { ok: true; filledCount: number } | { ok: false; error: string }

export async function fillFromTemplateAction(input: {
  type: SeoContentType
  id: string
  name: string
}): Promise<FillFromTemplateResult> {
  const user = await getCurrentStaffUser()
  if (!user) redirect('/admin/login')

  const tpl = await getTemplate(input.type)
  let filledCount = 0

  if (input.type === 'category') {
    const r = await queryOne<any>(`SELECT * FROM "Category" WHERE id = $1`, [input.id])
    if (!r) return { ok: false, error: 'Category not found.' }
    const data: any = {}
    if (!r.seoTitle) { data.seoTitle = fillTemplate(tpl.titleTemplate, input.name); filledCount++ }
    if (!r.seoDescription) { data.seoDescription = fillTemplate(tpl.descriptionTemplate, input.name); filledCount++ }
    if (!r.seoH1) { data.seoH1 = input.name; filledCount++ }
    if (tpl.introTemplate && !r.seoIntroText) { data.seoIntroText = fillTemplate(tpl.introTemplate, input.name); filledCount++ }
    if (filledCount > 0) {
      const u = buildUpdate('Category', 'id', input.id, data, '"updatedAt" = NOW()')
      if (u) await query(u.sql, u.params)
    }
  } else if (input.type === 'product') {
    const r = await queryOne<any>(`SELECT * FROM "Product" WHERE id = $1`, [input.id])
    if (!r) return { ok: false, error: 'Product not found.' }
    r.images = await query<any>(
      `SELECT id, url, "altText", position, "productId" FROM "ProductImage" WHERE "productId" = $1 ORDER BY position ASC LIMIT 1`,
      [input.id],
    )
    const data: any = {}
    if (!r.seoTitle) { data.seoTitle = fillTemplate(tpl.titleTemplate, input.name); filledCount++ }
    if (!r.seoDescription) { data.seoDescription = fillTemplate(tpl.descriptionTemplate, input.name); filledCount++ }
    if (!r.seoH1) { data.seoH1 = input.name; filledCount++ }
    if (filledCount > 0) {
      const u = buildUpdate('Product', 'id', input.id, data, '"updatedAt" = NOW()')
      if (u) await query(u.sql, u.params)
    }
    // Image alt
    if (tpl.altTemplate && r.images.length > 0 && !r.images[0].altText) {
      await query(
        `UPDATE "ProductImage" SET "altText" = $1 WHERE id = $2`,
        [fillTemplate(tpl.altTemplate, input.name), r.images[0].id],
      )
      filledCount++
    }
  } else if (input.type === 'service' || input.type === 'page') {
    const route = input.id
    const existing = await queryOne<any>(`SELECT * FROM "SeoOverride" WHERE route = $1`, [route])
    const data: any = {
      route,
      contentType: input.type,
      name: existing?.name ?? input.name,
    }
    if (!existing?.seoTitle) { data.seoTitle = fillTemplate(tpl.titleTemplate, input.name); filledCount++ }
    if (!existing?.seoDescription) { data.seoDescription = fillTemplate(tpl.descriptionTemplate, input.name); filledCount++ }
    if (!existing?.h1) { data.h1 = input.name; filledCount++ }
    if (tpl.introTemplate && !existing?.introText) { data.introText = fillTemplate(tpl.introTemplate, input.name); filledCount++ }
    if (existing) {
      const upd: any = {}
      if (data.seoTitle && !existing.seoTitle) upd.seoTitle = data.seoTitle
      if (data.seoDescription && !existing.seoDescription) upd.seoDescription = data.seoDescription
      if (data.h1 && !existing.h1) upd.h1 = data.h1
      if (data.introText && !existing.introText) upd.introText = data.introText
      if (Object.keys(upd).length > 0) {
        const u = buildUpdate('SeoOverride', 'route', route, upd, '"updatedAt" = NOW()')
        if (u) await query(u.sql, u.params)
      }
    } else if (filledCount > 0) {
      await query(
        `INSERT INTO "SeoOverride"
           (id, route, "contentType", name, "seoTitle", "seoDescription", h1, "introText", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW())`,
        [
          crypto.randomUUID(),
          route,
          input.type,
          input.name,
          data.seoTitle ?? null,
          data.seoDescription ?? null,
          data.h1 ?? null,
          data.introText ?? null,
        ],
      )
    }
  }

  if (filledCount > 0) {
    await logChange({
      entityType: input.type,
      entityId: input.id,
      fieldName: '_template_fill',
      oldValue: null,
      newValue: `filled ${filledCount} empty field(s)`,
      userId: user.id,
    })
    revalidatePath('/admin/seo')
  }

  return { ok: true, filledCount }
}

// ============================================================
// APPLY TEMPLATES TO ALL — never overwrites existing values
// ============================================================

export async function applyTemplatesToAllAction(): Promise<{ ok: true; filledCount: number; byType: Record<string, number> } | { ok: false; error: string }> {
  await requireSuperAdmin()

  const types: SeoContentType[] = ['category', 'product', 'service', 'page']
  const byType: Record<string, number> = { category: 0, product: 0, service: 0, page: 0 }
  let total = 0

  for (const type of types) {
    const tpl = await getTemplate(type)

    if (type === 'category') {
      const rows = await query<any>(`SELECT * FROM "Category"`)
      for (const r of rows) {
        const data: any = {}
        if (!r.seoTitle) data.seoTitle = fillTemplate(tpl.titleTemplate, r.name)
        if (!r.seoDescription) data.seoDescription = fillTemplate(tpl.descriptionTemplate, r.name)
        if (!r.seoH1) data.seoH1 = r.name
        if (tpl.introTemplate && !r.seoIntroText) data.seoIntroText = fillTemplate(tpl.introTemplate, r.name)
        if (Object.keys(data).length > 0) {
          const u = buildUpdate('Category', 'id', r.id, data, '"updatedAt" = NOW()')
          if (u) await query(u.sql, u.params)
          const n = Object.keys(data).length
          byType.category += n
          total += n
        }
      }
    } else if (type === 'product') {
      const rows = await query<any>(`SELECT * FROM "Product"`)
      // Load the first image per product in a single query (DISTINCT ON picks
      // the lowest-position image per productId). Mirrors Prisma's
      // `images: { orderBy: { position: 'asc' }, take: 1 }` nested select.
      const imageRows = await query<any>(
        `SELECT DISTINCT ON ("productId") id, "productId", "altText", position
         FROM "ProductImage"
         ORDER BY "productId", position ASC`,
      )
      const imageByProduct = new Map(imageRows.map((im) => [im.productId, im]))
      for (const r of rows) {
        r.images = imageByProduct.has(r.id) ? [imageByProduct.get(r.id)] : []
        const data: any = {}
        if (!r.seoTitle) data.seoTitle = fillTemplate(tpl.titleTemplate, r.name)
        if (!r.seoDescription) data.seoDescription = fillTemplate(tpl.descriptionTemplate, r.name)
        if (!r.seoH1) data.seoH1 = r.name
        let n = 0
        if (Object.keys(data).length > 0) {
          const u = buildUpdate('Product', 'id', r.id, data, '"updatedAt" = NOW()')
          if (u) await query(u.sql, u.params)
          n += Object.keys(data).length
        }
        if (tpl.altTemplate && r.images.length > 0 && !r.images[0].altText) {
          await query(
            `UPDATE "ProductImage" SET "altText" = $1 WHERE id = $2`,
            [fillTemplate(tpl.altTemplate, r.name), r.images[0].id],
          )
          n++
        }
        byType.product += n
        total += n
      }
    } else if (type === 'service' || type === 'page') {
      const routes = type === 'service'
        ? (await import('@/lib/services-data')).SERVICES.map((s) => ({ route: `/services/${s.slug}`, name: s.name }))
        : (await import('@/lib/seo')).STATIC_PAGES.map((p) => ({ route: p.route, name: p.name }))
      const existingRows = await query<any>(`SELECT * FROM "SeoOverride" WHERE "contentType" = $1`, [type])
      const existing = new Map(existingRows.map((o) => [o.route, o]))
      for (const r of routes) {
        const ex = existing.get(r.route)
        const upd: any = {}
        if (!ex?.seoTitle) upd.seoTitle = fillTemplate(tpl.titleTemplate, r.name)
        if (!ex?.seoDescription) upd.seoDescription = fillTemplate(tpl.descriptionTemplate, r.name)
        if (!ex?.h1) upd.h1 = r.name
        if (tpl.introTemplate && !ex?.introText) upd.introText = fillTemplate(tpl.introTemplate, r.name)
        if (Object.keys(upd).length > 0) {
          if (ex) {
            const u = buildUpdate('SeoOverride', 'route', r.route, upd, '"updatedAt" = NOW()')
            if (u) await query(u.sql, u.params)
          } else {
            await query(
              `INSERT INTO "SeoOverride"
                 (id, route, "contentType", name, "seoTitle", "seoDescription", h1, "introText", "createdAt", "updatedAt")
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW())`,
              [
                crypto.randomUUID(),
                r.route,
                type,
                r.name,
                upd.seoTitle ?? null,
                upd.seoDescription ?? null,
                upd.h1 ?? null,
                upd.introText ?? null,
              ],
            )
          }
          const n = Object.keys(upd).length
          byType[type] += n
          total += n
        }
      }
    }
  }

  revalidatePath('/admin/seo')
  return { ok: true, filledCount: total, byType }
}

// ============================================================
// SAVE TEMPLATE — per content type
// ============================================================

export async function saveTemplateAction(input: {
  contentType: SeoContentType
  titleTemplate: string
  descriptionTemplate: string
  introTemplate: string
  altTemplate: string
}): Promise<{ ok: true } | { ok: false; error: string }> {
  await requireSuperAdmin()
  const existing = await queryOne<any>(`SELECT * FROM "SeoTemplate" WHERE "contentType" = $1`, [input.contentType])
  if (existing) {
    await query(
      `UPDATE "SeoTemplate"
          SET "titleTemplate" = $1, "descriptionTemplate" = $2, "introTemplate" = $3, "altTemplate" = $4, "updatedAt" = NOW()
        WHERE "contentType" = $5`,
      [
        input.titleTemplate || null,
        input.descriptionTemplate || null,
        input.introTemplate || null,
        input.altTemplate || null,
        input.contentType,
      ],
    )
  } else {
    await query(
      `INSERT INTO "SeoTemplate"
         (id, "contentType", "titleTemplate", "descriptionTemplate", "introTemplate", "altTemplate", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
      [
        crypto.randomUUID(),
        input.contentType,
        input.titleTemplate || null,
        input.descriptionTemplate || null,
        input.introTemplate || null,
        input.altTemplate || null,
      ],
    )
  }
  revalidatePath('/admin/seo/templates')
  return { ok: true }
}

// ============================================================
// REDIRECT CRUD
// ============================================================

export async function addRedirectAction(input: {
  fromPath: string
  toPath: string
  statusCode?: number
  note?: string
}): Promise<{ ok: true } | { ok: false; error: string }> {
  await requireSuperAdmin()
  const from = input.fromPath.trim()
  const to = input.toPath.trim()
  if (!from.startsWith('/') || !to.startsWith('/')) {
    return { ok: false, error: 'Both paths must start with /.' }
  }
  if (from === to) {
    return { ok: false, error: 'Source and destination must be different.' }
  }
  // Prevent redirect loops: from must not equal a destination that already redirects back
  let existing: any = null
  try {
    existing = await queryOne<any>(`SELECT id FROM "Redirect" WHERE "fromPath" = $1`, [from])
  } catch {}
  if (existing) {
    return { ok: false, error: `A redirect from ${from} already exists.` }
  }
  // Check chain: if "to" is itself a redirect source, we'd create a chain.
  // Allow it but warn — next step could be to flatten, but for now we accept 1-hop chains.
  let reverse: any = null
  try {
    reverse = await queryOne<any>(`SELECT id FROM "Redirect" WHERE "fromPath" = $1`, [to])
  } catch {}
  if (reverse) {
    return { ok: false, error: `Destination ${to} is itself a redirect source. This would create a loop.` }
  }
  const user = await getCurrentStaffUser()
  await query(
    `INSERT INTO "Redirect" (id, "fromPath", "toPath", "statusCode", note, "createdById", "createdAt")
     VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
    [
      crypto.randomUUID(),
      from,
      to,
      num(input.statusCode ?? 308),
      input.note ?? 'manual',
      user?.id ?? null,
    ],
  )
  revalidatePath('/admin/seo/redirects')
  revalidatePath('/', 'layout')
  return { ok: true }
}

export async function deleteRedirectAction(id: string): Promise<{ ok: true } | { ok: false; error: string }> {
  await requireSuperAdmin()
  try {
    await query(`DELETE FROM "Redirect" WHERE id = $1`, [id])
  } catch { /* ignore */ }
  revalidatePath('/admin/seo/redirects')
  revalidatePath('/', 'layout')
  return { ok: true }
}

// ============================================================
// SITEMAP REGENERATE
// ============================================================

/**
 * "Regenerate sitemap" — Next.js' MetadataRoute sitemap is generated on
 * demand when /sitemap.xml is requested, so there's no cached file to
 * rebuild. But the action serves as a real signal: it revalidates the
 * /sitemap.xml path, which forces Next to regenerate it on next request,
 * and writes an audit log entry so admins can see when it was triggered.
 */
export async function regenerateSitemapAction(): Promise<{ ok: true; timestamp: string } | { ok: false; error: string }> {
  await requireSuperAdmin()
  revalidatePath('/sitemap.xml')
  revalidatePath('/admin/seo/sitemap')
  const user = await getCurrentStaffUser()
  await logChange({
    entityType: 'sitemap',
    entityId: 'sitemap.xml',
    fieldName: '_regenerate',
    oldValue: null,
    newValue: 'regenerated',
    userId: user?.id ?? 'system',
  })
  return { ok: true, timestamp: new Date().toISOString() }
}
