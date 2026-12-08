'use server'
import { query, queryOne, num } from '@/lib/db-pg'
/**
 * Personal Shopping — customer-facing server actions.
 * The sync `checkBriefGuard` helper lives in src/lib/ps-brief-guard.ts.
 */


import { getSession } from '@/lib/session'
import {
  initializePaystackTransaction,
  verifyPaystackTransaction,
} from '@/lib/paystack/server'
import { z } from 'zod'
import { revalidatePath } from 'next/cache'

// ============================================================
// Constants
// ============================================================

/** Slot times offered for in-person fittings (Mon–Sat). */
const PS_SLOT_TIMES = ['9:00 AM', '11:30 AM', '2:00 PM', '4:30 PM'] as const

const PS_SERVICE_NAME = 'Personal Shopping'
const PS_HOLD_SECONDS = 10 * 60 // 10-minute slot hold

// ============================================================
// Helpers
// ============================================================

/**
 * Write a PSEvent row. Best-effort — failures are swallowed so the
 * customer flow never aborts just because the audit trail couldn't be
 * written (mirrors `writePSEvent` in personal-shopping-workflow.ts).
 */
async function writePSEvent(
  requestId: string,
  opts: { actorType?: string; note?: string | null; actorId?: string | null } = {},
) {
  try {
    await query(
      `INSERT INTO "PSEvent" (id, "requestId", "actorId", "actorType", note, "createdAt")
       VALUES ($1, $2, $3, $4, $5, NOW())`,
      [
        crypto.randomUUID(),
        requestId,
        opts.actorId ?? null,
        opts.actorType ?? 'CUSTOMER',
        opts.note ?? null,
      ],
    )
  } catch (e) {
    console.warn(
      '[personal-shopping-customer] writePSEvent failed:',
      (e as Error).message,
    )
  }
}

/**
 * Compute the next PS ref off the *highest* existing suffix. Same
 * approach as `nextBookingNumber` in consultations.ts — using
 * count()+1 would collide after rows are deleted (count goes down,
 * next number clashes with an existing one). Walking the max suffix
 * keeps the sequence monotonic.
 *
 * Falls back to 1 if no WC-PS-* requests exist yet.
 */
async function nextPSRef(): Promise<string> {
  const last = await queryOne<{ ref: string }>(
    `SELECT ref FROM "PersonalShoppingRequest"
     WHERE ref LIKE 'WC-PS-%'
     ORDER BY ref DESC
     LIMIT 1`,
  )
  let next = 1
  if (last) {
    const m = last.ref.match(/^WC-PS-(\d+)$/)
    if (m) next = parseInt(m[1], 10) + 1
  }
  return `WC-PS-${String(next).padStart(4, '0')}`
}

/** Normalise a date string `YYYY-MM-DD` into a UTC midnight DateTime. */
function dateOnly(s: string): Date {
  const [y, m, d] = s.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d, 0, 0, 0))
}

/** Format a Date back into a `YYYY-MM-DD` string (UTC, no time shift). */
function ymd(d: Date): string {
  return d.toISOString().slice(0, 10)
}

/** Escape a string so it can be safely embedded in a RegExp. */
function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** De-duplicate an array while preserving order. */
function dedupe<T>(xs: T[]): T[] {
  return Array.from(new Set(xs))
}

/**
 * Resolve the sourcing fee for a given tier from the PSServiceSetting
 * singleton. Falls back to the schema defaults (45,000 / 50,000) when
 * the row doesn't exist yet (mirrors computeFittingTotal in the
 * admin workflow).
 */
async function resolveSourcingFee(
  tier: 'DELIVERED' | 'IN_PERSON_FITTING',
): Promise<number> {
  const settings = await queryOne<{ deliveredFee: number; inPersonFittingFee: number }>(
    `SELECT "deliveredFee", "inPersonFittingFee" FROM "PSServiceSetting" WHERE id = 'singleton'`,
  )
  if (!settings) {
    return tier === 'IN_PERSON_FITTING' ? 50000 : 45000
  }
  return tier === 'IN_PERSON_FITTING'
    ? num(settings.inPersonFittingFee)
    : num(settings.deliveredFee)
}

/**
 * Validate a promo code and return the discount + final fee.
 * Returns null when the code is invalid (inactive, expired, or unknown).
 */
async function validatePSPromoCode(
  code: string,
): Promise<{ code: string; type: string; value: number; label: string } | null> {
  const upper = code.trim().toUpperCase()
  if (!upper) return null
  const row = await queryOne<{
    code: string
    type: string
    value: number
    active: boolean
    expiresAt: Date | null
  }>(
    `SELECT code, type, value, active, "expiresAt" FROM "PSPromoCode" WHERE code = $1`,
    [upper],
  )
  if (!row) return null
  if (!row.active) return null
  if (row.expiresAt && new Date(row.expiresAt).getTime() < Date.now()) return null
  // No explicit maxUses column on the schema — the admin disables codes
  // once they've been used enough, so timesUsed alone isn't a hard limit.
  return { code: row.code, type: row.type, value: num(row.value), label: row.code }
}

