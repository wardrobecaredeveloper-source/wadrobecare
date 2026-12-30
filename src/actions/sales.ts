'use server'

/**
 * Sales/Deals — Server Actions (client's mockup rules, enforced server-side).
 *
 * Roles (mapped from the User.role enum):
 *   OWNER         = ADMIN            — publishes, ends, extends, adds/removes items
 *   MERCHANDISER  = MANAGER / SALES / CONTENT_MANAGER / INVENTORY_MANAGER
 *                                      — prepares, saves drafts, submits for approval
 *   FRONTDESK     = everyone else    — view only
 *
 * Rules enforced here (see src/lib/deals/ — the client's mockup logic):
 *   - Prices come from the clock: a sale's status label is display-only;
 *     effectiveStatus() + inForce() decide what is LIVE right now.
 *   - A sale cannot be sent or published while any BAD check fails
 *     (name, dates, headline, items, weight, reason, flaw note/photo,
 *     percent range, conflicts with another live/scheduled sale).
 *   - Discounts above ownerOnlyAbove (50%) can only be published by the owner.
 *   - Every action bumps `revision` (optimistic concurrency) and writes a
 *     SaleEvent row.
 */

import { revalidatePath } from 'next/cache'
import { getCurrentStaffUser } from '@/lib/session'
import { redirect } from 'next/navigation'
import { invalidateSaleCache } from '@/lib/pricing'
import { query, queryOne, num } from '@/lib/db-pg'
import {
  type Sale,
  type SaleItem,
  type SaleProduct,
  type Reason,
  type Issue,
  type DealSettings,
  DEFAULT_SETTINGS,
} from '@/lib/deals/types'
import { checkSale, blockers } from '@/lib/deals/checks'
import {
  notifyOwnersSaleSubmitted,
  notifySaleApproved,
  notifySaleSentBack,
} from '@/lib/email'
import { effectiveStatus } from '@/lib/deals/status'
import { itemPct } from '@/lib/deals/pricing'

export type SaleActionResult =
  | { ok: true; issues?: Issue[]; revision?: number }
  | { ok: false; error: string; issues?: Issue[]; code?: string }

// ─── Roles ──────────────────────────────────────────────────────────────────

type DealsRole = 'OWNER' | 'MERCHANDISER' | 'FRONTDESK'

function dealsRole(role: string | undefined | null): DealsRole {
  if (role === 'ADMIN') return 'OWNER'
  if (role && ['MANAGER', 'SALES', 'CONTENT_MANAGER', 'INVENTORY_MANAGER'].includes(role)) {
    return 'MERCHANDISER'
  }
  return 'FRONTDESK'
}

async function requireStaff(): Promise<{ user: any; role: DealsRole }> {
  const user = await getCurrentStaffUser()
  if (!user) redirect('/admin/login')
  return { user, role: dealsRole(user.role) }
}

/**
 * Addresses to email when a campaign awaits the owner's approval:
 * every active ADMIN user except the actor; if none, the store's
 * supportEmail / ADMIN_NOTIFY_EMAIL so a solo store still hears about it.
 */
async function ownerNotifyEmails(excludeUserId?: string): Promise<string[]> {
  const owners = await query<{ email: string }>(
    `SELECT email FROM "User" WHERE role = 'ADMIN' AND active = TRUE AND id <> COALESCE($1, '')`,
    [excludeUserId ?? null],
  ).catch(() => [] as { email: string }[])
  if (owners.length > 0) return owners.map((o) => o.email).filter(Boolean)
  const settings = await queryOne<{ supportEmail: string | null }>(
    `SELECT "supportEmail" FROM "AdminSettings" WHERE id = 'singleton'`,
  ).catch(() => null)
  const fallback = settings?.supportEmail || process.env.ADMIN_NOTIFY_EMAIL
  return fallback ? [fallback] : []
}

/** Email of the campaign's creator, when we can find them (never throws). */
async function creatorNotifyEmail(userId: string): Promise<string | null> {
  const row = await queryOne<{ email: string }>(
    `SELECT email FROM "User" WHERE id = $1 AND active = TRUE`,
    [userId],
  ).catch(() => null)
  return row?.email ?? null
}

// ─── Loaders (DB → the mockup's pure types) ─────────────────────────────────

function toISO(v: any): string | null {
  if (v == null) return null
  if (v instanceof Date) return v.toISOString()
  if (typeof v === 'string') return v
  return String(v)
}

function parsePins(s: string | null | undefined): string[] {
  try {
    const parsed = s ? JSON.parse(s) : []
    return Array.isArray(parsed) ? parsed.map(String) : []
  } catch {
    return []
  }
}

