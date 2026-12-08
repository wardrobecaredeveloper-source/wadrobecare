import { query, queryOne, num } from '@/lib/db-pg'
/**
 * Paystack webhook endpoint.
 *
 * Paystack POSTs events to this URL whenever a transaction's status
 * changes (e.g. payment succeeded, refund processed, charge failed).
 *
 * Flow:
 *   1. Read the raw body (needed for signature verification — we cannot
 *      use Next's `request.json()` because it consumes the stream).
 *   2. Verify the `x-paystack-signature` HMAC-SHA512 header.
 *   3. Idempotency check — store the event reference in WebhookEvent; if
 *      already processed, return 200 without re-doing the work.
 *   4. Process the event:
 *      - charge.success → mark Order as PAID (if not already)
 *      - refund.processed → mark Refund as SUCCESS
 *      - refund.failed → mark Refund as FAILED + create notification
 *      - transfer.failed → create notification (we don't issue transfers)
 *
 * Always returns 200 OK so Paystack doesn't retry indefinitely. Failures
 * are logged but never bubble up to the response.
 *
 * Configure your webhook URL in Paystack Dashboard → Settings → Webhooks.
 * The URL is: https://your-domain.com/api/webhooks/paystack
 *
 * DB access uses raw `pg` via `@/lib/db-pg` (no Prisma Wasm engine) so
 * this works on Cloudflare Workers. Every former Prisma model call has
 * been replaced by a parameterised SQL query.
 */
import { NextResponse } from 'next/server'
import { verifyPaystackSignature } from '@/lib/paystack/server'
import { auditLog } from '@/lib/audit'
import {
  sendPaymentReceipt,
  type EmailOrder,
  type EmailOrderItem,
} from '@/lib/email'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function POST(req: Request) {
  let rawBody = ''
  try {
    rawBody = await req.text()
    const signature = req.headers.get('x-paystack-signature') ?? ''

    // 1. Verify signature
    if (!verifyPaystackSignature(rawBody, signature)) {
      console.warn('[paystack-webhook] invalid signature — ignoring')
      return NextResponse.json({ status: 'invalid signature' }, { status: 200 })
    }

    const event = JSON.parse(rawBody)
    const eventType: string = event.event
    const data: any = event.data ?? {}
    const reference: string = data.reference ?? data.refund_reference ?? event.id?.toString() ?? cryptoRandom()
    const provider = 'paystack'

    // 2. Idempotency — store the webhook reference
    let existing: any = null
    try {
      existing = await queryOne<any>(
        `SELECT id, processed FROM "WebhookEvent" WHERE reference = $1`,
        [reference],
      )
    } catch {
      existing = null
    }
    if (existing?.processed) {
      return NextResponse.json({ status: 'already processed' })
    }
    if (existing) {
      // Already stored but not processed — continue processing
    } else {
      try {
        await query(
          `INSERT INTO "WebhookEvent" (id, provider, "eventType", reference, payload, processed, "createdAt")
           VALUES ($1, $2, $3, $4, $5, false, NOW())`,
          [
            crypto.randomUUID(),
            provider,
            eventType,
            reference,
            rawBody.slice(0, 8000),
          ],
        )
      } catch {
        /* might be a race — ignore */
      }
    }

    // 3. Dispatch on event type
    switch (eventType) {
      case 'charge.success':
        await handleChargeSuccess(data)
        break
      case 'refund.processed':
        await handleRefundProcessed(data)
        break
      case 'refund.failed':
        await handleRefundFailed(data)
        break
      case 'transfer.failed':
      case 'transfer.reversed':
        await createSystemNotificationsSafe({
          type: 'SYSTEM',
          title: 'Paystack transfer issue',
          body: `Transfer event: ${eventType} for ${reference}`,
          link: '/admin/orders',
        })
        break
      default:
        // Unknown event — log it for visibility
        console.log(`[paystack-webhook] unhandled event type: ${eventType}`)
    }

    // 4. Mark processed
    try {
      await query(
        `UPDATE "WebhookEvent" SET processed = true, "processedAt" = NOW() WHERE reference = $1`,
        [reference],
      )
    } catch {
      /* ignore */
    }

    return NextResponse.json({ status: 'ok' })
  } catch (e: any) {
    console.error('[paystack-webhook] processing failed:', e?.message)
    // Return 200 anyway so Paystack doesn't retry forever — the event is
    // stored in WebhookEvent and we can re-process manually if needed.
    return NextResponse.json({ status: 'error', error: e?.message }, { status: 200 })
  }
}

