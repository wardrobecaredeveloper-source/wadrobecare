'use server'
import { query, queryOne, num } from '@/lib/db-pg'

/**
 * Consultation workflow server actions — admin side.
 *
 * Covers:
 *   - Stylist assignment
 *   - Session workspace: start, add-time, add audit/photo/gap, finish
 *   - After-session: send summary, schedule reminders, return visit, PS brief
 *   - Calendar: block/unblock slots, availability rules
 *   - Fees & discounts: save fees, promo codes, automatic offers
 *   - Apply discount to a booking (with refund/credit accounting)
 *
 * Session workspace collections (audit items, outfit photos, gap items) are
 * now stored in their own tables (AuditItem, OutfitPhoto, GapItem) instead
 * of JSON columns. A BookingEvent row is written for every status transition.
 */

import { requireStaffWithPermission } from '@/lib/permissions'
import { auditLog } from '@/lib/audit'
import { z } from 'zod'
import { revalidatePath } from 'next/cache'
import {
  CONSULTATION_PRICE,
  CONSULTATION_HOURLY_AFTER,
  CONSULTATION_SLOT_TIMES,
} from '@/lib/consultations-constants'

// ============================================================
// Helpers — write a BookingEvent row for every status transition.
// Failures are logged but never throw — the workflow must not
// abort just because the audit trail couldn't be written.
// ============================================================

async function writeBookingEvent(
  bookingId: string,
  fromStatus: string | null,
  toStatus: string,
  opts?: { actorId?: string; actorType?: string; note?: string; channel?: string },
) {
  try {
    await query(
      `INSERT INTO "BookingEvent" (id, "bookingId", "actorId", "actorType", "fromStatus", "toStatus", note, channel, "createdAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())`,
      [
        crypto.randomUUID(),
        bookingId,
        opts?.actorId ?? null,
        opts?.actorType ?? 'SYSTEM',
        fromStatus,
        toStatus,
        opts?.note ?? null,
        opts?.channel ?? null,
      ],
    )
  } catch (e) {
    console.warn('[consultations-workflow] writeBookingEvent failed:', (e as Error).message)
  }
}

// ============================================================
// 1. Stylist assignment
// ============================================================

export async function adminAssignStylist(bookingId: string, stylistId: string | null) {
  const admin = await requireStaffWithPermission('service.enquiry.manage')
  if (!bookingId) return { ok: false, error: 'Booking ID required.' } as const

  // Validate stylist — must be a non-customer user
  let stylist: { id: string; name: string | null; email: string } | null = null
  if (stylistId) {
    stylist = await queryOne<{ id: string; name: string | null; email: string; role: string }>(
      `SELECT id, name, email, role FROM "User" WHERE id = $1`,
      [stylistId],
    )
    if (!stylist) return { ok: false, error: 'Stylist not found.' } as const
    // Accept any non-customer role as a stylist. CUSTOMER_SUPPORT, SALES, MANAGER, ADMIN
    // can all be assigned. CUSTOMER cannot.
    if ((stylist as any).role === 'CUSTOMER') {
      return { ok: false, error: 'Only staff can be assigned as stylists.' } as const
    }
  }

  const booking = await queryOne<{ status: string; bookingNumber: string }>(
    `SELECT status, "bookingNumber" FROM "ConsultationBooking" WHERE id = $1`,
    [bookingId],
  )
  if (!booking) return { ok: false, error: 'Booking not found.' } as const

  try {
    await query(
      `UPDATE "ConsultationBooking" SET "assignedStylistId" = $1, "updatedAt" = NOW() WHERE id = $2`,
      [stylistId, bookingId],
    )
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'Could not assign stylist.' } as const
  }

  await writeBookingEvent(bookingId, booking.status, booking.status, {
    actorId: admin.id,
    actorType: 'STAFF',
    note: `Assigned ${stylist?.email ?? 'no one'} to ${booking.bookingNumber}`,
  })

  try {
    await auditLog({
      actorId: admin.id,
      action: 'consultation.assign_stylist',
      entityType: 'ConsultationBooking',
      entityId: bookingId,
      description: `Assigned ${stylist?.email ?? 'no one'} to ${booking.bookingNumber}`,
    })
  } catch {}

  revalidatePath('/admin/services/consultations')
  return {
    ok: true,
    stylistName: stylist?.name || stylist?.email || null,
  } as const
}

// ============================================================
// 2. Confirm a paid booking (the admin hits "Confirm booking" once
//    a stylist is assigned)
// ============================================================

export async function adminConfirmPaidBooking(bookingId: string) {
  const admin = await requireStaffWithPermission('service.enquiry.manage')
  const b = await queryOne<{ id: string; bookingNumber: string; status: string; assignedStylistId: string | null }>(
    `SELECT id, "bookingNumber", status, "assignedStylistId" FROM "ConsultationBooking" WHERE id = $1`,
    [bookingId],
  )
  if (!b) return { ok: false, error: 'Booking not found.' } as const
  if (b.status !== 'PAID') {
    return { ok: false, error: 'Only paid bookings can be confirmed.' } as const
  }
  if (!b.assignedStylistId) {
    return { ok: false, error: 'Assign a stylist first.' } as const
  }
  try {
    await query(
      `UPDATE "ConsultationBooking" SET status = 'CONFIRMED', "updatedAt" = NOW() WHERE id = $1`,
      [bookingId],
    )
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'Could not confirm booking.' } as const
  }
  await writeBookingEvent(bookingId, b.status, 'CONFIRMED', {
    actorId: admin.id,
    actorType: 'STAFF',
    note: `Confirmed ${b.bookingNumber}`,
  })
  try {
    await auditLog({
      actorId: admin.id,
      action: 'consultation.confirm',
      entityType: 'ConsultationBooking',
      entityId: bookingId,
      description: `Confirmed ${b.bookingNumber}`,
    })
  } catch {}
  revalidatePath('/admin/services/consultations')
  return { ok: true } as const
}