/** ReasonType in the deals package is INFO | FLAW | FINAL. */
function reasonType(t: any): 'INFO' | 'FLAW' | 'FINAL' {
  return t === 'MINOR_FLAW' ? 'FLAW' : t === 'FINAL_CLEARANCE' ? 'FINAL' : 'INFO'
}

async function loadReasons(): Promise<Reason[]> {
  const rows = await query<any>(`SELECT id, label, type, active FROM "DealReason"`).catch(() => [])
  return (rows ?? []).map((r) => ({
    id: r.id,
    label: r.label,
    type: reasonType(r.type),
    active: !!r.active,
  }))
}

/** Products (with variants) in the mockup's SaleProduct shape. */
async function loadSaleProducts(ids: string[]): Promise<SaleProduct[]> {
  if (ids.length === 0) return []
  const rows = await query<any>(`
    SELECT
      p.id, p.name, p."weightKg", p.price,
      c.name AS "categoryName",
      COALESCE((
        SELECT json_agg(json_build_object('size', pv.size, 'stock', pv.stock, 'price', pv.price) ORDER BY pv."createdAt")
        FROM "ProductVariant" pv WHERE pv."productId" = p.id
      ), '[]') AS variants
    FROM "Product" p
    LEFT JOIN "Category" c ON c.id = p."categoryId"
    WHERE p.id = ANY($1::text[])
  `, [ids]).catch(() => [] as any[])

  return (rows ?? []).map((p) => {
    const variants = Array.isArray(p.variants) ? p.variants : []
    const prices = variants.length > 0
      ? variants.map((v: any) => num(v.price) || num(p.price) || 0)
      : [num(p.price) || 0]
    return {
      id: p.id,
      name: p.name,
      category: p.categoryName ?? '',
      sizes: variants.length > 0 ? variants.map((v: any) => v.size ?? 'One Size') : ['One Size'],
      priceLow: Math.min(...prices),
      priceHigh: Math.max(...prices),
      ranges: variants.length > 0
        ? variants.map((v: any) => ({
            fromSize: v.size ?? 'One Size',
            toSize: v.size ?? 'One Size',
            price: num(v.price) || num(p.price) || 0,
          }))
        : [{ fromSize: 'One Size', toSize: 'One Size', price: num(p.price) || 0 }],
      stock: variants.length > 0
        ? variants.reduce((s: number, v: any) => s + num(v.stock), 0)
        : 0,
      weightG: p.weightKg ? Math.round(num(p.weightKg) * 1000) : null,
    }
  })
}

async function loadSale(id: string): Promise<Sale | null> {
  const row = await queryOne<any>(`
    SELECT s.*, COALESCE((
      SELECT json_agg(json_build_object(
        'productId', si."productId", 'pct', si.pct, 'reasonId', si."reasonId",
        'note', si.note, 'flawPhotoUrl', si."flawPhotoUrl"
      ))
      FROM "SaleItem" si WHERE si."saleId" = s.id
    ), '[]') AS items
    FROM "Sale" s WHERE s.id = $1
  `, [id])
  if (!row) return null
  const items: SaleItem[] = (Array.isArray(row.items) ? row.items : []).map((it: any) => ({
    productId: it.productId,
    pct: it.pct != null ? num(it.pct) : null,
    reasonId: it.reasonId ?? null,
    note: it.note ?? '',
    flawPhotoUrl: it.flawPhotoUrl ?? null,
  }))
  return {
    id: row.id,
    name: row.name ?? '',
    kind: row.kind === 'CLEARANCE' ? 'CLEARANCE' : 'CAMPAIGN',
    status: row.status,
    startsAt: toISO(row.startsAt),
    endsAt: toISO(row.endsAt),
    endedAt: toISO(row.endedAt),
    pct: num(row.defaultPct),
    items,
    home: !!row.home,
    pins: parsePins(row.pins),
    allowFlawOnHome: !!row.allowFlawOnHome,
    countdown: !!row.countdown,
    bundleSavingOnSale: !!row.bundleSavingOnSale,
    blockPromoCodes: !!row.blockPromoCodes,
    headline: row.headline ?? '',
    strip: row.subheadline ?? '',
    announcement: row.announcement ?? '',
    createdBy: row.createdById ?? '',
    revision: num(row.revision) || 1,
  }
}