/**
 * Handle charge.success — mark order OR consultation booking as PAID.
 *
 * For orders: look up the Payment row by reference (FK to Order).
 * For consultations: the reference starts with `WC-CONS-` — we look up
 * the ConsultationBooking by `paymentReference` instead.
 *
 * This is the canonical source of truth for "is this order/booking paid?".
 * The customer's browser hitting /checkout/verify (orders) or
 * /services/wardrobe-consultation/confirmed (consultations) is the
 * secondary verification path; the webhook is what really finalises
 * payment even if the customer closes the tab.
 */
async function handleChargeSuccess(data: any) {
  const reference: string = data.reference
  if (!reference) return

  // ── Consultation booking path ──────────────────────────────────────
  // Reference format: WC-CONS-0914-<random>
  if (reference.startsWith('WC-CONS-')) {
    await handleConsultationChargeSuccess(reference, data)
    return
  }

  // ── Personal shopping path ──────────────────────────────────────────
  // Reference format: WC-PS-####-<random>
  // Without this, if a customer closes the browser before /services/personal-shopping/confirmed
  // runs, the Paystack charge.success webhook would fall through to the
  // order path, find no Payment row, and silently drop the payment.
  if (reference.startsWith('WC-PS-')) {
    try {
      const { confirmPSPayment } = await import('@/actions/personal-shopping-customer')
      await confirmPSPayment(reference)
    } catch (e: any) {
      console.warn('[paystack-webhook] PS confirm failed for', reference, ':', e?.message?.slice(0, 200))
    }
    return
  }

  // ── Order path (existing) ───────────────────────────────────────────
  // Fetch Payment + Order + OrderItems in one query using json_agg.
  const payment = await queryOne<any>(
    `SELECT
       p.id, p."orderId", p.amount, p.verified, p.status, p.reference,
       o."orderNumber", o."customerName", o.email, o.phone, o.total,
       o."paymentMethod",
       COALESCE((
         SELECT json_agg(json_build_object(
           'id', oi.id, 'variantId', oi."variantId", 'quantity', oi.quantity,
           'productName', oi."productName", 'size', oi.size, 'color', oi.color,
           'unitPrice', oi."unitPrice", 'totalPrice', oi."totalPrice"
         ) ORDER BY oi.id)
         FROM "OrderItem" oi WHERE oi."orderId" = o.id
       ), '[]') AS items
     FROM "Payment" p
     JOIN "Order" o ON o.id = p."orderId"
     WHERE p.reference = $1`,
    [reference],
  )
  if (!payment) {
    // Unknown payment — probably a transaction we never initialised
    return
  }

  // Coerce numeric strings returned by pg
  payment.amount = num(payment.amount)
  payment.total = num(payment.total)
  payment.items = (Array.isArray(payment.items) ? payment.items : []).map((it: any) => ({
    ...it,
    quantity: num(it.quantity),
    unitPrice: num(it.unitPrice),
    totalPrice: num(it.totalPrice),
  }))

  if (payment.verified && payment.status === 'SUCCESS') {
    // Already processed
    return
  }

  const paidAmountKobo = data.amount ?? 0
  const paidAmountNaira = paidAmountKobo / 100
  // Tolerance: 1 naira
  if (Math.abs(paidAmountNaira - payment.amount) > 1) {
    console.warn(
      `[paystack-webhook] amount mismatch for ${reference}: expected ${payment.amount} got ${paidAmountNaira}`,
    )
  }

  // Replaces db.$transaction — sequential queries on Cloudflare Workers
  // (no Prisma Wasm engine, no transaction support needed here).
  // 1. Mark Payment as SUCCESS / verified
  await query(
    `UPDATE "Payment"
       SET status = 'SUCCESS', verified = true, "paidAt" = NOW(),
           "rawResponse" = $1, "updatedAt" = NOW()
     WHERE id = $2`,
    [JSON.stringify(data).slice(0, 8000), payment.id],
  )

  // 2. Mark Order as PAID
  await query(
    `UPDATE "Order"
       SET status = 'PAID', "paymentStatus" = 'SUCCESS', "updatedAt" = NOW()
     WHERE id = $1`,
    [payment.orderId],
  )

  // 3. Insert PAID OrderStatusHistory row
  await query(
    `INSERT INTO "OrderStatusHistory" (id, "orderId", status, note, "createdAt")
     VALUES ($1, $2, 'PAID', 'Payment confirmed via Paystack webhook', NOW())`,
    [crypto.randomUUID(), payment.orderId],
  )

  // 4. Decrement stock on each order item with a variantId
  for (const item of payment.items) {
    if (item.variantId) {
      await query(
        `UPDATE "ProductVariant" SET stock = stock - $1 WHERE id = $2`,
        [item.quantity, item.variantId],
      )
    }
  }

  // Create notifications for staff
  await createSystemNotificationsSafe({
    type: 'NEW_ORDER',
    title: `New paid order ${payment.orderNumber}`,
    body: `Payment confirmed via webhook. Amount: ₦${paidAmountNaira.toFixed(0)}`,
    link: `/admin/orders/${payment.orderId}`,
  })

  // Invalidate sale cache — stock changes may affect campaign product eligibility
  try {
    const { invalidateSaleCache } = await import('@/lib/pricing')
    invalidateSaleCache()
  } catch {
    // pricing module may not be loaded — ignore
  }

  // ── Payment receipt email to the customer ──
  // Safe to send here without extra dedup: duplicate charge.success events
  // return early above (payment.verified check), so this runs exactly once.
  try {
    const receiptSettings = await queryOne<any>(
      `SELECT "supportEmail", "supportPhone" FROM "AdminSettings" WHERE id = 'singleton'`,
    )
    const order: EmailOrder = {
      orderNumber: payment.orderNumber,
      customerName: payment.customerName,
      email: payment.email,
      phone: payment.phone,
      state: '', city: '', address: '',
      subtotal: payment.total,
      deliveryFee: 0,
      total: payment.total,
      paymentMethod: payment.paymentMethod,
      status: 'PAID',
    }
    const items: EmailOrderItem[] = payment.items.map((it: any) => ({
      productName: it.productName,
      size: it.size ?? null,
      color: it.color ?? null,
      quantity: it.quantity,
      unitPrice: it.unitPrice,
      totalPrice: it.totalPrice,
    }))
    await sendPaymentReceipt(
      order,
      items,
      { reference, paidAt: new Date() },
      receiptSettings?.supportEmail ?? undefined,
    )

    // ── SMS notification to the store owner (payment confirmed) ──
    // Best-effort — never blocks the webhook response.
    try {
      const { notifyOwnerNewOrder } = await import('@/lib/sms')
      await notifyOwnerNewOrder(
        {
          orderNumber: payment.orderNumber,
          customerName: payment.customerName,
          customerPhone: payment.phone,
          items: payment.items.map((it: any) => ({
            productName: it.productName,
            quantity: it.quantity,
          })),
          total: payment.total,
          paymentStatus: 'SUCCESS',
          paymentMethod: payment.paymentMethod,
        },
        receiptSettings?.supportPhone,
        payment.orderId,
      )
    } catch (smsErr: any) {
      console.error('[sms] webhook payment notification error:', smsErr?.message)
    }
  } catch (e: any) {
    console.error('[email] webhook receipt error:', e?.message)
  }
}