/**
 * Compute the discount amount and the final fee given a promo code row
 * and the list fee. Mirrors the semantics used in
 * personal-shopping-workflow.ts:
 *   - PERCENT: discount = listFee * value / 100  (value 1–100)
 *   - FIXED:   discount = value                  (naira amount off)
 *   - FREE:    discount = listFee                (full sourcing fee waived)
 *
 * The discount is clamped so the final fee never goes below zero.
 */
function applyPromoDiscount(
  listFee: number,
  promo: { type: string; value: number; label: string },
): { discountAmount: number; finalFee: number; discountLabel: string } {
  let discountAmount = 0
  if (promo.type === 'PERCENT') {
    const pct = Math.min(100, Math.max(0, promo.value))
    discountAmount = Math.round((listFee * pct) / 100)
  } else if (promo.type === 'FIXED') {
    discountAmount = Math.min(listFee, Math.max(0, promo.value))
  } else if (promo.type === 'FREE') {
    discountAmount = listFee
  }
  discountAmount = Math.min(discountAmount, listFee)
  const finalFee = listFee - discountAmount
  const discountLabel = promo.type === 'FREE'
    ? `Promo ${promo.label}: free sourcing`
    : promo.type === 'PERCENT'
      ? `Promo ${promo.label}: ${promo.value}% off sourcing fee`
      : `Promo ${promo.label}: ₦${promo.value.toLocaleString()} off sourcing fee`
  return { discountAmount, finalFee, discountLabel }
}

// ============================================================
// 2. getPSAvailableSlots — In-Person fitting slots
// ============================================================

/**
 * Return the available In-Person fitting slots for the next N days
 * starting at `from` (YYYY-MM-DD). Sundays are skipped (sessions run
 * Monday to Saturday). The four daily slot times are 9:00 AM,
 * 11:30 AM, 2:00 PM and 4:30 PM — same grid as Wardrobe Consultations.
 *
 * A slot is excluded if either:
 *   - a `PSSlot` row exists for that date+start with an active hold
 *     (heldUntil IS NULL means booked; heldUntil > now means held
 *     during checkout; heldUntil < now means the hold expired and the
 *     slot is free again), OR
 *   - a `PersonalShoppingRequest` exists with tier=IN_PERSON_FITTING,
 *     status not CANCELLED/DONE, fittingDate matching the day and
 *     fittingTime matching the slot.
 *
 * `mode` is the tier the customer has picked. When the customer is on
 * the DELIVERED tier there are no fitting slots — return [] so the
 * wizard can skip the slot picker.
 */
export async function getPSAvailableSlots(input: {
  from: string
  days: number
  mode: string
}) {
  if (!input?.from || !/^\d{4}-\d{2}-\d{2}$/.test(input.from)) {
    return []
  }
  if (input.mode !== 'IN_PERSON_FITTING') return []

  const days = Math.max(1, Math.min(60, Number(input.days) || 14))
  const start = dateOnly(input.from)
  // Build the day list — inclusive of `from`, exclusive of `from + days`.
  const dayList: Date[] = []
  for (let i = 0; i < days; i++) {
    const d = new Date(start.getTime() + i * 24 * 60 * 60 * 1000)
    if (d.getUTCDay() === 0) continue // skip Sundays
    dayList.push(d)
  }
  if (!dayList.length) return []

  const rangeStart = dayList[0]
  const rangeEnd = new Date(
    dayList[dayList.length - 1].getTime() + 24 * 60 * 60 * 1000,
  )

  // Active PSSlots — held or already booked.
  const heldSlots = await query<{ date: Date; start: string }>(
    `SELECT date, start FROM "PSSlot"
     WHERE date >= $1 AND date < $2
       AND ("heldUntil" IS NULL OR "heldUntil" > NOW())`,
    [rangeStart, rangeEnd],
  )

  // Active PS requests (tier=IN_PERSON_FITTING, not CANCELLED/DONE).
  const booked = await query<{ fittingDate: Date | null; fittingTime: string | null }>(
    `SELECT "fittingDate", "fittingTime" FROM "PersonalShoppingRequest"
     WHERE tier = 'IN_PERSON_FITTING'
       AND status NOT IN ('CANCELLED', 'DONE')
       AND "fittingDate" >= $1 AND "fittingDate" < $2`,
    [rangeStart, rangeEnd],
  )

  const taken = new Set<string>()
  for (const s of heldSlots) {
    taken.add(`${ymd(s.date)}|${s.start}`)
  }
  for (const b of booked) {
    if (b.fittingDate && b.fittingTime) {
      taken.add(`${ymd(b.fittingDate)}|${b.fittingTime}`)
    }
  }

  const out: { date: string; time: string; fullLabel: string }[] = []
  for (const d of dayList) {
    const ds = ymd(d)
    for (const time of PS_SLOT_TIMES) {
      if (taken.has(`${ds}|${time}`)) continue
      out.push({
        date: ds,
        time,
        fullLabel: `${ds} · ${time}`,
      })
    }
  }
  return out
}

// ============================================================
// 3. createPersonalShoppingRequest
// ============================================================