/** Every sale except `excludeId`, with items — for conflict checks. */
async function loadOtherSales(excludeId: string): Promise<Sale[]> {
  const rows = await query<any>(`
    SELECT s.*, COALESCE((
      SELECT json_agg(json_build_object('productId', si."productId"))
      FROM "SaleItem" si WHERE si."saleId" = s.id
    ), '[]') AS items
    FROM "Sale" s WHERE s.id <> $1
  `, [excludeId]).catch(() => [] as any[])
  return (rows ?? []).map((row) => ({
    id: row.id,
    name: row.name ?? '',
    kind: row.kind === 'CLEARANCE' ? 'CLEARANCE' : 'CAMPAIGN',
    status: row.status,
    startsAt: toISO(row.startsAt),
    endsAt: toISO(row.endsAt),
    endedAt: toISO(row.endedAt),
    pct: num(row.defaultPct),
    items: (Array.isArray(row.items) ? row.items : []).map((it: any) => ({
      productId: it.productId, pct: null, reasonId: null, note: '', flawPhotoUrl: null,
    })),
    home: !!row.home,
    pins: parsePins(row.pins),
    allowFlawOnHome: !!row.allowFlawOnHome,
    countdown: !!row.countdown,
    bundleSavingOnSale: !!row.bundleSavingOnSale,
    blockPromoCodes: !!row.blockPromoCodes,
    headline: row.headline ?? '',
    strip: row.subheadline ?? '',
    announcement: row.announcement ?? '',
    createdBy: row.createdById ?? '',
    revision: num(row.revision) || 1,
  })) as Sale[]
}

/** Run the client's full check suite on a sale (optionally with extra items). */
async function runChecks(sale: Sale): Promise<{ issues: Issue[]; bad: Issue[] }> {
  const [products, reasons, others, settingsRow] = await Promise.all([
    loadSaleProducts(sale.items.map((i) => i.productId)),
    loadReasons(),
    loadOtherSales(sale.id),
    queryOne<any>(`SELECT * FROM "DealSettings" LIMIT 1`).catch(() => null),
  ])
  const settings: DealSettings = settingsRow
    ? {
        roundTo: num(settingsRow.roundTo),
        minPercent: num(settingsRow.minPercent),
        maxPercent: num(settingsRow.maxPercent),
        ownerOnlyAbove: num(settingsRow.ownerOnlyAbove),
        homeMinItems: num(settingsRow.homeMinItems),
        homeMaxCards: num(settingsRow.homeMaxCards),
        countdownHours: num(settingsRow.countdownHours),
        urgentHours: num(settingsRow.urgentHours),
      }
    : DEFAULT_SETTINGS
  const issues = checkSale(sale, products, reasons, others, settings, new Date())
  return { issues, bad: blockers(issues) }
}