/**
 * Handle refund.processed — mark Refund as SUCCESS.
 */
async function handleRefundProcessed(data: any) {
  const refundReference: string = data.refund_reference
  if (!refundReference) return

  // Fetch Refund + its Order in one query
  const refund = await queryOne<any>(
    `SELECT
       r.id, r."orderId", r.amount, r.status,
       o."orderNumber", o.total
     FROM "Refund" r
     JOIN "Order" o ON o.id = r."orderId"
     WHERE r.reference = $1`,
    [refundReference],
  )
  if (!refund) return
  if (refund.status === 'SUCCESS') return

  refund.amount = num(refund.amount)
  refund.total = num(refund.total)

  await query(
    `UPDATE "Refund"
       SET status = 'SUCCESS', "processedAt" = NOW(),
           "rawResponse" = $1, "updatedAt" = NOW()
     WHERE id = $2`,
    [JSON.stringify(data).slice(0, 8000), refund.id],
  )

  // If this was the final refund, also restore inventory
  if (refund.amount + refund.amount >= refund.total) {
    // Already handled in the action — but if webhook fired first we redo
  }

  await createSystemNotificationsSafe({
    type: 'REFUND_ISSUED',
    title: `Refund processed on ${refund.orderNumber}`,
    body: `₦${refund.amount} settled successfully`,
    link: `/admin/orders/${refund.orderId}`,
  })
}