// ============================================================
// 3. Session workspace
// ============================================================

export async function adminStartSession(bookingId: string) {
  const admin = await requireStaffWithPermission('service.enquiry.manage')
  const b = await queryOne<{ id: string; bookingNumber: string; status: string }>(
    `SELECT id, "bookingNumber", status FROM "ConsultationBooking" WHERE id = $1`,
    [bookingId],
  )
  if (!b) return { ok: false, error: 'Booking not found.' } as const
  if (b.status !== 'CONFIRMED' && b.status !== 'IN_SESSION') {
    return { ok: false, error: 'Only confirmed bookings can start a session.' } as const
  }
  if (b.status === 'IN_SESSION') return { ok: true, alreadyStarted: true } as const
  try {
    await query(
      `UPDATE "ConsultationBooking" SET status = 'IN_SESSION', "sessionStartedAt" = NOW(), "updatedAt" = NOW() WHERE id = $1`,
      [bookingId],
    )
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'Could not start session.' } as const
  }
  await writeBookingEvent(bookingId, b.status, 'IN_SESSION', {
    actorId: admin.id,
    actorType: 'STAFF',
    note: `Started session for ${b.bookingNumber}`,
  })
  try {
    await auditLog({
      actorId: admin.id,
      action: 'consultation.session_start',
      entityType: 'ConsultationBooking',
      entityId: bookingId,
      description: `Started session for ${b.bookingNumber}`,
    })
  } catch {}
  revalidatePath('/admin/services/consultations')
  return { ok: true } as const
}

export async function adminAddSessionTime(bookingId: string, minutes: number) {
  const admin = await requireStaffWithPermission('service.enquiry.manage')
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 600) {
    return { ok: false, error: 'Minutes must be between 1 and 600.' } as const
  }
  const b = await queryOne<{ id: string; bookingNumber: string; status: string; elapsedMinutes: number }>(
    `SELECT id, "bookingNumber", status, "elapsedMinutes" FROM "ConsultationBooking" WHERE id = $1`,
    [bookingId],
  )
  if (!b) return { ok: false, error: 'Booking not found.' } as const
  if (b.status !== 'IN_SESSION') {
    return { ok: false, error: 'Session must be running to add time.' } as const
  }
  try {
    await query(
      `UPDATE "ConsultationBooking" SET "elapsedMinutes" = "elapsedMinutes" + $1, "updatedAt" = NOW() WHERE id = $2`,
      [Math.round(minutes), bookingId],
    )
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'Could not add time.' } as const
  }
  revalidatePath('/admin/services/consultations')
  return { ok: true } as const
}

// ── Audit items ────────────────────────────────────────────────

const auditItemSchema = z.object({
  item: z.string().min(1, 'Item name is required'),
  category: z.string().min(1),
  action: z.enum(['Keep', 'Alter', 'Retire']),
  note: z.string().optional(),
})