async function getSettings(): Promise<DealSettings> {
  const row = await queryOne<any>(`SELECT * FROM "DealSettings" LIMIT 1`).catch(() => null)
  return row
    ? {
        roundTo: num(row.roundTo), minPercent: num(row.minPercent),
        maxPercent: num(row.maxPercent), ownerOnlyAbove: num(row.ownerOnlyAbove),
        homeMinItems: num(row.homeMinItems), homeMaxCards: num(row.homeMaxCards),
        countdownHours: num(row.countdownHours), urgentHours: num(row.urgentHours),
      }
    : DEFAULT_SETTINGS
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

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

/** Bump revision on every mutation; no row changed = concurrent edit. */
async function bumpRevision(saleId: string, expectedRevision: number): Promise<boolean> {
  const r = await queryOne<{ id: string }>(
    `UPDATE "Sale" SET revision = revision + 1, "updatedAt" = NOW()
     WHERE id = $1 AND revision = $2 RETURNING id`,
    [saleId, expectedRevision],
  )
  return !!r
}

function refreshSale(saleId?: string) {
  invalidateSaleCache()
  revalidatePath('/admin/sales')
  if (saleId) revalidatePath(`/admin/sales/${saleId}`)
  revalidatePath('/')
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
  const staff = await requireStaff()
  if (staff.role === 'FRONTDESK') return { ok: false, error: 'You cannot create sales.' }
  if (!input.name.trim()) return { ok: false, error: 'Campaign name is required.' }

  const id = crypto.randomUUID()
  const startsAt = new Date(input.startsAt)
  const endsAt =
    input.kind === 'CLEARANCE'
      ? null
      : input.endsAt
        ? new Date(input.endsAt)
        : null

  await query(
    `INSERT INTO "Sale"
       (id, name, kind, status, "startsAt", "endsAt", headline, subheadline, announcement, "defaultPct", "createdById", "createdAt", "updatedAt")
     VALUES
       ($1, $2, $3, 'DRAFT', $4, $5, $6, $7, $8, 10, $9, NOW(), NOW())`,
    [
      id, input.name, input.kind, startsAt, endsAt,
      input.headline || null, input.subheadline || null, input.announcement || null,
      staff.user.id,
    ],
  )

  await logSaleEvent(id, `Campaign created as ${input.kind}`, staff.user.id)
  revalidatePath('/admin/sales')
  return { ok: true, id }
}

// ─── Save draft (details + homepage rules) ──────────────────────────────────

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
  defaultPct?: number
}): Promise<{ ok: true; revision: number } | { ok: false; error: string }> {
  const staff = await requireStaff()
  if (staff.role === 'FRONTDESK') return { ok: false, error: 'You cannot edit sales.' }

  const existing = await queryOne<{ status: string; revision: number }>(
    `SELECT status, revision FROM "Sale" WHERE id = $1`,
    [input.saleId],
  )
  if (!existing) return { ok: false, error: 'Campaign not found.' }
  if (existing.status !== 'DRAFT' && existing.status !== 'PENDING') {
    return { ok: false, error: 'Only draft or pending campaigns can be edited.' }
  }
  if (num(existing.revision) !== input.revision) {
    return { ok: false, error: 'Another user has saved a newer version. Please reload.' }
  }

  const endsAt = input.kind === 'CLEARANCE' ? null : input.endsAt ? new Date(input.endsAt) : null

  await query(
    `UPDATE "Sale"
       SET name = $1, kind = $2, "startsAt" = $3, "endsAt" = $4,
           headline = $5, subheadline = $6, announcement = $7,
           home = $8, countdown = $9, "allowFlawOnHome" = $10,
           "bundleSavingOnSale" = $11, "blockPromoCodes" = $12,
           pins = $13, "defaultPct" = $14, "updatedAt" = NOW()
     WHERE id = $15`,
    [
      input.name, input.kind, new Date(input.startsAt), endsAt,
      input.headline || null, input.subheadline || null, input.announcement || null,
      input.home, input.countdown, input.allowFlawOnHome,
      input.bundleSavingOnSale, input.blockPromoCodes,
      input.pins ? JSON.stringify(input.pins) : null,
      input.defaultPct ?? 10, input.saleId,
    ],
  )

  await logSaleEvent(input.saleId, `Draft saved by ${staff.user.name || staff.user.email}`, staff.user.id)
  invalidateSaleCache()
  revalidatePath('/admin/sales')
  revalidatePath(`/admin/sales/${input.saleId}`)
  return { ok: true, revision: input.revision + 1 }
}

// ─── Save sale items (draft/pending editor) ───────────────────────────────────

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
}): Promise<SaleActionResult> {
  const staff = await requireStaff()
  if (staff.role === 'FRONTDESK') return { ok: false, error: 'You cannot edit sales.' }

  const sale = await loadSale(input.saleId)
  if (!sale) return { ok: false, error: 'Campaign not found.' }
  if (sale.status !== 'DRAFT' && sale.status !== 'PENDING') {
    return { ok: false, error: 'Products can only be changed while the sale is a draft or pending.' }
  }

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
        crypto.randomUUID(), input.saleId, item.productId,
        item.pct ?? null, item.reasonId ?? null, item.reasonLabel ?? null,
        item.note ?? null, item.flawPhotoUrl ?? null,
      ],
    )
  }

  await logSaleEvent(input.saleId, `Products updated: ${input.items.length} items`, staff.user.id)
  invalidateSaleCache()
  revalidatePath('/admin/sales')
  revalidatePath(`/admin/sales/${input.saleId}`)
  return { ok: true, count: input.items.length } as any
}

