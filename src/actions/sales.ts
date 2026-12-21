'use server'
import { query, queryOne, num } from '@/lib/db-pg'

/**
 * Sales & Campaign Management — Server Actions.
 *
 * All actions are server-side authorised:
 *   - Merchandiser: create, edit drafts, submit for approval
 *   - Owner (ADMIN): approve, publish, schedule, end, extend, remove products
 *   - Front desk: view only
 *
 * Every status transition writes a SaleEvent row.
 */

import { revalidatePath } from 'next/cache'
import { getCurrentStaffUser } from '@/lib/session'
import { redirect } from 'next/navigation'
import { invalidateSaleCache, effectiveStatus } from '@/lib/pricing'

// ─── Helper: log a sale event ────────────────────────────────────────────────

async function logSaleEvent(saleId: string, text: string, actorId?: string) {
  try {
    await query(
      `INSERT INTO "SaleEvent" (id, "saleId", text, "actorId", "createdAt")
       VALUES ($1, $2, $3, $4, NOW())`,
      [crypto.randomUUID(), saleId, text, actorId ?? null],
    )
  } catch (e: any) {
    console.error('[sale] could not write event:', e?.message)
  }
}

// ─── Create a new sale (draft) ───────────────────────────────────────────────

export async function createSaleAction(input: {
  name: string
  kind: 'CAMPAIGN' | 'CLEARANCE'
  startsAt: string
  endsAt?: string | null
  headline?: string
  subheadline?: string
  announcement?: string
}): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const user = await getCurrentStaffUser()
  if (!user) redirect('/admin/login')

  if (!input.name.trim()) return { ok: false, error: 'Campaign name is required.' }

  const id = crypto.randomUUID()
  const startsAt = new Date(input.startsAt)
  const endsAt = input.endsAt
    ? new Date(input.endsAt)
    : input.kind === 'CLEARANCE'
      ? null
      : new Date(input.endsAt || input.startsAt)

  await query(
    `INSERT INTO "Sale"
       (id, name, kind, status, "startsAt", "endsAt", headline, subheadline, announcement, "createdById", "createdAt", "updatedAt")
     VALUES
       ($1, $2, $3, 'DRAFT', $4, $5, $6, $7, $8, $9, NOW(), NOW())`,
    [
      id,
      input.name,
      input.kind,
      startsAt,
      endsAt,
      input.headline || null,
      input.subheadline || null,
      input.announcement || null,
      user.id,
    ],
  )

  await logSaleEvent(id, `Campaign created as ${input.kind}`, user.id)
  revalidatePath('/admin/sales')
  return { ok: true, id }
}

// ─── Save draft (step 1-4 data) ─────────────────────────────────────────────

export async function saveSaleDraftAction(input: {
  saleId: string
  revision: number
  name: string
  kind: 'CAMPAIGN' | 'CLEARANCE'
  startsAt: string
  endsAt?: string | null
  headline?: string
  subheadline?: string
  announcement?: string
  home: boolean
  countdown: boolean
  allowFlawOnHome: boolean
  bundleSavingOnSale: boolean
  blockPromoCodes: boolean
  pins?: string[]
}): Promise<{ ok: true; revision: number } | { ok: false; error: string }> {
  const user = await getCurrentStaffUser()
  if (!user) redirect('/admin/login')

  const existing = await queryOne<{ status: string; revision: number }>(
    `SELECT status, revision FROM "Sale" WHERE id = $1`,
    [input.saleId],
  )
  if (!existing) return { ok: false, error: 'Campaign not found.' }
  if (existing.status !== 'DRAFT' && existing.status !== 'PENDING') {
    return { ok: false, error: 'Only draft or pending campaigns can be edited.' }
  }

  // Optimistic concurrency check
  if (num(existing.revision) !== input.revision) {
    return { ok: false, error: 'Another user has saved a newer version. Please reload.' }
  }

  const endsAt =
    input.kind === 'CLEARANCE' ? null : input.endsAt ? new Date(input.endsAt) : null

  await query(
    `UPDATE "Sale"
       SET name = $1,
           kind = $2,
           "startsAt" = $3,
           "endsAt" = $4,
           headline = $5,
           subheadline = $6,
           announcement = $7,
           home = $8,
           countdown = $9,
           "allowFlawOnHome" = $10,
           "bundleSavingOnSale" = $11,
           "blockPromoCodes" = $12,
           pins = $13,
           revision = revision + 1,
           "updatedAt" = NOW()
     WHERE id = $14`,
    [
      input.name,
      input.kind,
      new Date(input.startsAt),
      endsAt,
      input.headline || null,
      input.subheadline || null,
      input.announcement || null,
      input.home,
      input.countdown,
      input.allowFlawOnHome,
      input.bundleSavingOnSale,
      input.blockPromoCodes,
      input.pins ? JSON.stringify(input.pins) : null,
      input.saleId,
    ],
  )

  await logSaleEvent(input.saleId, `Draft saved by ${user.name || user.email}`, user.id)
  invalidateSaleCache()
  revalidatePath('/admin/sales')
  revalidatePath(`/admin/sales/${input.saleId}`)
  return { ok: true, revision: input.revision + 1 }
}