export async function adminAddAuditItem(bookingId: string, input: z.infer<typeof auditItemSchema>) {
  await requireStaffWithPermission('service.enquiry.manage')
  const parsed = auditItemSchema.safeParse(input)
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid audit item.' } as const
  }
  const b = await queryOne<{ id: string; bookingNumber: string; status: string }>(
    `SELECT id, "bookingNumber", status FROM "ConsultationBooking" WHERE id = $1`,
    [bookingId],
  )
  if (!b) return { ok: false, error: 'Booking not found.' } as const
  if (b.status !== 'IN_SESSION') {
    return { ok: false, error: 'Audit items can only be added while the session is running.' } as const
  }
  try {
    await query(
      `INSERT INTO "AuditItem" (id, "bookingId", name, category, action, note, "createdAt")
       VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
      [
        crypto.randomUUID(),
        bookingId,
        parsed.data.item.trim(),
        parsed.data.category,
        parsed.data.action,
        parsed.data.note?.trim() ?? null,
      ],
    )
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'Could not add audit item.' } as const
  }
  revalidatePath('/admin/services/consultations')
  return { ok: true } as const
}

export async function adminRemoveAuditItem(bookingId: string, index: number) {
  await requireStaffWithPermission('service.enquiry.manage')
  const b = await queryOne<{ id: string; status: string }>(
    `SELECT id, status FROM "ConsultationBooking" WHERE id = $1`,
    [bookingId],
  )
  if (!b) return { ok: false, error: 'Booking not found.' } as const
  if (b.status !== 'IN_SESSION') {
    return { ok: false, error: 'Can only edit audit while the session is running.' } as const
  }
  if (!Number.isInteger(index) || index < 0) {
    return { ok: false, error: 'Invalid item index.' } as const
  }
  // Resolve the index → concrete row by ordering on createdAt (stable).
  const items = await query<{ id: string }>(
    `SELECT id FROM "AuditItem" WHERE "bookingId" = $1 ORDER BY "createdAt" ASC LIMIT 1 OFFSET $2`,
    [bookingId, index],
  )
  if (items.length === 0) {
    return { ok: false, error: 'Invalid item index.' } as const
  }
  await query(`DELETE FROM "AuditItem" WHERE id = $1`, [items[0].id])
  revalidatePath('/admin/services/consultations')
  return { ok: true } as const
}

// ── Outfit photos ─────────────────────────────────────────────

const outfitSchema = z.object({
  occasion: z.string().min(1, 'Occasion is required'),
  photoUrl: z.string().optional(), // optional for now — uploads wired later
})

export async function adminAddOutfitPhoto(bookingId: string, input: z.infer<typeof outfitSchema>) {
  await requireStaffWithPermission('service.enquiry.manage')
  const parsed = outfitSchema.safeParse(input)
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid outfit.' } as const
  }
  const b = await queryOne<{ id: string; status: string }>(
    `SELECT id, status FROM "ConsultationBooking" WHERE id = $1`,
    [bookingId],
  )
  if (!b) return { ok: false, error: 'Booking not found.' } as const
  if (b.status !== 'IN_SESSION') {
    return { ok: false, error: 'Photos can only be added while the session is running.' } as const
  }
  const countRow = await queryOne<{ c: number }>(
    `SELECT COUNT(*)::int AS c FROM "OutfitPhoto" WHERE "bookingId" = $1`,
    [bookingId],
  )
  const count = num(countRow?.c)
  const nextNumber = count + 1
  await query(
    `INSERT INTO "OutfitPhoto" (id, "bookingId", number, occasion, "imageUrl", "createdAt")
     VALUES ($1, $2, $3, $4, $5, NOW())`,
    [
      crypto.randomUUID(),
      bookingId,
      nextNumber,
      parsed.data.occasion,
      parsed.data.photoUrl ?? null,
    ],
  )
  revalidatePath('/admin/services/consultations')
  return { ok: true, outfitNumber: nextNumber } as const
}

export async function adminRemoveOutfitPhoto(bookingId: string, index: number) {
  await requireStaffWithPermission('service.enquiry.manage')
  const b = await queryOne<{ id: string; status: string }>(
    `SELECT id, status FROM "ConsultationBooking" WHERE id = $1`,
    [bookingId],
  )
  if (!b) return { ok: false, error: 'Booking not found.' } as const
  if (b.status !== 'IN_SESSION') {
    return { ok: false, error: 'Can only edit photos while the session is running.' } as const
  }
  if (!Number.isInteger(index) || index < 0) {
    return { ok: false, error: 'Invalid photo index.' } as const
  }
  // Resolve the index → concrete row by ordering on number (stable 1, 2, 3 …).
  const photos = await query<{ id: string }>(
    `SELECT id FROM "OutfitPhoto" WHERE "bookingId" = $1 ORDER BY number ASC LIMIT 1 OFFSET $2`,
    [bookingId, index],
  )
  if (photos.length === 0) {
    return { ok: false, error: 'Invalid photo index.' } as const
  }
  await query(`DELETE FROM "OutfitPhoto" WHERE id = $1`, [photos[0].id])
  // Renumber the remaining photos so they stay sequential 1, 2, 3 …
  // We process in ascending order so each target slot (i+1) is already
  // free — either vacated by the delete or vacated by the previous row
  // we just renumbered. This keeps the [bookingId, number] unique
  // constraint happy without needing temp placeholders.
  const remaining = await query<{ id: string; number: number }>(
    `SELECT id, number FROM "OutfitPhoto" WHERE "bookingId" = $1 ORDER BY number ASC`,
    [bookingId],
  )
  for (let i = 0; i < remaining.length; i++) {
    const target = i + 1
    if (num(remaining[i].number) === target) continue
    await query(
      `UPDATE "OutfitPhoto" SET number = $1 WHERE id = $2`,
      [target, remaining[i].id],
    )
  }
  revalidatePath('/admin/services/consultations')
  return { ok: true } as const
}

// ── Gap items ─────────────────────────────────────────────────

const gapSchema = z.object({
  item: z.string().min(1, 'Item is required'),
  priority: z.enum(['High', 'Medium', 'Low']).default('Medium'),
})

export async function adminAddGapItem(bookingId: string, input: z.infer<typeof gapSchema>) {
  await requireStaffWithPermission('service.enquiry.manage')
  const parsed = gapSchema.safeParse(input)
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid gap item.' } as const
  }
  const b = await queryOne<{ id: string; status: string }>(
    `SELECT id, status FROM "ConsultationBooking" WHERE id = $1`,
    [bookingId],
  )
  if (!b) return { ok: false, error: 'Booking not found.' } as const
  if (b.status !== 'IN_SESSION') {
    return { ok: false, error: 'Gap items can only be added while the session is running.' } as const
  }
  await query(
    `INSERT INTO "GapItem" (id, "bookingId", name, priority, "createdAt")
     VALUES ($1, $2, $3, $4, NOW())`,
    [crypto.randomUUID(), bookingId, parsed.data.item.trim(), parsed.data.priority],
  )
  revalidatePath('/admin/services/consultations')
  return { ok: true } as const
}

export async function adminRemoveGapItem(bookingId: string, index: number) {
  await requireStaffWithPermission('service.enquiry.manage')
  const b = await queryOne<{ id: string; status: string }>(
    `SELECT id, status FROM "ConsultationBooking" WHERE id = $1`,
    [bookingId],
  )
  if (!b) return { ok: false, error: 'Booking not found.' } as const
  if (b.status !== 'IN_SESSION') {
    return { ok: false, error: 'Can only edit gaps while the session is running.' } as const
  }
  if (!Number.isInteger(index) || index < 0) {
    return { ok: false, error: 'Invalid gap index.' } as const
  }
  // Resolve the index → concrete row by ordering on createdAt (stable).
  const gaps = await query<{ id: string }>(
    `SELECT id FROM "GapItem" WHERE "bookingId" = $1 ORDER BY "createdAt" ASC LIMIT 1 OFFSET $2`,
    [bookingId, index],
  )
  if (gaps.length === 0) {
    return { ok: false, error: 'Invalid gap index.' } as const
  }
  await query(`DELETE FROM "GapItem" WHERE id = $1`, [gaps[0].id])
  revalidatePath('/admin/services/consultations')
  return { ok: true } as const
}

// ── Send extra-time payment link ───────────────────────────────

export async function adminSendExtraTimeLink(bookingId: string) {
  const admin = await requireStaffWithPermission('service.enquiry.manage')
  const b = await queryOne<{
    id: string
    bookingNumber: string
    status: string
    elapsedMinutes: number
    discountAppliesToAll: boolean
    discountPct: number | null
    discountFree: boolean
  }>(
    `SELECT id, "bookingNumber", status, "elapsedMinutes", "discountAppliesToAll", "discountPct", "discountFree"
     FROM "ConsultationBooking" WHERE id = $1`,
    [bookingId],
  )
  if (!b) return { ok: false, error: 'Booking not found.' } as const
  if (b.status !== 'IN_SESSION') {
    return { ok: false, error: 'Session must be running to bill extra time.' } as const
  }
  // Compute extra hours (each started hour, per current setting)
  const settings = await queryOne<{ extraHourFee: number; extraTimeRounding: string }>(
    `SELECT "extraHourFee", "extraTimeRounding" FROM "ConsultationServiceSetting" WHERE id = 'singleton'`,
  )
  const extraHourFee = settings ? num(settings.extraHourFee) : CONSULTATION_HOURLY_AFTER
  const roundMode = settings?.extraTimeRounding ?? 'started'
  const extraMin = Math.max(0, num(b.elapsedMinutes) - 120)
  let extraHours = 0
  if (extraMin > 0) {
    extraHours = roundMode === 'full' ? Math.floor(extraMin / 60) : Math.ceil(extraMin / 60)
  }
  if (extraHours === 0) {
    return { ok: false, error: 'No extra time to bill yet.' } as const
  }
  let amount = extraHours * extraHourFee
  // If the booking discount applies to all, reduce extra time too
  if (b.discountAppliesToAll) {
    if (b.discountFree) amount = 0
    else if (b.discountPct) amount = Math.round(amount * (1 - num(b.discountPct) / 100))
  }
  try {
    await query(
      `UPDATE "ConsultationBooking" SET "extraTimeBilledAt" = NOW(), "extraTimeAmount" = $1, "updatedAt" = NOW() WHERE id = $2`,
      [amount, bookingId],
    )
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'Could not record extra-time billing.' } as const
  }
  await writeBookingEvent(bookingId, b.status, b.status, {
    actorId: admin.id,
    actorType: 'STAFF',
    note: `Extra time billed: ${extraHours}h × ₦${extraHourFee} = ₦${amount} for ${b.bookingNumber}`,
  })
  try {
    await auditLog({
      actorId: admin.id,
      action: 'consultation.extra_time_billed',
      entityType: 'ConsultationBooking',
      entityId: bookingId,
      description: `Extra time billed: ${extraHours}h × ₦${extraHourFee} = ₦${amount} for ${b.bookingNumber}`,
    })
  } catch {}
  revalidatePath('/admin/services/consultations')
  return { ok: true, amount, extraHours } as const
}

// ── Finish the session ────────────────────────────────────────

export async function adminFinishSession(bookingId: string) {
  const admin = await requireStaffWithPermission('service.enquiry.manage')
  const b = await queryOne<{ id: string; bookingNumber: string; status: string; elapsedMinutes: number }>(
    `SELECT id, "bookingNumber", status, "elapsedMinutes" FROM "ConsultationBooking" WHERE id = $1`,
    [bookingId],
  )
  if (!b) return { ok: false, error: 'Booking not found.' } as const
  if (b.status !== 'IN_SESSION') {
    return { ok: false, error: 'Session must be running to finish.' } as const
  }
  const [auditsRow, photosRow, gapsRow] = await Promise.all([
    queryOne<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM "AuditItem" WHERE "bookingId" = $1`,
      [bookingId],
    ),
    queryOne<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM "OutfitPhoto" WHERE "bookingId" = $1`,
      [bookingId],
    ),
    queryOne<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM "GapItem" WHERE "bookingId" = $1`,
      [bookingId],
    ),
  ])
  const audits = num(auditsRow?.c)
  const photos = num(photosRow?.c)
  const gaps = num(gapsRow?.c)
  if (audits === 0 || photos === 0 || gaps === 0) {
    return {
      ok: false,
      error: 'Need at least one audit item, one outfit photo and one gap item before finishing.',
    } as const
  }
  try {
    await query(
      `UPDATE "ConsultationBooking" SET status = 'COMPLETED', "updatedAt" = NOW() WHERE id = $1`,
      [bookingId],
    )
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'Could not finish session.' } as const
  }
  await writeBookingEvent(bookingId, b.status, 'COMPLETED', {
    actorId: admin.id,
    actorType: 'STAFF',
    note: `Finished session for ${b.bookingNumber} (${Math.floor(num(b.elapsedMinutes) / 60)}h ${num(b.elapsedMinutes) % 60}m)`,
  })
  try {
    await auditLog({
      actorId: admin.id,
      action: 'consultation.session_finish',
      entityType: 'ConsultationBooking',
      entityId: bookingId,
      description: `Finished session for ${b.bookingNumber} (${Math.floor(num(b.elapsedMinutes) / 60)}h ${num(b.elapsedMinutes) % 60}m)`,
    })
  } catch {}
  revalidatePath('/admin/services/consultations')
  return { ok: true, elapsedMinutes: num(b.elapsedMinutes) } as const
}