export async function submitSaleAction(saleId: string): Promise<SaleActionResult> {
  const staff = await requireStaff()
  if (staff.role === 'FRONTDESK') {
    return { ok: false, error: 'You cannot submit sales.', code: 'FORBIDDEN' }
  }

  const sale = await loadSale(saleId)
  if (!sale) return { ok: false, error: 'Campaign not found.' }
  if (sale.status !== 'DRAFT') {
    return { ok: false, error: 'Only draft campaigns can be submitted.', code: 'BAD_TRANSITION' }
  }

  // The client's rule: no BAD check may be outstanding when a sale is sent
  // for approval (weight, reason, flaw note/photo, percent range, conflict…).
  const { issues, bad } = await runChecks(sale)
  if (bad.length) {
    return { ok: false, error: 'Fix the problems first.', issues, code: 'CHECKS_FAILED' }
  }

  const settings = await getSettings()
  if (staff.role !== 'OWNER' && sale.items.some((i) => itemPct(sale, i) > settings.ownerOnlyAbove)) {
    return {
      ok: false,
      error: `A discount above ${settings.ownerOnlyAbove}% needs the owner.`,
      code: 'OWNER_ONLY_DISCOUNT',
    }
  }

  await query(
    `UPDATE "Sale" SET status = 'PENDING', "updatedAt" = NOW() WHERE id = $1`,
    [saleId],
  )
  await bumpRevision(saleId, sale.revision)
  await logSaleEvent(saleId, `Sent for approval by ${staff.user.name || staff.user.email}`, staff.user.id)

  // ── Email alert to the owner(s): a campaign awaits their approval ──
  // Best-effort like every other email: sendEmail never throws, so the
  // submit can never be blocked or slowed to failure by a mail outage.
  if (staff.role !== 'OWNER') {
    try {
      const recipients = await ownerNotifyEmails(staff.user.id)
      for (const to of recipients) {
        await notifyOwnersSaleSubmitted(
          {
            saleId,
            saleName: sale.name,
            kind: sale.kind,
            itemCount: sale.items.length,
            defaultPct: sale.pct,
            startsAt: sale.startsAt,
            endsAt: sale.endsAt,
            submittedBy: staff.user.name || staff.user.email,
          },
          to,
        )
      }
    } catch (e: any) {
      console.error('[email] sale submit alert error:', e?.message)
    }
  }

  revalidatePath('/admin/sales')
  revalidatePath(`/admin/sales/${saleId}`)
  return { ok: true, issues }
}

// ─── Publish (owner only — from DRAFT or PENDING) ───────────────────────────

export async function publishSaleAction(saleId: string): Promise<SaleActionResult> {
  const staff = await requireStaff()
  if (staff.role !== 'OWNER') {
    return { ok: false, error: 'Only the owner can publish sales.', code: 'FORBIDDEN' }
  }

  const sale = await loadSale(saleId)
  if (!sale) return { ok: false, error: 'Campaign not found.' }
  if (sale.status !== 'DRAFT' && sale.status !== 'PENDING') {
    return { ok: false, error: `Cannot publish a sale that is ${sale.status.toLowerCase()}.`, code: 'BAD_TRANSITION' }
  }

  const { issues, bad } = await runChecks(sale)
  if (bad.length) {
    return { ok: false, error: 'Fix the problems first.', issues, code: 'CHECKS_FAILED' }
  }

  const now = new Date()
  const startsAtDate = sale.startsAt ? new Date(sale.startsAt) : null
  const goLive = sale.kind === 'CLEARANCE' || (startsAtDate !== null && startsAtDate <= now)
  const newStartsAt = sale.kind === 'CLEARANCE' && !startsAtDate ? now : startsAtDate
  const newStatus = goLive ? 'LIVE' : 'SCHEDULED'

  await query(
    `UPDATE "Sale" SET status = $2, "startsAt" = $3, "updatedAt" = NOW() WHERE id = $1`,
    [saleId, newStatus, newStartsAt],
  )
  await bumpRevision(saleId, sale.revision)
  const wasPending = sale.status === 'PENDING'
  await logSaleEvent(
    saleId,
    `${wasPending ? 'Approved and ' : ''}${goLive ? 'published' : 'scheduled'} by ${staff.user.name || staff.user.email}`,
    staff.user.id,
  )

  // ── Email the creator: their campaign was approved & published ──
  if (sale.createdBy && sale.createdBy !== staff.user.id) {
    try {
      const creatorEmail = await creatorNotifyEmail(sale.createdBy)
      if (creatorEmail) {
        await notifySaleApproved(
          {
            saleId,
            saleName: sale.name,
            kind: sale.kind,
            itemCount: sale.items.length,
            defaultPct: sale.pct,
            startsAt: toISO(newStartsAt),
            endsAt: sale.endsAt,
            liveLabel: goLive ? 'live' : 'scheduled',
            approvedBy: staff.user.name || staff.user.email,
          },
          creatorEmail,
        )
      }
    } catch (e: any) {
      console.error('[email] sale approve alert error:', e?.message)
    }
  }

  refreshSale(saleId)
  return { ok: true, issues }
}

/** Backwards-compatible alias used by the previous editor. */
export async function approveSaleAction(saleId: string): Promise<SaleActionResult> {
  return publishSaleAction(saleId)
}

// ─── Send back (owner → merchandiser, with note) ─────────────────────────────