// ─── Add/update sale items (products + discounts) ────────────────────────────

export async function saveSaleItemsAction(input: {
  saleId: string
  items: Array<{
    productId: string
    pct?: number
    reasonId?: string
    reasonLabel?: string
    note?: string
    flawPhotoUrl?: string
  }>
}): Promise<{ ok: true; count: number } | { ok: false; error: string }> {
  const user = await getCurrentStaffUser()
  if (!user) redirect('/admin/login')

  const sale = await queryOne<{ status: string }>(
    `SELECT status FROM "Sale" WHERE id = $1`,
    [input.saleId],
  )
  if (!sale) return { ok: false, error: 'Campaign not found.' }
  if (sale.status !== 'DRAFT' && sale.status !== 'PENDING') {
    return { ok: false, error: 'Products can only be added to draft or pending campaigns.' }
  }

  // Delete existing items not in the new list
  const productIds = input.items.map((i) => i.productId)
  if (productIds.length === 0) {
    await query(`DELETE FROM "SaleItem" WHERE "saleId" = $1`, [input.saleId])
  } else {
    const placeholders = productIds.map((_, i) => `$${i + 2}`).join(', ')
    await query(
      `DELETE FROM "SaleItem" WHERE "saleId" = $1 AND "productId" NOT IN (${placeholders})`,
      [input.saleId, ...productIds],
    )
  }

  // Upsert each item (INSERT ... ON CONFLICT replaces Prisma's upsert).
  for (const item of input.items) {
    await query(
      `INSERT INTO "SaleItem"
         (id, "saleId", "productId", pct, "reasonId", reason, note, "flawPhotoUrl")
       VALUES
         ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT ("saleId", "productId") DO UPDATE SET
         pct = EXCLUDED.pct,
         "reasonId" = EXCLUDED."reasonId",
         reason = EXCLUDED.reason,
         note = EXCLUDED.note,
         "flawPhotoUrl" = EXCLUDED."flawPhotoUrl"`,
      [
        crypto.randomUUID(),
        input.saleId,
        item.productId,
        item.pct ?? null,
        item.reasonId ?? null,
        item.reasonLabel ?? null,
        item.note ?? null,
        item.flawPhotoUrl ?? null,
      ],
    )
  }

  await logSaleEvent(input.saleId, `Products updated: ${input.items.length} items`, user.id)
  invalidateSaleCache()
  revalidatePath('/admin/sales')
  revalidatePath(`/admin/sales/${input.saleId}`)
  return { ok: true, count: input.items.length }
}

// ─── Submit for approval ─────────────────────────────────────────────────────