// ============================================================
// 4. After the session — send summary, return visit, PS brief
// ============================================================

export async function adminSendSummary(bookingId: string) {
  const admin = await requireStaffWithPermission('service.enquiry.manage')
  const b = await queryOne<{
    id: string
    bookingNumber: string
    status: string
    bookerName: string
    bookerPhone: string
    contactMethod: string
  }>(
    `SELECT id, "bookingNumber", status, "bookerName", "bookerPhone", "contactMethod"
     FROM "ConsultationBooking" WHERE id = $1`,
    [bookingId],
  )
  if (!b) return { ok: false, error: 'Booking not found.' } as const
  if (b.status !== 'COMPLETED') {
    return { ok: false, error: 'Summary can only be sent after the session is finished.' } as const
  }
  try {
    await query(
      `UPDATE "ConsultationBooking" SET status = 'SUMMARY_SENT', "summarySentAt" = NOW(), "updatedAt" = NOW() WHERE id = $1`,
      [bookingId],
    )
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'Could not send summary.' } as const
  }
  // Publish a ConsultationSummary row. The richer Wardrobe Map + Gap
  // List fields (styleDirection, palette, silhouette) are filled in
  // later from the audit / outfit / gap tables; we just make sure a
  // summary row exists once the message has been sent.
  try {
    await query(
      `INSERT INTO "ConsultationSummary" (id, "bookingId", "publishedAt")
       VALUES ($1, $2, NOW())
       ON CONFLICT ("bookingId") DO NOTHING`,
      [crypto.randomUUID(), bookingId],
    )
  } catch (e) {
    // Non-fatal — the booking status has already moved on.
    console.warn('[consultations-workflow] consultationSummary upsert failed:', (e as Error).message)
  }
  await writeBookingEvent(bookingId, b.status, 'SUMMARY_SENT', {
    actorId: admin.id,
    actorType: 'STAFF',
    note: `Sent Wardrobe Map + Gap List via WhatsApp for ${b.bookingNumber}`,
    channel: b.contactMethod === 'Email' ? 'Email' : 'WhatsApp',
  })
  try {
    await auditLog({
      actorId: admin.id,
      action: 'consultation.send_summary',
      entityType: 'ConsultationBooking',
      entityId: bookingId,
      description: `Sent Wardrobe Map + Gap List via WhatsApp for ${b.bookingNumber}`,
    })
  } catch {}
  revalidatePath('/admin/services/consultations')
  return { ok: true } as const
}