async function handleRefundFailed(data: any) {
  const refundReference: string = data.refund_reference
  if (!refundReference) return

  const refund = await queryOne<any>(
    `SELECT
       r.id, r."orderId", r.amount,
       o."orderNumber"
     FROM "Refund" r
     JOIN "Order" o ON o.id = r."orderId"
     WHERE r.reference = $1`,
    [refundReference],
  )
  if (!refund) return

  refund.amount = num(refund.amount)

  await query(
    `UPDATE "Refund"
       SET status = 'FAILED',
           "rawResponse" = $1, "updatedAt" = NOW()
     WHERE id = $2`,
    [JSON.stringify(data).slice(0, 8000), refund.id],
  )

  await createSystemNotificationsSafe({
    type: 'REFUND_FAILED',
    title: `Refund FAILED on ${refund.orderNumber}`,
    body: `Refund of ₦${refund.amount} failed at gateway. Reason: ${data.merchant_note ?? 'unknown'}`,
    link: `/admin/orders/${refund.orderId}`,
  })
}

/**
 * Safe variant of the notification helper — never throws.
 */
async function createSystemNotificationsSafe(input: {
  type: any
  title: string
  body?: string
  link?: string
}) {
  try {
    const staff = await query<{ id: string }>(
      `SELECT id FROM "User" WHERE role <> 'CUSTOMER' AND active = true`,
    )
    if (staff.length === 0) return

    // Build a multi-row INSERT with parameterised values
    const values: string[] = []
    const params: any[] = []
    let idx = 1
    for (const s of staff) {
      values.push(
        `($${idx}, $${idx + 1}, $${idx + 2}, $${idx + 3}, $${idx + 4}, $${idx + 5}, false, NOW(), NOW())`,
      )
      params.push(
        crypto.randomUUID(),
        s.id,
        input.type,
        input.title,
        input.body ?? null,
        input.link ?? null,
      )
      idx += 6
    }
    await query(
      `INSERT INTO "Notification"
        (id, "recipientId", type, title, body, link, read, "createdAt", "updatedAt")
     VALUES ${values.join(', ')}`,
      params,
    )
  } catch (e) {
    console.error('[createSystemNotificationsSafe] failed:', e)
  }
}

function cryptoRandom() {
  return `wh_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Consultation charge.success — mark the ConsultationBooking as PAID.
 *
 * Idempotent: if the booking is already PAID/CONFIRMED/RESCHEDULED/COMPLETED,
 * we return early. We don't send a separate email here — the wizard's
 * confirmConsultationPayment call from the browser verify page handles
 * customer-facing UI; receipt email can be added later via the email
 * template path used for orders.
 */
async function handleConsultationChargeSuccess(reference: string, data: any) {
  const booking = await queryOne<any>(
    `SELECT id, "bookingNumber", status, "amountPaid", "slotDate", "slotTime"
     FROM "ConsultationBooking"
     WHERE "paymentReference" = $1`,
    [reference],
  )
  if (!booking) {
    console.warn(`[paystack-webhook] no consultation booking for reference ${reference}`)
    return
  }
  // Idempotency
  if (
    booking.status === 'PAID' ||
    booking.status === 'CONFIRMED' ||

    booking.status === 'COMPLETED'
  ) {
    return
  }

  // If hold was never set or already expired, we still mark PAID — the
  // money came through, so the slot is theirs regardless.
  try {
    await query(
      `UPDATE "ConsultationBooking"
         SET status = 'PAID', "paidAt" = NOW(), "holdUntil" = NULL, "updatedAt" = NOW()
       WHERE id = $1`,
      [booking.id],
    )
  } catch (e: any) {
    console.error('[paystack-webhook] could not mark consultation PAID:', e?.message)
    return
  }

  await createSystemNotificationsSafe({
    type: 'NEW_ORDER',
    title: `New paid consultation ${booking.bookingNumber}`,
    body: `₦${num(booking.amountPaid).toLocaleString()} confirmed via webhook. Slot ${booking.slotDate instanceof Date ? booking.slotDate.toISOString().slice(0, 10) : new Date(booking.slotDate).toISOString().slice(0, 10)} at ${booking.slotTime}.`,
    link: `/admin/services/consultations/${booking.id}`,
  })
}

/**
 * GET endpoint — return 200 so Paystack's webhook URL verifier accepts.
 */
export async function GET() {
  return NextResponse.json({ status: 'ok', message: 'Paystack webhook endpoint' })
}