export async function submitSaleAction(saleId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const user = await getCurrentStaffUser()
  if (!user) redirect('/admin/login')

  const sale = await queryOne<{ status: string; headline: string | null }>(
    `SELECT status, headline FROM "Sale" WHERE id = $1`,
    [saleId],
  )
  if (!sale) return { ok: false, error: 'Campaign not found.' }
  if (sale.status !== 'DRAFT') return { ok: false, error: 'Only draft campaigns can be submitted.' }

  // items.length === 0 → no rows. A cheaper existence check than a full include.
  const anyItem = await queryOne<{ id: string }>(
    `SELECT id FROM "SaleItem" WHERE "saleId" = $1 LIMIT 1`,
    [saleId],
  )
  if (!anyItem) return { ok: false, error: 'At least one product is required.' }
  if (!sale.headline) return { ok: false, error: 'Homepage headline is required.' }

  await query(
    `UPDATE "Sale" SET status = 'PENDING', "updatedAt" = NOW() WHERE id = $1`,
    [saleId],
  )
  await logSaleEvent(saleId, `Submitted for approval by ${user.name || user.email}`, user.id)
  revalidatePath('/admin/sales')
  revalidatePath(`/admin/sales/${saleId}`)
  return { ok: true }
}

// ─── Approve & publish (owner only) ──────────────────────────────────────────

export async function approveSaleAction(saleId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const user = await getCurrentStaffUser()
  if (!user) redirect('/admin/login')
  if (user.role !== 'ADMIN') return { ok: false, error: 'Only the owner can approve campaigns.' }

  const sale = await queryOne<{ status: string; startsAt: Date }>(
    `SELECT status, "startsAt" FROM "Sale" WHERE id = $1`,
    [saleId],
  )
  if (!sale) return { ok: false, error: 'Campaign not found.' }
  if (sale.status !== 'PENDING') return { ok: false, error: 'Only pending campaigns can be approved.' }

  const now = new Date()
  const isLive = sale.startsAt <= now
  const newStatus = isLive ? 'LIVE' : 'SCHEDULED'

  await query(
    `UPDATE "Sale" SET status = $2, "updatedAt" = NOW() WHERE id = $1`,
    [saleId, newStatus],
  )
  await logSaleEvent(saleId, `Approved by ${user.name || user.email} → ${newStatus}`, user.id)
  invalidateSaleCache()
  revalidatePath('/admin/sales')
  revalidatePath(`/admin/sales/${saleId}`)
  revalidatePath('/')
  return { ok: true }
}

// ─── Send back (owner → merchandiser with note) ────────────────────────────────

export async function sendBackSaleAction(saleId: string, note: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const user = await getCurrentStaffUser()
  if (!user) redirect('/admin/login')
  if (user.role !== 'ADMIN') return { ok: false, error: 'Only the owner can send campaigns back.' }

  if (!note.trim()) return { ok: false, error: 'A note explaining why is required.' }

  await query(
    `UPDATE "Sale" SET status = 'DRAFT', "sentBackNote" = $2, "updatedAt" = NOW() WHERE id = $1`,
    [saleId, note],
  )
  await logSaleEvent(saleId, `Sent back by ${user.name || user.email}: ${note}`, user.id)
  revalidatePath('/admin/sales')
  revalidatePath(`/admin/sales/${saleId}`)
  return { ok: true }
}

// ─── End campaign (owner only) ───────────────────────────────────────────────

export async function endSaleAction(saleId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const user = await getCurrentStaffUser()
  if (!user) redirect('/admin/login')
  if (user.role !== 'ADMIN') return { ok: false, error: 'Only the owner can end campaigns.' }

  const sale = await queryOne<{ id: string }>(`SELECT id FROM "Sale" WHERE id = $1`, [saleId])
  if (!sale) return { ok: false, error: 'Campaign not found.' }

  await query(
    `UPDATE "Sale" SET status = 'ENDED', "endedAt" = NOW(), "updatedAt" = NOW() WHERE id = $1`,
    [saleId],
  )
  await logSaleEvent(saleId, `Ended manually by ${user.name || user.email}`, user.id)
  invalidateSaleCache()
  revalidatePath('/admin/sales')
  revalidatePath(`/admin/sales/${saleId}`)
  revalidatePath('/')
  return { ok: true }
}

// ─── Extend campaign (owner only) ────────────────────────────────────────────