export async function adminMarkPersonalShoppingBrief(bookingId: string) {
  const admin = await requireStaffWithPermission('service.enquiry.manage')
  const b = await queryOne<{ id: string; bookingNumber: string; status: string }>(
    `SELECT id, "bookingNumber", status FROM "ConsultationBooking" WHERE id = $1`,
    [bookingId],
  )
  if (!b) return { ok: false, error: 'Booking not found.' } as const
  if (b.status !== 'COMPLETED' && b.status !== 'SUMMARY_SENT') {
    return { ok: false, error: 'Brief can only be created from a finished session.' } as const
  }
  const gapCountRow = await queryOne<{ c: number }>(
    `SELECT COUNT(*)::int AS c FROM "GapItem" WHERE "bookingId" = $1`,
    [bookingId],
  )
  const gapCount = num(gapCountRow?.c)
  if (gapCount === 0) {
    return { ok: false, error: 'No gap items to create a brief from.' } as const
  }
  try {
    await query(
      `UPDATE "ConsultationBooking" SET "personalShoppingBriefAt" = NOW(), "updatedAt" = NOW() WHERE id = $1`,
      [bookingId],
    )
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'Could not create PS brief.' } as const
  }
  await writeBookingEvent(bookingId, b.status, b.status, {
    actorId: admin.id,
    actorType: 'STAFF',
    note: `Created Personal Shopping brief from gap list (${gapCount} items) for ${b.bookingNumber}`,
  })
  try {
    await auditLog({
      actorId: admin.id,
      action: 'consultation.ps_brief',
      entityType: 'ConsultationBooking',
      entityId: bookingId,
      description: `Created Personal Shopping brief from gap list (${gapCount} items) for ${b.bookingNumber}`,
    })
  } catch {}
  revalidatePath('/admin/services/consultations')
  return { ok: true, gapCount } as const
}

// Return visit: just records the intent + the chosen type so staff can
// follow up manually. A real follow-up booking can be created later
// from the customer's booking page.
const returnVisitSchema = z.object({
  bookingId: z.string().min(1),
  type: z.enum(['dropoff', 'fitting']),
})

export async function adminBookReturnVisit(input: z.infer<typeof returnVisitSchema>) {
  const admin = await requireStaffWithPermission('service.enquiry.manage')
  const parsed = returnVisitSchema.safeParse(input)
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid input.' } as const
  }
  const b = await queryOne<{ id: string; bookingNumber: string; status: string }>(
    `SELECT id, "bookingNumber", status FROM "ConsultationBooking" WHERE id = $1`,
    [parsed.data.bookingId],
  )
  if (!b) return { ok: false, error: 'Booking not found.' } as const
  if (b.status !== 'COMPLETED' && b.status !== 'SUMMARY_SENT') {
    return { ok: false, error: 'Return visit can only be booked after the session.' } as const
  }
  // We don't create a new booking here — staff will share a payment
  // link with the customer manually based on the chosen type. We just
  // record the intent in the audit log so the customer booking page can
  // show "Return visit: drop-off" or "Return visit: with fitting" in
  // the timeline.
  await writeBookingEvent(b.id, b.status, b.status, {
    actorId: admin.id,
    actorType: 'STAFF',
    note: `Booked return visit (${parsed.data.type === 'dropoff' ? 'drop-off only' : 'with fitting'}) for ${b.bookingNumber}`,
  })
  try {
    await auditLog({
      actorId: admin.id,
      action: 'consultation.return_visit',
      entityType: 'ConsultationBooking',
      entityId: b.id,
      description: `Booked return visit (${parsed.data.type === 'dropoff' ? 'drop-off only' : 'with fitting'}) for ${b.bookingNumber}`,
    })
  } catch {}
  revalidatePath('/admin/services/consultations')
  return { ok: true, type: parsed.data.type } as const
}

// ============================================================
// 5. Calendar — block/unblock slots
// ============================================================

export async function adminBlockSlot(slotDate: string, slotTime: string, reason?: string) {
  await requireStaffWithPermission('service.enquiry.manage')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(slotDate)) {
    return { ok: false, error: 'Invalid date.' } as const
  }
  if (!CONSULTATION_SLOT_TIMES.includes(slotTime as any)) {
    return { ok: false, error: 'Invalid time.' } as const
  }
  const [y, m, d] = slotDate.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d, 0, 0, 0))
  try {
    await query(
      `INSERT INTO "ConsultationBlockedSlot" (id, "slotDate", "slotTime", reason, "createdAt")
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT ("slotDate", "slotTime") DO UPDATE SET reason = EXCLUDED.reason`,
      [crypto.randomUUID(), dt, slotTime, reason?.trim() || null],
    )
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'Could not block slot.' } as const
  }
  revalidatePath('/admin/services/consultations')
  return { ok: true } as const
}