const createSchema = z.object({
  customerName: z.string().min(2, 'Please enter your full name.'),
  customerPhone: z.string().min(7, 'Please enter a valid phone number.'),
  contactVia: z.enum(['Call', 'WhatsApp', 'Email']),
  shoppingFor: z.string().min(1, 'Please tell us who this is for.'),
  tier: z.enum(['DELIVERED', 'IN_PERSON_FITTING']),
  reviewMethod: z.enum(['ONLINE', 'WHATSAPP', 'ONSITE']).default('ONLINE'),
  area: z.string().optional(),
  isLagos: z.boolean().default(true),
  brief: z.string().min(5, 'Tell us a bit more about what you need.'),
  categories: z.string().min(1, 'Pick at least one category.'),
  colours: z.string().min(1, 'Pick at least one colour.'),
  budget: z.string().min(1, 'Pick a budget band.'),
  neededBy: z.string().optional(),
  brandTerms: z.array(z.string()).optional(),
  brandChoice: z.enum(['CONTINUED_ACK', 'WAITLIST']).optional(),
  fitDate: z.string().optional(), // YYYY-MM-DD
  fitTime: z.string().optional(), // "9:00 AM"
  promoCode: z.string().optional(),
  // Optional structured brief fields (forward-compat with a richer
  // wizard). Stored on PSBrief; defaults to null when not provided.
  fit: z.string().optional(),
  style: z.string().optional(),
  occasion: z.string().optional(),
  budgetBand: z.string().optional(),
  sizes: z.string().optional(),
})