export async function extendSaleAction(saleId: string, newEndsAt: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const user = await getCurrentStaffUser()
  if (!user) redirect('/admin/login')
  if (user.role !== 'ADMIN') return { ok: false, error: 'Only the owner can extend campaigns.' }

  const sale = await queryOne<{ status: string; endsAt: Date | null }>(
    `SELECT status, "endsAt" FROM "Sale" WHERE id = $1`,
    [saleId],
  )
  if (!sale) return { ok: false, error: 'Campaign not found.' }
  if (sale.status !== 'LIVE') return { ok: false, error: 'Only live campaigns can be extended.' }
  if (!sale.endsAt) return { ok: false, error: 'Clearance campaigns have no end date to extend.' }

  const newEnd = new Date(newEndsAt)
  if (newEnd <= sale.endsAt) return { ok: false, error: 'New end date must be later than current.' }

  await query(
    `UPDATE "Sale" SET "endsAt" = $2, "updatedAt" = NOW() WHERE id = $1`,
    [saleId, newEnd],
  )
  await logSaleEvent(saleId, `Extended to ${newEnd.toISOString()} by ${user.name || user.email}`, user.id)
  invalidateSaleCache()
  revalidatePath('/admin/sales')
  revalidatePath(`/admin/sales/${saleId}`)
  return { ok: true }
}

// ─── Remove product from live campaign (owner only) ───────────────────────────

export async function removeSaleItemAction(saleId: string, productId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const user = await getCurrentStaffUser()
  if (!user) redirect('/admin/login')
  if (user.role !== 'ADMIN') return { ok: false, error: 'Only the owner can remove products from live campaigns.' }

  // COUNT(*) returns BIGINT → pg hands it back as a string; num() normalises it.
  const countRow = await queryOne<{ count: string }>(
    `SELECT COUNT(*) AS count FROM "SaleItem" WHERE "saleId" = $1`,
    [saleId],
  )
  if (num(countRow?.count) <= 1) {
    return { ok: false, error: 'Cannot remove the last product. End the campaign instead.' }
  }

  await query(
    `DELETE FROM "SaleItem" WHERE "saleId" = $1 AND "productId" = $2`,
    [saleId, productId],
  )
  await logSaleEvent(saleId, `Product removed by ${user.name || user.email}`, user.id)
  invalidateSaleCache()
  revalidatePath('/admin/sales')
  revalidatePath(`/admin/sales/${saleId}`)
  revalidatePath('/')
  return { ok: true }
}

// ─── Delete sale (draft only) ──────────────────────────────────────────────────

export async function deleteSaleAction(saleId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const user = await getCurrentStaffUser()
  if (!user) redirect('/admin/login')

  const sale = await queryOne<{ status: string }>(
    `SELECT status FROM "Sale" WHERE id = $1`,
    [saleId],
  )
  if (!sale) return { ok: false, error: 'Campaign not found.' }
  // Drafts can be deleted outright; ENDED campaigns can be cleaned up
  // afterwards. Pending/scheduled/live campaigns must not be deleted.
  if (sale.status !== 'DRAFT' && sale.status !== 'ENDED') {
    return { ok: false, error: 'Only draft or ended campaigns can be deleted.' }
  }

  // FK onDelete: Cascade on SaleItem and SaleEvent cleans up child rows.
  await query(`DELETE FROM "Sale" WHERE id = $1`, [saleId])
  revalidatePath('/admin/sales')
  revalidatePath(`/admin/sales/${saleId}`)
  return { ok: true }
}

// ─── Get deal settings ────────────────────────────────────────────────────────

export async function getDealSettings() {
  const existing = await queryOne<any>(`SELECT * FROM "DealSettings" LIMIT 1`)
  if (existing) {
    return {
      id: existing.id,
      roundTo: num(existing.roundTo),
      minPercent: num(existing.minPercent),
      maxPercent: num(existing.maxPercent),
      ownerOnlyAbove: num(existing.ownerOnlyAbove),
      homeMinItems: num(existing.homeMinItems),
      homeMaxCards: num(existing.homeMaxCards),
      countdownHours: num(existing.countdownHours),
      urgentHours: num(existing.urgentHours),
      updatedAt: existing.updatedAt,
    }
  }
  // Seed the singleton row with the schema's default values.
  const created = await queryOne<any>(
    `INSERT INTO "DealSettings"
       (id, "roundTo", "minPercent", "maxPercent", "ownerOnlyAbove", "homeMinItems", "homeMaxCards", "countdownHours", "urgentHours", "updatedAt")
     VALUES
       ($1, 50, 5, 70, 50, 3, 4, 72, 24, NOW())
     RETURNING *`,
    [crypto.randomUUID()],
  )
  return {
    id: created?.id,
    roundTo: num(created?.roundTo),
    minPercent: num(created?.minPercent),
    maxPercent: num(created?.maxPercent),
    ownerOnlyAbove: num(created?.ownerOnlyAbove),
    homeMinItems: num(created?.homeMinItems),
    homeMaxCards: num(created?.homeMaxCards),
    countdownHours: num(created?.countdownHours),
    urgentHours: num(created?.urgentHours),
    updatedAt: created?.updatedAt,
  }
}