export async function adminUnblockSlot(slotDate: string, slotTime: string) {
  await requireStaffWithPermission('service.enquiry.manage')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(slotDate)) {
    return { ok: false, error: 'Invalid date.' } as const
  }
  const [y, m, d] = slotDate.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d, 0, 0, 0))
  try {
    await query(
      `DELETE FROM "ConsultationBlockedSlot" WHERE "slotDate" = $1 AND "slotTime" = $2`,
      [dt, slotTime],
    )
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'Could not unblock slot.' } as const
  }
  revalidatePath('/admin/services/consultations')
  return { ok: true } as const
}

// ── Availability rules ────────────────────────────────────────

const availabilitySchema = z.object({
  workingDays: z.array(z.string()).min(1, 'Pick at least one working day.'),
  travelBufferMinutes: z.number().int().min(0).max(240),
  minNoticeHours: z.number().int().min(0).max(168),
  allowVideo: z.boolean(),
  allowInPerson: z.boolean(),
})

export async function adminSaveAvailability(input: z.infer<typeof availabilitySchema>) {
  await requireStaffWithPermission('service.enquiry.manage')
  const parsed = availabilitySchema.safeParse(input)
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid availability.' } as const
  }
  try {
    await query(
      `INSERT INTO "ConsultationAvailability" (id, "workingDays", "travelBufferMinutes", "minNoticeHours", "allowVideo", "allowInPerson", "updatedAt")
       VALUES ('singleton', $1, $2, $3, $4, $5, NOW())
       ON CONFLICT (id) DO UPDATE SET
         "workingDays" = EXCLUDED."workingDays",
         "travelBufferMinutes" = EXCLUDED."travelBufferMinutes",
         "minNoticeHours" = EXCLUDED."minNoticeHours",
         "allowVideo" = EXCLUDED."allowVideo",
         "allowInPerson" = EXCLUDED."allowInPerson",
         "updatedAt" = NOW()`,
      [
        parsed.data.workingDays.join(','),
        parsed.data.travelBufferMinutes,
        parsed.data.minNoticeHours,
        parsed.data.allowVideo,
        parsed.data.allowInPerson,
      ],
    )
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'Could not save availability.' } as const
  }
  revalidatePath('/admin/services/consultations')
  return { ok: true } as const
}

// ============================================================
// 6. Fees & discounts
// ============================================================

const feesSchema = z.object({
  baseFee: z.number().int().min(1, 'Base fee must be more than ₦0.'),
  extraHourFee: z.number().int().min(0, 'Extra hour fee cannot be negative.'),
  returnVisitDropoffPct: z.number().int().min(0).max(100, 'Percentage must be 0–100.'),
  extraTimeRounding: z.enum(['started', 'full']),
})

export async function adminSaveFees(input: z.infer<typeof feesSchema>) {
  await requireStaffWithPermission('service.enquiry.manage')
  const parsed = feesSchema.safeParse(input)
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid fees.' } as const
  }
  try {
    await query(
      `INSERT INTO "ConsultationServiceSetting" (id, "baseFee", "extraHourFee", "returnVisitDropoffPct", "extraTimeRounding", "updatedAt")
       VALUES ('singleton', $1, $2, $3, $4, NOW())
       ON CONFLICT (id) DO UPDATE SET
         "baseFee" = EXCLUDED."baseFee",
         "extraHourFee" = EXCLUDED."extraHourFee",
         "returnVisitDropoffPct" = EXCLUDED."returnVisitDropoffPct",
         "extraTimeRounding" = EXCLUDED."extraTimeRounding",
         "updatedAt" = NOW()`,
      [
        parsed.data.baseFee,
        parsed.data.extraHourFee,
        parsed.data.returnVisitDropoffPct,
        parsed.data.extraTimeRounding,
      ],
    )
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'Could not save fees.' } as const
  }
  revalidatePath('/admin/services/consultations')
  return { ok: true } as const
}

// ── Promo codes ──────────────────────────────────────────────

const promoCodeSchema = z.object({
  code: z
    .string()
    .min(4, 'Code must be at least 4 characters.')
    .max(16, 'Code must be at most 16 characters.')
    .regex(/^[A-Z0-9]+$/, 'Code must be 4–16 letters or numbers, no spaces.')
    .transform((s) => s.toUpperCase()),
  type: z.enum(['pct', 'fix', 'free']),
  value: z.number().int().min(1),
  appliesToAll: z.boolean().default(false),
  expiresAt: z.string().optional(), // YYYY-MM-DD or empty
  usageLimit: z.number().int().min(1).optional(),
})

export async function adminCreatePromoCode(input: z.infer<typeof promoCodeSchema>) {
  await requireStaffWithPermission('service.enquiry.manage')
  const parsed = promoCodeSchema.safeParse(input)
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid promo code.' } as const
  }
  // Validate value vs base fee
  const settings = await queryOne<{ baseFee: number }>(
    `SELECT "baseFee" FROM "ConsultationServiceSetting" WHERE id = 'singleton'`,
  )
  const baseFee = settings ? num(settings.baseFee) : CONSULTATION_PRICE
  if (parsed.data.type === 'pct' && (parsed.data.value < 1 || parsed.data.value > 100)) {
    return { ok: false, error: 'Percentage must be between 1 and 100.' } as const
  }
  if (parsed.data.type === 'fix' && parsed.data.value >= baseFee) {
    return {
      ok: false,
      error: `Fixed amount must be less than the session fee (₦${baseFee.toLocaleString()}). Use Free session instead.`,
    } as const
  }
  // Check expiry not in past
  let expiresAt: Date | null = null
  if (parsed.data.expiresAt) {
    expiresAt = new Date(parsed.data.expiresAt + 'T00:00:00Z')
    if (expiresAt.getTime() < Date.now() - 86400000) {
      return { ok: false, error: 'Expiry date is in the past.' } as const
    }
  }
  // Check code doesn't already exist
  const existing = await queryOne<{ id: string }>(
    `SELECT id FROM "ConsultationPromoCode" WHERE code = $1`,
    [parsed.data.code],
  )
  if (existing) {
    return { ok: false, error: 'That code already exists.' } as const
  }
  try {
    await query(
      `INSERT INTO "ConsultationPromoCode" (id, code, type, value, "appliesToAll", "expiresAt", "usageLimit", active, "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, true, NOW(), NOW())`,
      [
        crypto.randomUUID(),
        parsed.data.code,
        parsed.data.type,
        parsed.data.type === 'free' ? 100 : parsed.data.value,
        parsed.data.appliesToAll,
        expiresAt,
        parsed.data.usageLimit ?? null,
      ],
    )
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'Could not create promo code.' } as const
  }
  revalidatePath('/admin/services/consultations')
  return { ok: true, code: parsed.data.code } as const
}