export async function createPersonalShoppingRequest(
  input: z.infer<typeof createSchema>,
) {
  const parsed = createSchema.safeParse(input)
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? 'Please check the form and try again.',
    } as const
  }
  const d = parsed.data

  // For the in-person fitting tier the customer must pick a slot.
  if (d.tier === 'IN_PERSON_FITTING') {
    if (!d.fitDate || !/^\d{4}-\d{2}-\d{2}$/.test(d.fitDate)) {
      return { ok: false, error: 'Please pick a fitting date.' } as const
    }
    if (!d.fitTime || !d.fitTime.trim()) {
      return { ok: false, error: 'Please pick a fitting time.' } as const
    }
    const slotDateObj = dateOnly(d.fitDate)
    if (slotDateObj.getUTCDay() === 0) {
      return {
        ok: false,
        error: 'Fittings run Monday to Saturday. Please pick another date.',
      } as const
    }
    if (!PS_SLOT_TIMES.includes(d.fitTime as (typeof PS_SLOT_TIMES)[number])) {
      return { ok: false, error: 'Please pick one of the listed times.' } as const
    }
  }

  // Validate the promo code (if supplied) before we touch the DB. We
  // re-resolve the discount AFTER we know the list fee.
  let promo: { code: string; type: string; value: number; label: string } | null = null
  if (d.promoCode && d.promoCode.trim()) {
    promo = await validatePSPromoCode(d.promoCode)
    if (!promo) {
      return { ok: false, error: 'That promo code is invalid or has expired.' } as const
    }
  }

  // Optional: link to authenticated user (so the request shows up on
  // the customer's account page if they're signed in).
  const session = await getSession()
  const userId = session?.user?.id || null

  // Determine the list fee from PSServiceSetting (or schema default).
  const listFee = await resolveSourcingFee(d.tier)
  let sourcingFeePaid = listFee
  let discountAmount = 0
  let discountLabel: string | null = null
  if (promo) {
    const applied = applyPromoDiscount(listFee, promo)
    sourcingFeePaid = applied.finalFee
    discountAmount = applied.discountAmount
    discountLabel = applied.discountLabel
  }

  // ── Slot clash check (IN_PERSON_FITTING only) ───────────────────
  // Re-check the slot is still free right before creating the request.
  // The customer may have lingered on the wizard between fetching the
  // available slots and submitting.
  let slotDateObj: Date | null = null
  if (d.tier === 'IN_PERSON_FITTING' && d.fitDate && d.fitTime) {
    slotDateObj = dateOnly(d.fitDate)
    const dayStart = slotDateObj
    const dayEnd = new Date(slotDateObj.getTime() + 24 * 60 * 60 * 1000)

    // Active PSSlot at this exact date+start.
    const heldClash = await queryOne<{ id: string }>(
      `SELECT id FROM "PSSlot"
       WHERE date >= $1 AND date < $2
         AND start = $3
         AND ("heldUntil" IS NULL OR "heldUntil" > NOW())
       LIMIT 1`,
      [dayStart, dayEnd, d.fitTime],
    )
    if (heldClash) {
      return {
        ok: false,
        error: `That slot was just taken. Please pick another time on ${d.fitDate}.`,
      } as const
    }

    // Existing paid/active PS request at this exact date+time.
    const reqClash = await queryOne<{ id: string }>(
      `SELECT id FROM "PersonalShoppingRequest"
       WHERE tier = 'IN_PERSON_FITTING'
         AND status NOT IN ('CANCELLED', 'DONE')
         AND "fittingDate" >= $1 AND "fittingDate" < $2
         AND "fittingTime" = $3
       LIMIT 1`,
      [dayStart, dayEnd, d.fitTime],
    )
    if (reqClash) {
      return {
        ok: false,
        error: `That slot was just taken. Please pick another time on ${d.fitDate}.`,
      } as const
    }
  }

  // ── Create the request ──────────────────────────────────────────
  // Retry loop: if two customers submit at the same time, both could
  // compute the same WC-PS-#### off the current max suffix and one
  // would fail on the unique constraint. We retry up to 3 times with a
  // fresh number each time (mirrors consultations.ts).
  let attempts = 0
  let created: { id: string; ref: string } | null = null
  while (attempts < 3) {
    attempts++
    const ref = await nextPSRef()
    try {
      const newId = crypto.randomUUID()
      await query(
        `INSERT INTO "PersonalShoppingRequest" (
            id, ref, "userId", "customerName", "customerPhone", "contactVia",
            "shoppingFor", tier, "reviewMethod", area, "isLagos", brief,
            categories, colours, budget, "neededBy", "brandMentioned",
            "brandAcknowledged", "sourcingFeePaid", "discountAmount", "discountLabel",
            status, "fittingDate", "fittingTime", "createdAt", "updatedAt"
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, 'NEW', $22, $23, NOW(), NOW())`,
        [
          newId,
          ref,
          userId,
          d.customerName.trim(),
          d.customerPhone.trim(),
          d.contactVia,
          d.shoppingFor.trim(),
          d.tier,
          d.reviewMethod,
          d.area?.trim() || null,
          d.isLagos,
          d.brief.trim(),
          d.categories.trim(),
          d.colours.trim(),
          d.budget.trim(),
          d.neededBy?.trim() || null,
          d.brandTerms && d.brandTerms.length
            ? d.brandTerms.join(', ')
            : null,
          d.brandChoice ?? null,
          sourcingFeePaid,
          discountAmount,
          discountLabel,
          slotDateObj,
          d.fitTime?.trim() || null,
        ],
      )
      created = { id: newId, ref }
      break
    } catch (e: any) {
      const msg = (e?.message ?? '') as string
      const pgCode = (e as any)?.code as string | undefined
      // Unique constraint violation → retry with the next counter.
      // Prisma code: P2002. Postgres SQLSTATE: 23505. Also accept the
      // raw SQLite/sqlite-extended error message as a fallback.
      if (
        pgCode === '23505' ||
        msg.includes('unique') ||
        msg.includes('Unique') ||
        msg.includes('UNIQUE') ||
        msg.includes('P2002')
      ) {
        await new Promise((r) => setTimeout(r, 50 * attempts))
        continue
      }
      return {
        ok: false,
        error: msg || 'Could not create your request. Please try again.',
      } as const
    }
  }
  if (!created) {
    return {
      ok: false,
      error: 'We could not reserve your request just now. Please try again in a moment.',
    } as const
  }

  const requestId = created.id
  const ref = created.ref

  // ── PSBrief ────────────────────────────────────────────────────
  // Always create a PSBrief row — the free-text brief lives on the
  // request (column `brief`) and on PSBrief (column `notes`) so the
  // shortlist builder can read the structured form separately from the
  // flat request row.
  try {
    await query(
      `INSERT INTO "PSBrief" (id, "requestId", fit, style, occasion, "budgetBand", sizes, notes, "createdAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())`,
      [
        crypto.randomUUID(),
        requestId,
        d.fit?.trim() || null,
        d.style?.trim() || null,
        d.occasion?.trim() || null,
        d.budgetBand?.trim() || null,
        d.sizes?.trim() || null,
        d.brief.trim(),
      ],
    )
  } catch (e) {
    console.warn(
      '[personal-shopping-customer] PSBrief create failed:',
      (e as Error).message,
    )
    // Non-fatal — the request row is the source of truth.
  }

  // ── PSBriefFlag (if brand/exact/link was detected & customer ack'd) ──
  if (d.brandTerms && d.brandTerms.length && d.brandChoice) {
    try {
      await query(
        `INSERT INTO "PSBriefFlag" (id, "requestId", terms, "customerChoice", "createdAt")
         VALUES ($1, $2, $3, $4, NOW())`,
        [crypto.randomUUID(), requestId, d.brandTerms.join(', '), d.brandChoice],
      )
    } catch (e) {
      console.warn(
        '[personal-shopping-customer] PSBriefFlag create failed:',
        (e as Error).message,
      )
    }
  }

  // ── PSSlot (IN_PERSON_FITTING only) ─────────────────────────────
  if (d.tier === 'IN_PERSON_FITTING' && slotDateObj && d.fitTime) {
    const holdUntil = new Date(Date.now() + PS_HOLD_SECONDS * 1000)
    try {
      await query(
        `INSERT INTO "PSSlot" (id, "requestId", date, start, area, "heldUntil", "createdAt")
         VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
        [crypto.randomUUID(), requestId, slotDateObj, d.fitTime.trim(), d.area?.trim() || null, holdUntil],
      )
    } catch (e) {
      console.warn(
        '[personal-shopping-customer] PSSlot create failed:',
        (e as Error).message,
      )
      // Non-fatal — the request's fittingDate/fittingTime still gate the
      // slot from being booked by another customer.
    }
  }

  // ── Promo code usage bump ───────────────────────────────────────
  if (promo) {
    try {
      await query(
        `UPDATE "PSPromoCode" SET "timesUsed" = "timesUsed" + 1, "updatedAt" = NOW() WHERE code = $1`,
        [promo.code],
      )
    } catch (e) {
      console.warn(
        '[personal-shopping-customer] promo timesUsed increment failed:',
        (e as Error).message,
      )
    }
  }

  await writePSEvent(requestId, {
    actorType: userId ? 'CUSTOMER' : 'SYSTEM',
    actorId: userId,
    note: `Created ${ref} (${d.tier}${promo ? `, ${discountLabel}` : ''})`,
  })

  revalidatePath('/admin/services/personal-shopping')
  return { ok: true, ref, requestId } as const
}

// ============================================================
// 4. initializePSPayment
// ============================================================

/**
 * Initialize a Paystack transaction for the sourcing fee. Mirrors
 * `initializeConsultationPayment` in consultations.ts:
 *   - look up the request by id
 *   - only allow payment while the request is still NEW (not yet
 *     accepted by staff)
 *   - synthesize a placeholder Paystack email (the customer's real
 *     contact channel is the phone)
 *   - return the authorization_url the wizard redirects to
 *
 * The Paystack reference is `<ref>-<random>` — the webhook matches the
 * `WC-PS-` prefix to route charge.success back to the PS handler.
 */
export async function initializePSPayment(requestId: string) {
  if (!requestId) return { ok: false, error: 'Missing request id.' } as const

  const req = await queryOne<{
    id: string
    ref: string
    customerName: string
    customerPhone: string
    sourcingFeePaid: number
    status: string
  }>(
    `SELECT id, ref, "customerName", "customerPhone", "sourcingFeePaid", status
     FROM "PersonalShoppingRequest" WHERE id = $1`,
    [requestId],
  )
  if (!req) return { ok: false, error: 'Request not found.' } as const
  if (req.status !== 'NEW') {
    return {
      ok: false,
      error: 'This request is no longer awaiting payment.',
    } as const
  }
  if (num(req.sourcingFeePaid) <= 0) {
    // Promo code brought the sourcing fee to zero — nothing to charge.
    // Stamp paidAt so the staff see the request as ready to accept.
    try {
      await query(
        `UPDATE "PersonalShoppingRequest" SET "paidAt" = NOW(), "updatedAt" = NOW() WHERE id = $1`,
        [req.id],
      )
    } catch {}
    await writePSEvent(req.id, {
      actorType: 'SYSTEM',
      note: `Sourcing fee waived — marked paid automatically for ${req.ref}`,
    })
    return {
      ok: true,
      reference: null,
      authorizationUrl: null,
      amount: 0,
      feeWaived: true,
    } as const
  }

  // Paystack reference: WC-PS-####-<random> — unique, and our webhook
  // can match the prefix `WC-PS-` to route to the PS handler.
  const reference = `${req.ref}-${Math.random().toString(36).slice(2, 10)}`

  // Persist the reference so the webhook + verify can find the row.
  try {
    await query(
      `UPDATE "PersonalShoppingRequest" SET "paymentReference" = $1, "updatedAt" = NOW() WHERE id = $2`,
      [reference, req.id],
    )
  } catch (e: any) {
    return {
      ok: false,
      error: e?.message ?? 'Could not initialise payment. Please try again.',
    } as const
  }

  const siteUrl = process.env.NEXTAUTH_URL ?? 'http://localhost:3000'
  const callbackUrl = `${siteUrl}/services/personal-shopping/confirmed`
  const init = await initializePaystackTransaction({
    email: `${req.ref.toLowerCase()}@wardrobecare.booking`,
    amount: num(req.sourcingFeePaid),
    reference,
    callback_url: callbackUrl,
    metadata: {
      request_ref: req.ref,
      service: PS_SERVICE_NAME,
      customer_name: req.customerName,
      customer_phone: req.customerPhone,
      custom_fields: [
        {
          display_name: 'Request',
          variable_name: 'request_ref',
          value: req.ref,
        },
        {
          display_name: 'Service',
          variable_name: 'service',
          value: PS_SERVICE_NAME,
        },
        {
          display_name: 'Sourcing fee',
          variable_name: 'sourcing_fee',
          value: `₦${num(req.sourcingFeePaid).toLocaleString()}`,
        },
      ],
    },
  })

  if (!init.status) {
    return {
      ok: false,
      error: init.message || 'Could not initialise payment.',
    } as const
  }

  return {
    ok: true,
    reference,
    authorizationUrl: init.data.authorization_url,
    amount: num(req.sourcingFeePaid),
    feeWaived: false,
  } as const
}

// ============================================================
// 5. confirmPSPayment
// ============================================================

/**
 * Verify a Paystack transaction for a PS sourcing-fee payment and mark
 * the request paid. Mirrors `confirmConsultationPayment`:
 *   - look up the request by paymentReference
 *   - idempotent — if the request is already paid (paidAt set), return ok
 *   - verify with Paystack
 *   - stamp paidAt
 *   - status STAYS NEW (staff still need to accept the request —
 *     `adminAcceptPSRequest` in personal-shopping-workflow.ts gates on
 *     status==='NEW')
 *   - write a PSEvent so the audit trail shows the payment
 *
 * Both the client verify (this function) and the webhook are
 * idempotent — whichever lands first wins, the second is a no-op.
 */
export async function confirmPSPayment(reference: string) {
  if (!reference) return { ok: false, error: 'Missing payment reference.' } as const

  const req = await queryOne<{
    id: string
    ref: string
    status: string
    paidAt: Date | null
    sourcingFeePaid: number
    userId: string | null
  }>(
    `SELECT id, ref, status, "paidAt", "sourcingFeePaid", "userId"
     FROM "PersonalShoppingRequest" WHERE "paymentReference" = $1`,
    [reference],
  )
  if (!req) {
    return { ok: false, error: 'Request not found for that reference.' } as const
  }

  // Idempotent — already paid. (We keep status as NEW, so a re-verify
  // after the webhook has landed is a no-op rather than an error.)
  if (req.paidAt) {
    return { ok: true, ref: req.ref, alreadyPaid: true } as const
  }

  // Verify with Paystack
  const verify = await verifyPaystackTransaction(reference)
  if (!verify || !verify.status || verify.data.status !== 'success') {
    return {
      ok: false,
      error: 'Payment could not be verified. If you were charged, please contact us.',
    } as const
  }

  // Mark paidAt atomically — a conditional UPDATE race-protects against
  // the webhook confirming the same row concurrently. Only flips when
  // paidAt is still NULL. Replaces the former `db.$transaction` block
  // with a single atomic UPDATE (mirrors confirmConsultationPayment).
  let didUpdate = false
  try {
    const updated = await queryOne<{ id: string }>(
      `UPDATE "PersonalShoppingRequest"
          SET "paidAt" = NOW(), "updatedAt" = NOW()
        WHERE id = $1 AND "paidAt" IS NULL
        RETURNING id`,
      [req.id],
    )
    didUpdate = !!updated
  } catch (e: any) {
    return {
      ok: false,
      error: e?.message ?? 'Could not mark request as paid.',
    } as const
  }

  if (didUpdate) {
    await writePSEvent(req.id, {
      actorType: 'SYSTEM',
      actorId: req.userId,
      note: `Sourcing fee paid for ${req.ref} (₦${num(req.sourcingFeePaid).toLocaleString()}) — awaiting staff acceptance`,
    })
  }

  revalidatePath('/admin/services/personal-shopping')
  return { ok: true, ref: req.ref } as const
}

// ============================================================
// 6. getShortlistByToken
// ============================================================

/**
 * Public lookup used by the online shortlist review page
 * (/services/personal-shopping/shortlist/[token]). Returns:
 *   - the shortlist (id, sentAt, channel, holdUntil)
 *   - the items (one row per PSShortlistItem)
 *   - request info (customerName, brief, budget, ref, tier)
 *
 * Returns null if:
 *   - the token doesn't match a shortlist, OR
 *   - the shortlist has not been sent yet (sentAt is null) — the page
 *     shouldn't be reachable before the stylist sends the link.
 */
export async function getShortlistByToken(token: string) {
  if (!token || !token.trim()) return null

  const shortlist = await queryOne<{
    id: string
    requestId: string
    token: string
    sentAt: Date | null
    channel: string | null
    holdUntil: Date | null
    createdAt: Date
  }>(
    `SELECT id, "requestId", token, "sentAt", channel, "holdUntil", "createdAt"
     FROM "PSShortlist" WHERE token = $1`,
    [token.trim()],
  )
  if (!shortlist) return null
  if (!shortlist.sentAt) return null // not yet sent to the customer

  const [items, request] = await Promise.all([
    query<{
      id: string
      name: string
      category: string
      size: string
      price: number
      source: string
      stylistNote: string | null
      decision: string
      altNote: string | null
      decidedBy: string | null
      decidedAt: Date | null
      createdAt: Date
    }>(
      `SELECT id, name, category, size, price, source, "stylistNote", decision, "altNote",
              "decidedBy", "decidedAt", "createdAt"
       FROM "PSShortlistItem"
       WHERE "shortlistId" = $1
       ORDER BY "createdAt" ASC`,
      [shortlist.id],
    ),
    queryOne<{
      ref: string
      customerName: string
      brief: string
      budget: string
      tier: string
      reviewMethod: string
      area: string | null
      isLagos: boolean
      status: string
    }>(
      `SELECT ref, "customerName", brief, budget, tier, "reviewMethod", area, "isLagos", status
       FROM "PersonalShoppingRequest" WHERE id = $1`,
      [shortlist.requestId],
    ),
  ])
  if (!request) return null

  return {
    shortlist: {
      id: shortlist.id,
      token: shortlist.token,
      channel: shortlist.channel,
      sentAt: shortlist.sentAt.toISOString(),
      holdUntil: shortlist.holdUntil ? shortlist.holdUntil.toISOString() : null,
    },
    request: {
      ref: request.ref,
      customerName: request.customerName,
      brief: request.brief,
      budget: request.budget,
      tier: request.tier,
      reviewMethod: request.reviewMethod,
      area: request.area,
      isLagos: request.isLagos,
      status: request.status,
    },
    items: items.map((i) => ({
      ...i,
      price: num(i.price),
      decidedAt: i.decidedAt ? i.decidedAt.toISOString() : null,
      createdAt: i.createdAt.toISOString(),
    })),
  }
}

// ============================================================
// 7. submitItemDecision
// ============================================================

const decisionValues = ['KEEP', 'SKIP', 'WANTS_DIFFERENT'] as const

/**
 * Record the customer's decision on a single shortlist item. Called
 * from the online review page when the customer taps Keep / Skip /
 * "Want something different" on each row.
 *
 * The customer may flip a decision back and forth freely while the
 * shortlist is still open. `decidedBy=CUSTOMER` is stamped so the
 * stylist can distinguish customer-set decisions from staff overrides
 * (the admin workflow records STAFF via `adminRecordItemDecision`).
 *
 * For `WANTS_DIFFERENT` the customer can add a free-text `altNote`
 * saying what they want instead (the field is cleared if the customer
 * later flips to KEEP/SKIP — same behaviour as the admin side).
 */
export async function submitItemDecision(
  token: string,
  itemId: string,
  decision: string,
  altNote?: string,
) {
  if (!token || !token.trim()) {
    return { ok: false, error: 'Missing shortlist token.' } as const
  }
  if (!itemId) return { ok: false, error: 'Missing item id.' } as const
  if (!decisionValues.includes(decision as (typeof decisionValues)[number])) {
    return { ok: false, error: 'Invalid decision.' } as const
  }
  const decisionValue = decision as (typeof decisionValues)[number]

  const shortlist = await queryOne<{ id: string; requestId: string; sentAt: Date | null }>(
    `SELECT id, "requestId", "sentAt" FROM "PSShortlist" WHERE token = $1`,
    [token.trim()],
  )
  if (!shortlist || !shortlist.sentAt) {
    return { ok: false, error: 'Shortlist not found.' } as const
  }

  const item = await queryOne<{ id: string; shortlistId: string; name: string; decision: string }>(
    `SELECT id, "shortlistId", name, decision FROM "PSShortlistItem" WHERE id = $1`,
    [itemId],
  )
  if (!item || item.shortlistId !== shortlist.id) {
    return { ok: false, error: 'Item not found in this shortlist.' } as const
  }

  try {
    await query(
      `UPDATE "PSShortlistItem"
          SET decision = $1, "altNote" = $2, "decidedBy" = 'CUSTOMER', "decidedAt" = NOW()
        WHERE id = $3`,
      [decisionValue, decisionValue === 'WANTS_DIFFERENT' ? (altNote?.trim() || null) : null, itemId],
    )
  } catch (e: any) {
    return {
      ok: false,
      error: e?.message ?? 'Could not record your decision.',
    } as const
  }

  const note =
    `Customer decision on "${item.name}": ${decisionValue}` +
    (decisionValue === 'WANTS_DIFFERENT' && altNote?.trim()
      ? ` — wants: ${altNote.trim()}`
      : '')
  await writePSEvent(shortlist.requestId, { actorType: 'CUSTOMER', note })

  revalidatePath('/admin/services/personal-shopping')
  return { ok: true, decision: decisionValue } as const
}

// ============================================================
// 8. requestMoreItems
// ============================================================

/**
 * Customer says "none of these suit me" / "I want something different".
 * Writes a PSEvent on the underlying request so the stylist is
 * notified to re-source. The shortlist stays open — the customer can
 * still tap KEEP/SKIP on the existing items after this is submitted.
 */
export async function requestMoreItems(token: string, note: string) {
  if (!token || !token.trim()) {
    return { ok: false, error: 'Missing shortlist token.' } as const
  }
  if (!note || note.trim().length < 3) {
    return {
      ok: false,
      error: 'Please tell us a bit more about what you want instead.',
    } as const
  }

  const shortlist = await queryOne<{ id: string; requestId: string; sentAt: Date | null }>(
    `SELECT id, "requestId", "sentAt" FROM "PSShortlist" WHERE token = $1`,
    [token.trim()],
  )
  if (!shortlist || !shortlist.sentAt) {
    return { ok: false, error: 'Shortlist not found.' } as const
  }

  await writePSEvent(shortlist.requestId, {
    actorType: 'CUSTOMER',
    note: `Customer requested more items: ${note.trim().slice(0, 500)}`,
  })

  revalidatePath('/admin/services/personal-shopping')
  return { ok: true } as const
}

// ============================================================
// 9. payForItems
// ============================================================

/**
 * For the online review flow: the customer has finished marking
 * items KEEP / SKIP / WANTS_DIFFERENT, and now wants to pay for the
 * items they're keeping. This:
 *   - sums the prices of every PSShortlistItem with decision=KEEP
 *     on the request's shortlist
 *   - adds the delivery fee (deliveryFeeQuoted, set by staff, falling
 *     back to deliveryFeeZone)
 *   - initialises a Paystack transaction for the total
 *   - sets request.paymentMethod = "link"
 *   - writes a PSEvent
 *
 * Returns the authorization_url the customer is redirected to. The
 * actual "mark paid" happens via the Paystack webhook (or a separate
 * confirm step) — this action just kicks off the payment.
 *
 * If the customer has kept zero items, we refuse to charge — there's
 * nothing to pay for.
 */
export async function payForItems(requestId: string) {
  if (!requestId) return { ok: false, error: 'Missing request id.' } as const

  const req = await queryOne<{
    id: string
    ref: string
    customerName: string
    customerPhone: string
    status: string
    deliveryFeeQuoted: number | null
    deliveryFeeZone: number | null
  }>(
    `SELECT id, ref, "customerName", "customerPhone", status,
            "deliveryFeeQuoted", "deliveryFeeZone"
     FROM "PersonalShoppingRequest" WHERE id = $1`,
    [requestId],
  )
  if (!req) return { ok: false, error: 'Request not found.' } as const
  if (req.status === 'CANCELLED' || req.status === 'DONE') {
    return {
      ok: false,
      error: 'This request is no longer accepting payment.',
    } as const
  }

  const shortlist = await queryOne<{ id: string; sentAt: Date | null }>(
    `SELECT id, "sentAt" FROM "PSShortlist" WHERE "requestId" = $1`,
    [requestId],
  )
  if (!shortlist || !shortlist.sentAt) {
    return {
      ok: false,
      error: 'No shortlist has been sent for this request yet.',
    } as const
  }

  const keptItems = await query<{ id: string; name: string; price: number }>(
    `SELECT id, name, price FROM "PSShortlistItem"
     WHERE "shortlistId" = $1 AND decision = 'KEEP'`,
    [shortlist.id],
  )
  if (!keptItems.length) {
    return {
      ok: false,
      error: 'Pick at least one item to keep before paying.',
    } as const
  }

  const itemsSubtotal = keptItems.reduce((s, i) => s + num(i.price), 0)
  const deliveryFee = num(req.deliveryFeeQuoted ?? req.deliveryFeeZone ?? 0)
  const total = itemsSubtotal + deliveryFee
  if (total <= 0) {
    return { ok: false, error: 'Nothing to charge.' } as const
  }

  // Distinct prefix so the webhook can route charge.success to the
  // items-payment handler (separate from the sourcing-fee payment).
  const reference = `${req.ref}-ITEMS-${Math.random().toString(36).slice(2, 10)}`

  const siteUrl = process.env.NEXTAUTH_URL ?? 'http://localhost:3000'
  const callbackUrl = `${siteUrl}/services/personal-shopping/confirmed`
  const init = await initializePaystackTransaction({
    email: `${req.ref.toLowerCase()}@wardrobecare.booking`,
    amount: total,
    reference,
    callback_url: callbackUrl,
    metadata: {
      request_ref: req.ref,
      service: PS_SERVICE_NAME,
      payment_kind: 'ITEMS',
      items_subtotal: itemsSubtotal,
      delivery_fee: deliveryFee,
      custom_fields: [
        {
          display_name: 'Request',
          variable_name: 'request_ref',
          value: req.ref,
        },
        {
          display_name: 'Service',
          variable_name: 'service',
          value: PS_SERVICE_NAME,
        },
        {
          display_name: 'Items',
          variable_name: 'items_total',
          value: `₦${itemsSubtotal.toLocaleString()}`,
        },
        {
          display_name: 'Delivery',
          variable_name: 'delivery_fee',
          value: `₦${deliveryFee.toLocaleString()}`,
        },
        {
          display_name: 'Total',
          variable_name: 'total',
          value: `₦${total.toLocaleString()}`,
        },
      ],
    },
  })
  if (!init.status) {
    return {
      ok: false,
      error: init.message || 'Could not initialise payment.',
    } as const
  }

  try {
    await query(
      `UPDATE "PersonalShoppingRequest" SET "paymentMethod" = 'link', "updatedAt" = NOW() WHERE id = $1`,
      [req.id],
    )
  } catch (e: any) {
    return {
      ok: false,
      error: e?.message ?? 'Could not start payment. Please try again.',
    } as const
  }

  const itemNames = keptItems.map((i) => i.name).join(', ')
  await writePSEvent(req.id, {
    actorType: 'CUSTOMER',
    note: `Customer initiated items payment for ${req.ref}: ${keptItems.length} item(s) [${itemNames.slice(0, 200)}] · items ₦${itemsSubtotal.toLocaleString()} + delivery ₦${deliveryFee.toLocaleString()} = ₦${total.toLocaleString()}`,
  })

  revalidatePath('/admin/services/personal-shopping')
  return { ok: true, authorizationUrl: init.data.authorization_url, reference, total } as const
}