export async function sendBackSaleAction(saleId: string, note: string): Promise<SaleActionResult> {
  const staff = await requireStaff()
  if (staff.role !== 'OWNER') return { ok: false, error: 'Only the owner can send sales back.', code: 'FORBIDDEN' }

  const sale = await loadSale(saleId)
  if (!sale) return { ok: false, error: 'Campaign not found.' }
  if (sale.status !== 'PENDING') {
    return { ok: false, error: 'Only pending sales can be sent back.', code: 'BAD_TRANSITION' }
  }
  if (!note || note.trim().length < 5) {
    return { ok: false, error: 'Write a short note so the merchandiser knows what to fix.', code: 'BAD_INPUT' }
  }

  await query(
    `UPDATE "Sale" SET status = 'DRAFT', "sentBackNote" = $2, "updatedAt" = NOW() WHERE id = $1`,
    [saleId, note.trim()],
  )
  await bumpRevision(saleId, sale.revision)
  await logSaleEvent(saleId, `Sent back by ${staff.user.name || staff.user.email}: ${note.trim()}`, staff.user.id)

  // ── Email the creator: sent back to draft with the owner's note ──
  if (sale.createdBy && sale.createdBy !== staff.user.id) {
    try {
      const creatorEmail = await creatorNotifyEmail(sale.createdBy)
      if (creatorEmail) {
        await notifySaleSentBack(
          {
            saleId,
            saleName: sale.name,
            kind: sale.kind,
            itemCount: sale.items.length,
            defaultPct: sale.pct,
            note: note.trim(),
            sentBackBy: staff.user.name || staff.user.email,
          },
          creatorEmail,
        )
      }
    } catch (e: any) {
      console.error('[email] sale send-back alert error:', e?.message)
    }
  }

  revalidatePath('/admin/sales')
  revalidatePath(`/admin/sales/${saleId}`)
  return { ok: true }
}

// ─── End now (owner only) ────────────────────────────────────────────────────

export async function endSaleAction(saleId: string): Promise<SaleActionResult> {
  const staff = await requireStaff()
  if (staff.role !== 'OWNER') return { ok: false, error: 'Only the owner can end sales.', code: 'FORBIDDEN' }

  const sale = await loadSale(saleId)
  if (!sale) return { ok: false, error: 'Campaign not found.' }

  const now = new Date()
  const shown = effectiveStatus(sale, now)
  // Ends a live sale ("End now") or cancels a scheduled one before it starts.
  // The customer-facing price stops immediately — inForce() reads endedAt.
  if (shown !== 'LIVE' && shown !== 'SCHEDULED') {
    return { ok: false, error: `Cannot end a sale that is ${shown.toLowerCase()}.`, code: 'BAD_TRANSITION' }
  }

  await query(
    `UPDATE "Sale" SET status = 'ENDED', "endedAt" = NOW(), "updatedAt" = NOW() WHERE id = $1`,
    [saleId],
  )
  await bumpRevision(saleId, sale.revision)
  await logSaleEvent(saleId, `Ended early by ${staff.user.name || staff.user.email} — prices back to normal`, staff.user.id)
  refreshSale(saleId)
  return { ok: true }
}

// ─── Extend (owner only, live timed sales) ───────────────────────────────────

export async function extendSaleAction(saleId: string, newEndsAt: string): Promise<SaleActionResult> {
  const staff = await requireStaff()
  if (staff.role !== 'OWNER') return { ok: false, error: 'Only the owner can extend sales.', code: 'FORBIDDEN' }

  const sale = await loadSale(saleId)
  if (!sale) return { ok: false, error: 'Campaign not found.' }
  const shown = effectiveStatus(sale, new Date())
  if (shown !== 'LIVE') {
    return { ok: false, error: 'Only live sales can be extended.', code: 'BAD_TRANSITION' }
  }
  if (!sale.endsAt) {
    return { ok: false, error: 'Clearance sales have no end date to extend.', code: 'BAD_INPUT' }
  }

  const newEnd = new Date(newEndsAt)
  if (!(newEnd > new Date(sale.endsAt))) {
    return { ok: false, error: 'Pick a time later than the current end.', code: 'BAD_INPUT' }
  }

  // Extending may collide with another sale that owns the same products later.
  const extended: Sale = { ...sale, endsAt: newEnd.toISOString() }
  const conflicts = await runChecks(extended).then(({ bad }) =>
    bad.filter((i) => i.code === 'CONFLICT'),
  )
  if (conflicts.length) {
    return { ok: false, error: `${conflicts.length} item(s) are in another sale in that period.`, issues: conflicts, code: 'CHECKS_FAILED' }
  }

  await query(
    `UPDATE "Sale" SET "endsAt" = $2, "updatedAt" = NOW() WHERE id = $1`,
    [saleId, newEnd],
  )
  await bumpRevision(saleId, sale.revision)
  await logSaleEvent(saleId, `End moved to ${newEnd.toISOString()} by ${staff.user.name || staff.user.email}`, staff.user.id)
  refreshSale(saleId)
  return { ok: true }
}