export async function adminTogglePromoCode(promoCodeId: string) {
  await requireStaffWithPermission('service.enquiry.manage')
  const c = await queryOne<{ active: boolean }>(
    `SELECT active FROM "ConsultationPromoCode" WHERE id = $1`,
    [promoCodeId],
  )
  if (!c) return { ok: false, error: 'Code not found.' } as const
  await query(
    `UPDATE "ConsultationPromoCode" SET active = $1, "updatedAt" = NOW() WHERE id = $2`,
    [!c.active, promoCodeId],
  )
  revalidatePath('/admin/services/consultations')
  return { ok: true, active: !c.active } as const
}

export async function adminDeletePromoCode(promoCodeId: string) {
  await requireStaffWithPermission('service.enquiry.manage')
  try {
    await query(`DELETE FROM "ConsultationPromoCode" WHERE id = $1`, [promoCodeId])
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'Could not delete code.' } as const
  }
  revalidatePath('/admin/services/consultations')
  return { ok: true } as const
}

// ── Automatic offers (discount rules) ─────────────────────────

const discountRuleSchema = z.object({
  name: z.string().min(2, 'Name is required.'),
  condition: z.string().min(3, 'Condition is required.'),
  reward: z.string().min(2, 'Reward is required.'),
})

export async function adminCreateDiscountRule(input: z.infer<typeof discountRuleSchema>) {
  await requireStaffWithPermission('service.enquiry.manage')
  const parsed = discountRuleSchema.safeParse(input)
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid offer.' } as const
  }
  try {
    await query(
      `INSERT INTO "ConsultationDiscountRule" (id, name, condition, reward, active, "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, false, NOW(), NOW())`,
      [
        crypto.randomUUID(),
        parsed.data.name.trim(),
        parsed.data.condition.trim(),
        parsed.data.reward.trim(),
      ],
    )
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'Could not create offer.' } as const
  }
  revalidatePath('/admin/services/consultations')
  return { ok: true } as const
}

export async function adminToggleDiscountRule(ruleId: string) {
  await requireStaffWithPermission('service.enquiry.manage')
  const r = await queryOne<{ active: boolean }>(
    `SELECT active FROM "ConsultationDiscountRule" WHERE id = $1`,
    [ruleId],
  )
  if (!r) return { ok: false, error: 'Offer not found.' } as const
  await query(
    `UPDATE "ConsultationDiscountRule" SET active = $1, "updatedAt" = NOW() WHERE id = $2`,
    [!r.active, ruleId],
  )
  revalidatePath('/admin/services/consultations')
  return { ok: true, active: !r.active } as const
}

// ============================================================
// 7. Apply a staff discount to a booking
//
//    Supports percentage, fixed amount, free session, or custom price.
//    If the new price is lower than what was already paid, the
//    difference is returned to the customer as wallet credit (we
//    record the intent in the audit log — actual refund/credit
//    posting is a separate step done by the finance admin).
// ============================================================

const applyDiscountSchema = z.object({
  bookingId: z.string().min(1),
  type: z.enum(['pct', 'fix', 'free', 'custom']),
  value: z.number().int().min(0), // pct: 1-100, fix: naira, free: ignored, custom: new total price
  appliesToAll: z.boolean().default(false),
  reason: z.string().min(2, 'Pick a reason.'),
  note: z.string().min(5, 'Add a short note for the record.'),
  returnAs: z.enum(['wallet', 'refund']).default('wallet'),
})