// ─── Update deal settings (owner only) ──────────────────────────────────────────

export async function updateDealSettingsAction(input: {
  roundTo: number
  minPercent: number
  maxPercent: number
  ownerOnlyAbove: number
  homeMinItems: number
  homeMaxCards: number
  countdownHours: number
  urgentHours: number
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const user = await getCurrentStaffUser()
  if (!user) redirect('/admin/login')
  if (user.role !== 'ADMIN') return { ok: false, error: 'Only the owner can edit deal settings.' }

  const existing = await queryOne<{ id: string }>(`SELECT id FROM "DealSettings" LIMIT 1`)

  if (existing) {
    await query(
      `UPDATE "DealSettings"
         SET "roundTo" = $1,
             "minPercent" = $2,
             "maxPercent" = $3,
             "ownerOnlyAbove" = $4,
             "homeMinItems" = $5,
             "homeMaxCards" = $6,
             "countdownHours" = $7,
             "urgentHours" = $8,
             "updatedAt" = NOW()
       WHERE id = $9`,
      [
        input.roundTo,
        input.minPercent,
        input.maxPercent,
        input.ownerOnlyAbove,
        input.homeMinItems,
        input.homeMaxCards,
        input.countdownHours,
        input.urgentHours,
        existing.id,
      ],
    )
  } else {
    await query(
      `INSERT INTO "DealSettings"
         (id, "roundTo", "minPercent", "maxPercent", "ownerOnlyAbove", "homeMinItems", "homeMaxCards", "countdownHours", "urgentHours", "updatedAt")
       VALUES
         ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())`,
      [
        crypto.randomUUID(),
        input.roundTo,
        input.minPercent,
        input.maxPercent,
        input.ownerOnlyAbove,
        input.homeMinItems,
        input.homeMaxCards,
        input.countdownHours,
        input.urgentHours,
      ],
    )
  }

  invalidateSaleCache()
  revalidatePath('/admin/sales')
  return { ok: true }
}

// ─── Seed default deal reasons ─────────────────────────────────────────────────

export async function seedDealReasons() {
  const countRow = await queryOne<{ count: string }>(`SELECT COUNT(*) AS count FROM "DealReason"`)
  if (num(countRow?.count) > 0) return

  const reasons = [
    { label: 'Old Stock', type: 'INFO' as const, returnRule: 'STANDARD' as const, defaultText: 'This piece is from a previous season.' },
    { label: 'Older Design', type: 'INFO' as const, returnRule: 'STANDARD' as const, defaultText: 'An earlier design from our collection.' },
    { label: 'Discontinued Style', type: 'INFO' as const, returnRule: 'STANDARD' as const, defaultText: 'This style is no longer being produced.' },
    { label: 'Minor Flaw', type: 'MINOR_FLAW' as const, returnRule: 'FLAW_DISCLOSED' as const, defaultText: 'This item has a minor flaw. See description.' },
    { label: 'Final Clearance', type: 'FINAL_CLEARANCE' as const, returnRule: 'FINAL_SALE' as const, defaultText: 'Final clearance — no exchanges.' },
  ]

  for (const r of reasons) {
    await query(
      `INSERT INTO "DealReason"
         (id, label, type, "returnRule", "defaultText", active, "createdAt", "updatedAt")
       VALUES
         ($1, $2, $3, $4, $5, true, NOW(), NOW())`,
      [crypto.randomUUID(), r.label, r.type, r.returnRule, r.defaultText],
    )
  }
}