// ─── Remove product from a live/scheduled sale (owner only) ──────────────────

export async function removeSaleItemAction(saleId: string, productId: string): Promise<SaleActionResult> {
  const staff = await requireStaff()
  if (staff.role !== 'OWNER') return { ok: false, error: 'Only the owner can remove products from live sales.', code: 'FORBIDDEN' }

  const sale = await loadSale(saleId)
  if (!sale) return { ok: false, error: 'Campaign not found.' }
  const shown = effectiveStatus(sale, new Date())
  if (shown !== 'LIVE' && shown !== 'SCHEDULED') {
    return { ok: false, error: `Cannot remove products from a sale that is ${shown.toLowerCase()}.`, code: 'BAD_TRANSITION' }
  }
  if (!sale.items.some((i) => i.productId === productId)) {
    return { ok: false, error: 'That product is not in this sale.', code: 'BAD_INPUT' }
  }
  if (sale.items.length <= 1) {
    return { ok: false, error: 'A sale needs at least one item. End the sale instead.', code: 'LAST_ITEM' }
  }

  await query(
    `DELETE FROM "SaleItem" WHERE "saleId" = $1 AND "productId" = $2`,
    [saleId, productId],
  )
  // Keep pins in sync — a pin without its item does nothing but is noise.
  const pins = sale.pins.filter((p) => p !== productId)
  await query(`UPDATE "Sale" SET pins = $2, "updatedAt" = NOW() WHERE id = $1`, [saleId, JSON.stringify(pins)])

  await bumpRevision(saleId, sale.revision)
  const productNameRow = await queryOne<{ name: string }>(`SELECT name FROM "Product" WHERE id = $1`, [productId])
  await logSaleEvent(
    saleId,
    `Removed ${productNameRow?.name ?? productId} from the sale — price back to normal`,
    staff.user.id,
  )
  refreshSale(saleId)
  return { ok: true }
}

// ─── Add products to a live/scheduled sale (owner only) ──────────────────────