export async function adminApplyDiscountToBooking(input: z.infer<typeof applyDiscountSchema>) {
  const admin = await requireStaffWithPermission('service.enquiry.manage')
  const parsed = applyDiscountSchema.safeParse(input)
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid discount.' } as const
  }
  const d = parsed.data

  const b = await queryOne<{
    id: string
    bookingNumber: string
    amountPaid: number
    listPrice: number
    status: string
  }>(
    `SELECT id, "bookingNumber", "amountPaid", "listPrice", status FROM "ConsultationBooking" WHERE id = $1`,
    [d.bookingId],
  )
  if (!b) return { ok: false, error: 'Booking not found.' } as const
  if (b.status === 'COMPLETED' || b.status === 'CANCELLED') {
    return { ok: false, error: 'Cannot discount a completed or cancelled booking.' } as const
  }

  // Compute new price
  const listPrice = num(b.listPrice) || CONSULTATION_PRICE
  let newPrice: number
  let labelSuffix: string
  let pct: number | null = null
  let isFree = false
  let discountType: 'PERCENT' | 'FIXED' | 'FREE' | 'CUSTOM'
  let discountValue: number | null = null
  if (d.type === 'pct') {
    if (d.value < 1 || d.value > 100) {
      return { ok: false, error: 'Percentage must be 1–100.' } as const
    }
    newPrice = Math.round(listPrice * (1 - d.value / 100))
    pct = d.value
    discountType = 'PERCENT'
    discountValue = d.value
    labelSuffix = `${d.value}% off`
  } else if (d.type === 'fix') {
    if (d.value >= listPrice) {
      return { ok: false, error: `Amount off must be less than ₦${listPrice.toLocaleString()}. Use Free session instead.` } as const
    }
    newPrice = listPrice - d.value
    discountType = 'FIXED'
    discountValue = d.value
    labelSuffix = `₦${d.value.toLocaleString()} off`
  } else if (d.type === 'free') {
    newPrice = 0
    isFree = true
    discountType = 'FREE'
    labelSuffix = 'free session'
  } else {
    // custom
    if (d.value >= listPrice) {
      return { ok: false, error: 'A custom price must be below the list price.' } as const
    }
    newPrice = d.value
    discountType = 'CUSTOM'
    discountValue = d.value
    labelSuffix = `custom price ₦${d.value.toLocaleString()}`
  }

  if (newPrice > num(b.amountPaid)) {
    return {
      ok: false,
      error: `The new price (₦${newPrice.toLocaleString()}) is higher than what was paid (₦${num(b.amountPaid).toLocaleString()}).`,
    } as const
  }

  const refundAmount = Math.max(0, num(b.amountPaid) - newPrice)
  const label = `Staff discount: ${d.reason} (${labelSuffix})`
  const discountAmount = listPrice - newPrice

  try {
    await query(
      `UPDATE "ConsultationBooking" SET
         "listPrice" = $1,
         "amountPaid" = $2,
         "discountLabel" = $3,
         "discountAmount" = $4,
         "discountAppliesToAll" = $5,
         "discountPct" = $6,
         "discountFree" = $7,
         "updatedAt" = NOW()
       WHERE id = $8`,
      [listPrice, newPrice, label, discountAmount, d.appliesToAll, pct, isFree, b.id],
    )
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'Could not apply discount.' } as const
  }

  // Keep the BookingPrice snapshot row in sync. We upsert because the
  // booking may have been created before this table existed.
  try {
    await query(
      `INSERT INTO "BookingPrice" (
         id, "bookingId", "listPrice", "discountType", "discountValue", "discountSource",
         "discountLabel", "discountAmount", "appliesToAll", "amountDue", "amountPaid",
         "staffReason", "staffNote", "appliedBy", "appliedAt"
       )
       VALUES ($1, $2, $3, $4, $5, 'STAFF', $6, $7, $8, $9, $10, $11, $12, $13, NOW())
       ON CONFLICT ("bookingId") DO UPDATE SET
         "listPrice" = EXCLUDED."listPrice",
         "discountType" = EXCLUDED."discountType",
         "discountValue" = EXCLUDED."discountValue",
         "discountSource" = EXCLUDED."discountSource",
         "discountLabel" = EXCLUDED."discountLabel",
         "discountAmount" = EXCLUDED."discountAmount",
         "appliesToAll" = EXCLUDED."appliesToAll",
         "amountDue" = EXCLUDED."amountDue",
         "amountPaid" = EXCLUDED."amountPaid",
         "staffReason" = EXCLUDED."staffReason",
         "staffNote" = EXCLUDED."staffNote",
         "appliedBy" = EXCLUDED."appliedBy",
         "appliedAt" = EXCLUDED."appliedAt"`,
      [
        crypto.randomUUID(),
        b.id,
        listPrice,
        discountType,
        discountValue,
        label,
        discountAmount,
        d.appliesToAll,
        newPrice,
        newPrice,
        d.reason,
        d.note,
        admin.id,
      ],
    )
  } catch (e) {
    // Non-fatal — the booking row above already carries the same data
    // for legacy readers. Log and continue.
    console.warn('[consultations-workflow] bookingPrice upsert failed:', (e as Error).message)
  }

  await writeBookingEvent(b.id, b.status, b.status, {
    actorId: admin.id,
    actorType: 'STAFF',
    note: `${label}. Reason: ${d.reason}. Note: ${d.note}. New price ₦${newPrice.toLocaleString()}` +
      (refundAmount ? `. ₦${refundAmount.toLocaleString()} returned as ${d.returnAs}.` : '.'),
  })

  try {
    await auditLog({
      actorId: admin.id,
      action: 'consultation.apply_discount',
      entityType: 'ConsultationBooking',
      entityId: b.id,
      description: `${label}. Reason: ${d.reason}. Note: ${d.note}. New price ₦${newPrice.toLocaleString()}` +
        (refundAmount ? `. ₦${refundAmount.toLocaleString()} returned as ${d.returnAs}.` : '.'),
    })
  } catch {}

  revalidatePath('/admin/services/consultations')
  return { ok: true, newPrice, refundAmount, returnAs: d.returnAs } as const
}

// ============================================================
// 8. Mark session complete (admin-only override if the after-session
//    flow was skipped)
// ============================================================

export async function adminMarkComplete(bookingId: string) {
  const admin = await requireStaffWithPermission('service.enquiry.manage')
  const b = await queryOne<{ id: string; bookingNumber: string; status: string }>(
    `SELECT id, "bookingNumber", status FROM "ConsultationBooking" WHERE id = $1`,
    [bookingId],
  )
  if (!b) return { ok: false, error: 'Booking not found.' } as const
  const fromStatus = b.status
  try {
    await query(
      `UPDATE "ConsultationBooking" SET status = 'SUMMARY_SENT', "summarySentAt" = NOW(), "updatedAt" = NOW() WHERE id = $1`,
      [bookingId],
    )
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'Could not mark complete.' } as const
  }
  await writeBookingEvent(bookingId, fromStatus, 'SUMMARY_SENT', {
    actorId: admin.id,
    actorType: 'STAFF',
    note: `Admin override: marked ${b.bookingNumber} complete (summary sent).`,
  })
  revalidatePath('/admin/services/consultations')
  return { ok: true } as const
}