export async function addItemsToSaleAction(input: {
  saleId: string
  newItems: Array<{
    productId: string
    pct?: number | null
    reasonId?: string | null
    note?: string
    flawPhotoUrl?: string | null
  }>
}): Promise<SaleActionResult> {
  const staff = await requireStaff()
  if (staff.role !== 'OWNER') {
    return { ok: false, error: 'Only the owner can add products to a live sale.', code: 'FORBIDDEN' }
  }

  const sale = await loadSale(input.saleId)
  if (!sale) return { ok: false, error: 'Campaign not found.' }
  const shown = effectiveStatus(sale, new Date())
  if (shown !== 'LIVE' && shown !== 'SCHEDULED') {
    return { ok: false, error: `Cannot add products to a sale that is ${shown.toLowerCase()}.`, code: 'BAD_TRANSITION' }
  }

  const add = input.newItems ?? []
  if (!add.length) return { ok: false, error: 'Choose at least one product to add.', code: 'BAD_INPUT' }
  if (add.some((n, i) => sale.items.some((x) => x.productId === n.productId) || add.findIndex((m) => m.productId === n.productId) !== i)) {
    return { ok: false, error: 'A product is already in this sale.', code: 'BAD_INPUT' }
  }

  // The client's rule: checks run on the sale AS IT WILL BE — so a missing
  // weight, reason, flaw note/photo, out-of-range percent or a conflict in
  // the products being added blocks the whole add.
  const candidate: Sale = {
    ...sale,
    items: [...sale.items, ...add.map((a) => ({
      productId: a.productId,
      pct: a.pct ?? null,
      reasonId: a.reasonId ?? null,
      note: a.note ?? '',
      flawPhotoUrl: a.flawPhotoUrl ?? null,
    }))],
  }
  const { issues, bad } = await runChecks(candidate)
  if (bad.length) {
    return { ok: false, error: 'Fix the problems first.', issues, code: 'CHECKS_FAILED' }
  }

  const reasonRows = await loadReasons()
  for (const a of add) {
    const label = reasonRows.find((r) => r.id === a.reasonId)?.label ?? null
    await query(
      `INSERT INTO "SaleItem" (id, "saleId", "productId", pct, "reasonId", reason, note, "flawPhotoUrl")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        crypto.randomUUID(), input.saleId, a.productId,
        a.pct ?? null, a.reasonId ?? null, label, a.note ?? null, a.flawPhotoUrl ?? null,
      ],
    )
  }
  await bumpRevision(input.saleId, sale.revision)
  await logSaleEvent(input.saleId, `Added ${add.length} product${add.length === 1 ? '' : 's'} to the sale`, staff.user.id)
  refreshSale(input.saleId)
  return { ok: true, issues }
}

// ─── Delete sale (draft by merchandiser/owner; ended by owner) ────────────────

export async function deleteSaleAction(saleId: string): Promise<SaleActionResult> {
  const staff = await requireStaff()
  if (staff.role === 'FRONTDESK') return { ok: false, error: 'You cannot delete sales.', code: 'FORBIDDEN' }

  const sale = await loadSale(saleId)
  if (!sale) return { ok: false, error: 'Campaign not found.' }
  if (sale.status !== 'DRAFT' && sale.status !== 'ENDED') {
    return { ok: false, error: 'Only draft or ended campaigns can be deleted.', code: 'BAD_TRANSITION' }
  }
  if (sale.status === 'ENDED' && staff.role !== 'OWNER') {
    return { ok: false, error: 'Only the owner can clean up ended sales.', code: 'FORBIDDEN' }
  }

  await query(`DELETE FROM "Sale" WHERE id = $1`, [saleId])
  revalidatePath('/admin/sales')
  return { ok: true }
}

// ─── Review issues for the editor panel ───────────────────────────────────────

export async function getSaleIssuesAction(saleId: string): Promise<SaleActionResult> {
  const staff = await requireStaff()
  const sale = await loadSale(saleId)
  if (!sale) return { ok: false, error: 'Campaign not found.' }
  const { issues } = await runChecks(sale)
  return { ok: true, issues } as any
}

// ─── Deal settings (owner only) ──────────────────────────────────────────────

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
  const staff = await requireStaff()
  if (staff.role !== 'OWNER') return { ok: false, error: 'Only the owner can edit deal settings.' }

  const existing = await queryOne<{ id: string }>(`SELECT id FROM "DealSettings" LIMIT 1`)

  if (existing) {
    await query(
      `UPDATE "DealSettings"
         SET "roundTo" = $1, "minPercent" = $2, "maxPercent" = $3, "ownerOnlyAbove" = $4,
             "homeMinItems" = $5, "homeMaxCards" = $6, "countdownHours" = $7, "urgentHours" = $8,
             "updatedAt" = NOW()
       WHERE id = $9`,
      [
        input.roundTo, input.minPercent, input.maxPercent, input.ownerOnlyAbove,
        input.homeMinItems, input.homeMaxCards, input.countdownHours, input.urgentHours,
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
        input.roundTo, input.minPercent, input.maxPercent, input.ownerOnlyAbove,
        input.homeMinItems, input.homeMaxCards, input.countdownHours, input.urgentHours,
      ],
    )
  }

  invalidateSaleCache()
  revalidatePath('/admin/sales')
  return { ok: true }
}

// ─── Upload a flaw photo for a sale item ─────────────────────────────────────

const FLAW_MAX_BYTES = 5 * 1024 * 1024
const FLAW_INLINE_MAX = 200 * 1024
const FLAW_ALLOWED_TYPES = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif']

export async function uploadSaleFlawPhotoAction(
  file: File,
): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  const staff = await requireStaff()
  if (staff.role === 'FRONTDESK') return { ok: false, error: 'You cannot upload photos.' }

  if (file.size > FLAW_MAX_BYTES) return { ok: false, error: 'File too large (5MB max).' }
  if (!FLAW_ALLOWED_TYPES.includes(file.type)) {
    return { ok: false, error: 'Unsupported file type. Use JPG, PNG, WebP, or GIF.' }
  }
  if (file.size > FLAW_INLINE_MAX) {
    return {
      ok: false,
      error: 'Photo is over 200KB. Pick a smaller photo (the editor compresses automatically — try again).',
    }
  }

  // Small photos (<200KB) are stored inline as data: URLs in
  // SaleItem.flawPhotoUrl — they only ride along on the sale's own queries,
  // not on every storefront listing, so the egress impact is bounded.
  const buffer = Buffer.from(await file.arrayBuffer())
  const url = `data:${file.type};base64,${buffer.toString('base64')}`
  return { ok: true, url }
}

// ─── Seed default deal reasons ───────────────────────────────────────────────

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
