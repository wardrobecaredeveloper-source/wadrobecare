/**
 * Transactional email for Wardrobecare — powered by Resend.
 *
 * Design goals:
 *  - ZERO new dependencies: uses the Resend REST API via fetch.
 *  - GRACEFUL DEGRADATION: if RESEND_API_KEY is missing (or Resend is down)
 *    every function logs and returns safely — checkout and admin actions
 *    NEVER fail because of email.
 *  - BRANDED: templates follow the store's monochrome identity
 *    (#121110 black / #f7f6f3 warm white / #e9e7e1 warm grey).
 *
 * Environment variables (set in Vercel):
 *  - RESEND_API_KEY  re_...        (from resend.com/api-keys)
 *  - EMAIL_FROM      Wardrobecare <codes@wardrobecare.com.ng>
 *                                    (domain already verified in Resend)
 * Optional:
 *  - ADMIN_NOTIFY_EMAIL  fallback recipient for new-order alerts when the
 *                        store's supportEmail setting is empty.
 */

const RESEND_ENDPOINT = 'https://api.resend.com/emails'
const SEND_TIMEOUT_MS = 5000

export type EmailOrderItem = {
  productName: string
  size?: string | null
  color?: string | null
  quantity: number
  unitPrice: number
  totalPrice: number
}

export type EmailOrder = {
  orderNumber: string
  customerName: string
  email: string
  phone?: string | null
  state: string
  city: string
  address: string
  subtotal: number
  deliveryFee: number
  discount?: number
  total: number
  paymentMethod?: string | null
  status?: string
}

export type EmailSendResult = {
  ok: boolean
  skipped?: boolean
  id?: string
  error?: string
}

// ────────────────────────────────────────────────────────────
// Core client
// ────────────────────────────────────────────────────────────

export function emailConfigured(): boolean {
  return !!process.env.RESEND_API_KEY
}

function fromAddress(): string {
  return process.env.EMAIL_FROM || 'Wardrobecare Clothing <onboarding@resend.dev>'
}

/**
 * Detect whether we are running on Cloudflare Workers. The `cloudflare:workers`
 * module only resolves inside the Workers runtime — attempting to import it
 * on Node/Vercel throws synchronously. We cache the result so we only pay
 * the import cost once per process / isolate.
 */
let _runtimeCache: boolean | undefined
async function detectCloudflareWorkers(): Promise<boolean> {
  try {
    await import('cloudflare:workers')
    return true
  } catch {
    return false
  }
}

function baseUrl(): string {
  // Prefer the request host captured at send time (primeBaseUrl) — that way
  // email buttons always match the domain the customer is shopping on
  // (wardrobecare.com.ng), even when NEXTAUTH_URL points elsewhere.
  if (_hostBaseUrl) return _hostBaseUrl
  return (
    process.env.NEXT_PUBLIC_SITE_URL ||
    process.env.NEXTAUTH_URL ||
    'http://localhost:3000'
  ).replace(/\/+$/, '')
}

/**
 * Capture the public base URL from the incoming request's host header.
 * Called once at the top of sendEmail() — the single funnel every template
 * flows through — so all email links match the domain the customer used.
 * Safe anywhere (webhook routes, server actions); no-ops outside a request.
 */
let _hostBaseUrl: string | null = null
export async function primeBaseUrl(): Promise<void> {
  if (_hostBaseUrl) return
  try {
    const { headers } = await import('next/headers')
    const h = await headers()
    const host = h.get('x-forwarded-host')?.split(',')[0]?.trim() || h.get('host')
    if (!host || /localhost|127\.0\.0\.1|\.local$/.test(host)) return
    const proto = h.get('x-forwarded-proto')?.split(',')[0]?.trim() || 'https'
    _hostBaseUrl = `${proto}://${host}`.replace(/\/+$/, '')
  } catch {
    // Not in a request context (e.g. a cron) — fall back to env-based baseUrl().
  }
}

/**
 * Low-level send. Never throws — every failure is captured and logged.
 *
 * Provider order is controlled by the EMAIL_PROVIDER env var:
 *   • "resend"  → Resend HTTP API first; falls back to Gmail SMTP.
 *   • "gmail"   → Gmail SMTP first; falls back to Resend HTTP API.
 *
 * DEFAULT (when EMAIL_PROVIDER is unset):
 *   • On Cloudflare Workers  → "resend"  (Gmail SMTP can't run on Workers)
 *   • On Vercel / Node       → "gmail"   (preserves existing Vercel behaviour
 *                                        until Resend is verified end-to-end
 *                                        on Cloudflare — at which point you
 *                                        can set EMAIL_PROVIDER=resend on
 *                                        Vercel too, or remove this default)
 *
 * The Gmail code path is intentionally NOT removed — it stays available
 * for Vercel and local dev until every email workflow is verified working
 * through Resend on the Cloudflare Worker.
 */
export async function sendEmail(input: {
  to: string
  subject: string
  html: string
  text?: string
  replyTo?: string
}): Promise<EmailSendResult> {
  // Capture the request host so every link inside the templates below
  // points at the storefront domain the customer actually shops on.
  await primeBaseUrl()
  // Detect runtime by attempting to import the Workers-only module.
  // On Cloudflare Workers it succeeds; on Node/Vercel it throws.
  // We cache the result so we only pay the import cost once.
  if (_runtimeCache === undefined) {
    _runtimeCache = await detectCloudflareWorkers()
  }
  const defaultProvider = _runtimeCache ? 'resend' : 'gmail'
  const providerPref = (
    process.env.EMAIL_PROVIDER ||
    defaultProvider
  ).toLowerCase()

  if (providerPref === 'gmail') {
    // ── Gmail-first path (legacy / Node-only) ──
    try {
      const { sendGmail, gmailConfigured } = await import('@/lib/gmail')
      if (gmailConfigured()) {
        const result = await sendGmail({
          to: input.to,
          subject: input.subject,
          html: input.html,
        })
        if (result.ok) {
          console.log(`[email] gmail sent "${input.subject}" → ${input.to}`)
          return { ok: true, id: result.messageId }
        }
        console.error(`[email] gmail failed, falling back to Resend: ${result.error}`)
      }
    } catch (e: any) {
      console.error(`[email] gmail import/send error, falling back to Resend: ${e?.message}`)
    }
    // Fall through to Resend below.
  } else {
    // ── Resend-first path (default, Cloudflare-compatible) ──
    // We try Resend first. If RESEND_API_KEY is missing or the request
    // fails AND Gmail is configured (Node runtime only — Gmail SMTP
    // won't work on Workers but we attempt it anyway so the error
    // is loud and observable during verification), fall back to Gmail.
    if (emailConfigured()) {
      const resendResult = await sendViaResend(input)
      if (resendResult.ok) return resendResult
      // Resend failed — log and try Gmail as last-resort fallback.
      console.error(
        `[email] resend failed (${resendResult.error}); trying Gmail fallback for "${input.subject}" → ${input.to}`,
      )
    } else {
      console.log(
        `[email] resend not configured; trying Gmail fallback for "${input.subject}" → ${input.to}`,
      )
    }
    // Fall through to Gmail attempt below.
  }

  // ── Gmail fallback (only runs when Resend-first path didn't succeed, ──
  //    or Gmail-first path requested via EMAIL_PROVIDER=gmail).
  try {
    const { sendGmail, gmailConfigured } = await import('@/lib/gmail')
    if (gmailConfigured()) {
      const result = await sendGmail({
        to: input.to,
        subject: input.subject,
        html: input.html,
      })
      if (result.ok) {
        console.log(
          `[email] gmail (fallback) sent "${input.subject}" → ${input.to}`,
        )
        return { ok: true, id: result.messageId }
      }
      console.error(`[email] gmail fallback also failed: ${result.error}`)
      return { ok: false, error: result.error || 'gmail-fallback-failed' }
    }
  } catch (e: any) {
    console.error(
      `[email] gmail fallback import/send error: ${e?.message} (this is expected on Cloudflare Workers — Gmail SMTP cannot run there)`,
    )
  }

  console.log(
    `[email] skipped (no provider succeeded): "${input.subject}" → ${input.to}`,
  )
  return { ok: false, skipped: true, error: 'no-provider-succeeded' }
}

/**
 * Resend HTTP API send. Pure fetch — works on Cloudflare Workers.
 * Never throws; failures return { ok: false, error }.
 */
async function sendViaResend(input: {
  to: string
  subject: string
  html: string
  text?: string
  replyTo?: string
}): Promise<EmailSendResult> {
  if (!emailConfigured()) {
    return { ok: false, skipped: true, error: 'resend-not-configured' }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS)

  try {
    const res = await fetch(RESEND_ENDPOINT, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: fromAddress(),
        to: [input.to],
        subject: input.subject,
        html: input.html,
        ...(input.text ? { text: input.text } : {}),
        ...(input.replyTo ? { reply_to: input.replyTo } : {}),
      }),
    })

    if (!res.ok) {
      const body = await res.text().catch(() => '')
      console.error(
        `[email] resend ${res.status} for "${input.subject}" → ${input.to}: ${body.slice(0, 300)}`,
      )
      return { ok: false, error: `resend-${res.status}` }
    }

    const data: any = await res.json().catch(() => ({}))
    console.log(
      `[email] resend sent "${input.subject}" → ${input.to} (id: ${data?.id ?? '?'})`,
    )
    return { ok: true, id: data?.id }
  } catch (e: any) {
    const reason = e?.name === 'AbortError' ? 'timeout' : e?.message
    console.error(`[email] resend failed "${input.subject}" → ${input.to}: ${reason}`)
    return { ok: false, error: String(reason) }
  } finally {
    clearTimeout(timer)
  }
}

// ────────────────────────────────────────────────────────────
// Branding helpers
// ────────────────────────────────────────────────────────────

function naira(amount: number): string {
  return `₦${Number(amount || 0).toLocaleString('en-NG', { maximumFractionDigits: 0 })}`
}

function escapeHtml(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const C = {
  ink: '#121110',
  paper: '#f7f6f3',
  card: '#ffffff',
  muted: '#6f6c66',
  line: '#e9e7e1',
  good: '#1f7a4d',
} as const

function layout(opts: { title: string; preheader?: string; body: string }): string {
  const year = new Date().getFullYear()
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(opts.title)}</title></head>
<body style="margin:0;padding:0;background:${C.paper};font-family:Georgia,'Times New Roman',serif;">
<span style="display:none;max-height:0;overflow:hidden;">${escapeHtml(opts.preheader ?? opts.title)}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.paper};padding:32px 12px;">
<tr><td align="center">
  <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;">

    <!-- Brand bar -->
    <tr><td style="background:${C.ink};padding:28px 40px;text-align:center;">
      <div style="color:#f7f6f3;font-family:Helvetica,Arial,sans-serif;font-size:20px;letter-spacing:6px;font-weight:bold;">WARDROBECARE</div>
      <div style="color:#a8a49c;font-family:Helvetica,Arial,sans-serif;font-size:10px;letter-spacing:3px;margin-top:6px;">CLOTHING &middot; LAGOS</div>
    </td></tr>

    <!-- Body card -->
    <tr><td style="background:${C.card};border:1px solid ${C.line};border-top:none;padding:40px;">
      <h1 style="margin:0 0 8px;color:${C.ink};font-family:Helvetica,Arial,sans-serif;font-size:22px;font-weight:bold;">${escapeHtml(opts.title)}</h1>
      ${opts.body}
    </td></tr>

    <!-- Footer -->
    <tr><td style="padding:24px 8px;text-align:center;">
      <div style="color:${C.muted};font-family:Helvetica,Arial,sans-serif;font-size:11px;line-height:18px;">
        &copy; ${year} Wardrobecare Clothing &middot; Your #1 Personal Shopper for distinguished men's fashion<br>
        Questions? Reply to this email or reach us on WhatsApp &middot; <a href="${baseUrl()}/track-order" style="color:${C.ink};">Track your order</a>
      </div>
    </td></tr>

  </table>
</td></tr>
</table>
</body>
</html>`
}

function button(href: string, label: string): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:24px auto 4px;"><tr>
<td style="background:${C.ink};border-radius:3px;">
  <a href="${href}" style="display:inline-block;padding:13px 34px;color:#f7f6f3;font-family:Helvetica,Arial,sans-serif;font-size:13px;letter-spacing:2px;text-decoration:none;">${escapeHtml(label)}</a>
</td></tr></table>`
}

function itemsTable(items: EmailOrderItem[]): string {
  const rows = items.map((it) => {
    const variant = [it.size, it.color].filter(Boolean).join(' / ')
    return `<tr>
  <td style="padding:10px 0;border-bottom:1px solid ${C.line};color:${C.ink};font-family:Helvetica,Arial,sans-serif;font-size:13px;">
    ${escapeHtml(it.productName)}${variant ? `<span style="color:${C.muted};"> &nbsp;(${escapeHtml(variant)})</span>` : ''}
    <span style="color:${C.muted};"> &nbsp;&times;${it.quantity}</span>
  </td>
  <td align="right" style="padding:10px 0;border-bottom:1px solid ${C.line};color:${C.ink};font-family:Helvetica,Arial,sans-serif;font-size:13px;white-space:nowrap;">${naira(it.totalPrice)}</td>
</tr>`
  })
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows.join('')}</table>`
}

function totalsBlock(order: EmailOrder): string {
  const discount = order.discount && order.discount > 0
    ? `<tr><td style="padding:4px 0;color:${C.muted};font-family:Helvetica,Arial,sans-serif;font-size:13px;">Discount</td>
       <td align="right" style="padding:4px 0;color:${C.good};font-family:Helvetica,Arial,sans-serif;font-size:13px;">&minus;${naira(order.discount)}</td></tr>`
    : ''
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:16px;">
  <tr><td style="padding:4px 0;color:${C.muted};font-family:Helvetica,Arial,sans-serif;font-size:13px;">Subtotal</td>
      <td align="right" style="padding:4px 0;color:${C.ink};font-family:Helvetica,Arial,sans-serif;font-size:13px;">${naira(order.subtotal)}</td></tr>
  ${discount}
  <tr><td style="padding:4px 0;color:${C.muted};font-family:Helvetica,Arial,sans-serif;font-size:13px;">Delivery</td>
      <td align="right" style="padding:4px 0;color:${C.ink};font-family:Helvetica,Arial,sans-serif;font-size:13px;">${order.deliveryFee > 0 ? naira(order.deliveryFee) : 'Free'}</td></tr>
  <tr><td style="padding:12px 0 0;border-top:2px solid ${C.ink};color:${C.ink};font-family:Helvetica,Arial,sans-serif;font-size:15px;font-weight:bold;">Total</td>
      <td align="right" style="padding:12px 0 0;border-top:2px solid ${C.ink};color:${C.ink};font-family:Helvetica,Arial,sans-serif;font-size:15px;font-weight:bold;">${naira(order.total)}</td></tr>
</table>`
}

function addressBlock(order: EmailOrder): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:24px;background:${C.paper};border:1px solid ${C.line};">
  <tr><td style="padding:16px 20px;font-family:Helvetica,Arial,sans-serif;font-size:12px;line-height:20px;color:${C.muted};">
    <strong style="color:${C.ink};letter-spacing:1px;">DELIVERING TO</strong><br>
    ${escapeHtml(order.customerName)}<br>
    ${escapeHtml(order.address)}, ${escapeHtml(order.city)}, ${escapeHtml(order.state)}<br>
    ${escapeHtml(order.phone ?? '')}
  </td></tr>
</table>`
}

function paragraph(text: string): string {
  return `<p style="margin:8px 0 20px;color:${C.muted};font-family:Helvetica,Arial,sans-serif;font-size:14px;line-height:22px;">${text}</p>`
}

function orderBadge(orderNumber: string): string {
  return `<div style="margin:0 0 20px;color:${C.ink};font-family:Helvetica,Arial,sans-serif;font-size:13px;letter-spacing:1px;">
    <span style="background:${C.paper};border:1px solid ${C.line};padding:6px 14px;">ORDER ${escapeHtml(orderNumber)}</span>
  </div>`
}

// ────────────────────────────────────────────────────────────
// 1. Order confirmation (fires on order creation)
// ────────────────────────────────────────────────────────────

export async function sendOrderConfirmation(
  order: EmailOrder,
  items: EmailOrderItem[],
  replyTo?: string,
): Promise<EmailSendResult> {
  const payNote =
    order.paymentMethod === 'WHATSAPP'
      ? 'One of our stylists will contact you on WhatsApp to arrange payment and delivery.'
      : order.paymentMethod === 'BANK_TRANSFER'
        ? 'Kindly make your transfer using the bank details on your invoice — we will confirm and dispatch as soon as your payment lands.'
        : 'Complete your payment via the secure Paystack checkout — you will receive a receipt the moment it succeeds.'
  const html = layout({
    title: `Thank you, ${order.customerName.split(' ')[0]} — your order is confirmed`,
    preheader: `Order ${order.orderNumber} received — ${naira(order.total)}`,
    body: `
      ${orderBadge(order.orderNumber)}
      ${paragraph(`We have received your order and our team is already preparing it. ${payNote}`)}
      ${itemsTable(items)}
      ${totalsBlock(order)}
      ${addressBlock(order)}
      ${button(`${baseUrl()}/track-order`, 'TRACK YOUR ORDER')}
    `,
  })
  return sendEmail({
    to: order.email,
    subject: `Order ${order.orderNumber} confirmed — Wardrobecare Clothing`,
    html,
    replyTo,
  })
}

// ────────────────────────────────────────────────────────────
// 2. Payment receipt (fires when payment is confirmed)
// ────────────────────────────────────────────────────────────

export async function sendPaymentReceipt(
  order: EmailOrder,
  items: EmailOrderItem[],
  payment?: { reference?: string | null; paidAt?: Date | null },
  replyTo?: string,
): Promise<EmailSendResult> {
  const html = layout({
    title: 'Payment confirmed — thank you',
    preheader: `We received ${naira(order.total)} for order ${order.orderNumber}`,
    body: `
      ${orderBadge(order.orderNumber)}
      ${paragraph(`Your payment of <strong style="color:${C.ink};">${naira(order.total)}</strong> was received successfully${
        payment?.paidAt ? ` on ${payment.paidAt.toUTCString()}` : ''
      }. Your order is now being prepared for dispatch.`)}
      ${itemsTable(items)}
      ${totalsBlock(order)}
      ${
        payment?.reference
          ? `<p style="margin:20px 0 0;color:${C.muted};font-family:Helvetica,Arial,sans-serif;font-size:12px;">Payment reference: <span style="color:${C.ink};">${escapeHtml(payment.reference)}</span></p>`
          : ''
      }
      ${addressBlock(order)}
      ${button(`${baseUrl()}/track-order`, 'TRACK YOUR ORDER')}
    `,
  })
  return sendEmail({
    to: order.email,
    subject: `Receipt for order ${order.orderNumber} — payment confirmed`,
    html,
    replyTo,
  })
}

// ────────────────────────────────────────────────────────────
// 3. Order status change (fires when admin moves an order through
//    the fulfilment pipeline — Processing / Packed / Shipped /
//    Out for delivery / Delivered / Cancelled)
// ────────────────────────────────────────────────────────────

/** Copy per status — title + one-line body. */
function statusCopy(status: string): { title: string; line: string } {
  switch (status) {
    case 'PROCESSING':
      return {
        title: 'Your order is being prepared',
        line: 'Our team is picking and packing your pieces right now — we will let you know the moment it leaves us.',
      }
    case 'PACKED':
      return {
        title: 'Your order is packed',
        line: 'Everything is boxed up and waiting for dispatch. Expect the next update when it is on its way to you.',
      }
    case 'READY_FOR_DISPATCH':
    case 'CONFIRMED':
      return {
        title: 'Your order is ready for dispatch',
        line: 'Your parcel is packed and queued for dispatch. Our support line will follow up on WhatsApp with the delivery arrangement.',
      }
    case 'SHIPPED':
      return {
        title: 'Your order is on the way',
        line: 'Your parcel has left our studio and is on its way to you. Expected delivery: 2–5 business days depending on your location.',
      }
    case 'OUT_FOR_DELIVERY':
      return {
        title: 'Your order is out for delivery',
        line: 'Your parcel is with the delivery rider today — please keep your phone reachable so the rider can reach you.',
      }
    case 'DELIVERED':
      return {
        title: 'Delivered — thank you for shopping with us',
        line: 'Your order has been delivered. If anything is not as expected, reply to this email within 48 hours and we will make it right.',
      }
    case 'CANCELLED':
      return {
        title: 'Your order has been cancelled',
        line: 'This order has been cancelled on our side. If you were not expecting this or believe it is a mistake, reply to this email straight away.',
      }
    default:
      return { title: 'Update on your order', line: `Status: ${status}.` }
  }
}

export async function sendOrderStatusUpdate(
  order: EmailOrder,
  items: EmailOrderItem[],
  update: { status: string; note?: string | null; trackingNumber?: string | null; carrier?: string | null },
  replyTo?: string,
): Promise<EmailSendResult> {
  const copy = statusCopy(update.status)
  const trackingBlock = update.trackingNumber
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:20px 0;background:${C.paper};border:1px solid ${C.line};">
        <tr><td style="padding:16px 20px;font-family:Helvetica,Arial,sans-serif;font-size:13px;color:${C.muted};">
          <strong style="color:${C.ink};letter-spacing:1px;">TRACKING</strong><br>
          ${update.carrier ? `${escapeHtml(update.carrier)} &nbsp;&middot;&nbsp; ` : ''}
          <span style="color:${C.ink};font-size:15px;">${escapeHtml(update.trackingNumber)}</span>
        </td></tr>
      </table>`
    : ''
  const noteBlock = update.note
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:20px 0;background:${C.paper};border:1px solid ${C.line};">
        <tr><td style="padding:16px 20px;font-family:Helvetica,Arial,sans-serif;font-size:13px;line-height:20px;color:${C.muted};">
          <strong style="color:${C.ink};letter-spacing:1px;">NOTE FROM OUR TEAM</strong><br>
          ${escapeHtml(update.note)}
        </td></tr>
      </table>`
    : ''
  const html = layout({
    title: copy.title,
    preheader: `Order ${order.orderNumber} — ${copy.title}`,
    body: `
      ${orderBadge(order.orderNumber)}
      ${paragraph(copy.line)}
      ${trackingBlock}
      ${noteBlock}
      ${items.length ? itemsTable(items) : ''}
      ${button(`${baseUrl()}/track-order`, 'TRACK YOUR ORDER')}
    `,
  })
  return sendEmail({
    to: order.email,
    subject: `${copy.title} — order ${order.orderNumber}`,
    html,
    replyTo,
  })
}

// ────────────────────────────────────────────────────────────
// 4. Shipping / tracking update (fires when admin adds tracking)
// ────────────────────────────────────────────────────────────

export async function sendTrackingUpdate(
  order: EmailOrder,
  tracking: { trackingNumber?: string; trackingUrl?: string; carrier?: string },
  replyTo?: string,
): Promise<EmailSendResult> {
  const carrierLine = tracking.carrier ? ` with ${escapeHtml(tracking.carrier)}` : ''
  const trackingBlock = tracking.trackingNumber
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:20px 0;background:${C.paper};border:1px solid ${C.line};">
        <tr><td style="padding:16px 20px;font-family:Helvetica,Arial,sans-serif;font-size:13px;color:${C.muted};">
          <strong style="color:${C.ink};letter-spacing:1px;">TRACKING</strong><br>
          ${tracking.carrier ? `${escapeHtml(tracking.carrier)} &nbsp;&middot;&nbsp; ` : ''}
          <span style="color:${C.ink};font-size:15px;">${escapeHtml(tracking.trackingNumber)}</span>
        </td></tr>
      </table>`
    : ''
  const html = layout({
    title: 'Your order is on the way',
    preheader: `Order ${order.orderNumber} has been dispatched`,
    body: `
      ${orderBadge(order.orderNumber)}
      ${paragraph(`Great news — your order has been dispatched${carrierLine} and is on its way to you.`)}
      ${trackingBlock}
      ${paragraph(`Expected delivery: <strong style="color:${C.ink};">2&ndash;5 business days</strong> depending on your location. Our support line will follow up on WhatsApp on the day of delivery.`)}
      ${tracking.trackingUrl ? button(tracking.trackingUrl, 'TRACK PARCEL') : button(`${baseUrl()}/track-order`, 'TRACK YOUR ORDER')}
    `,
  })
  return sendEmail({
    to: order.email,
    subject: `Your Wardrobecare order ${order.orderNumber} is on the way`,
    html,
    replyTo,
  })
}

// ────────────────────────────────────────────────────────────
// 5. Refund confirmation (fires after a successful refund)
// ────────────────────────────────────────────────────────────

export async function sendRefundConfirmation(
  order: EmailOrder,
  refund: { amount: number; reason?: string; full: boolean },
  replyTo?: string,
): Promise<EmailSendResult> {
  const html = layout({
    title: 'Your refund has been processed',
    preheader: `Refund of ${naira(refund.amount)} for order ${order.orderNumber}`,
    body: `
      ${orderBadge(order.orderNumber)}
      ${paragraph(`We have processed a refund of <strong style="color:${C.ink};">${naira(refund.amount)}</strong> for your order${
        refund.reason ? ` — reason: ${escapeHtml(refund.reason)}` : ''
      }. ${refund.full ? 'This is a full refund for the order.' : 'This is a partial refund for the returned items.'}`)}
      ${paragraph(`Refunds to cards typically appear within <strong style="color:${C.ink};">5&ndash;10 business days</strong>, depending on your bank. If you do not see it by then, reply to this email and we will trace it with Paystack immediately.`)}
      ${paragraph(`We are sorry this purchase did not work out, and we appreciate your patience.`)}
    `,
  })
  return sendEmail({
    to: order.email,
    subject: `Refund processed for order ${order.orderNumber} — Wardrobecare Clothing`,
    html,
    replyTo,
  })
}

// ────────────────────────────────────────────────────────────
// 6. Internal new-order alert (to the store owner)
// ────────────────────────────────────────────────────────────

export async function notifyAdminNewOrder(
  order: EmailOrder,
  items: EmailOrderItem[],
  adminEmail: string | null | undefined,
): Promise<EmailSendResult> {
  const target = adminEmail || process.env.ADMIN_NOTIFY_EMAIL
  if (!target) {
    console.log('[email] admin alert skipped (no supportEmail / ADMIN_NOTIFY_EMAIL)')
    return { ok: false, skipped: true, error: 'no-admin-email' }
  }
  const html = layout({
    title: `New order ${order.orderNumber} — ${naira(order.total)}`,
    preheader: `${order.customerName} placed a ${naira(order.total)} order`,
    body: `
      ${orderBadge(order.orderNumber)}
      ${paragraph(`<strong style="color:${C.ink};">${escapeHtml(order.customerName)}</strong> just placed an order via
        ${order.paymentMethod === 'WHATSAPP' ? 'WhatsApp' : 'Paystack checkout'}.`) }
      ${itemsTable(items)}
      ${totalsBlock(order)}
      ${addressBlock(order)}
      ${button(`${baseUrl()}/admin/orders`, 'OPEN ADMIN CONSOLE')}
    `,
  })
  return sendEmail({
    to: target,
    subject: `🔔 New order ${order.orderNumber} — ${naira(order.total)}`,
    html,
  })
}

// ────────────────────────────────────────────────────────────
// 7. Service enquiry alert (to the store owner)
// ────────────────────────────────────────────────────────────

export async function notifyAdminServiceEnquiry(input: {
  enquiryNumber: string
  customerName: string
  email: string
  phone: string
  serviceSlug: string
  serviceName: string
  message: string
  occasion?: string | null
  preferredDate?: string | null
  location?: string | null
  budget?: string | null
}, adminEmail: string | null | undefined): Promise<EmailSendResult> {
  const target = adminEmail || process.env.ADMIN_NOTIFY_EMAIL || process.env.GMAIL_USER
  if (!target) {
    console.log('[email] service enquiry alert skipped (no admin email)')
    return { ok: false, skipped: true, error: 'no-admin-email' }
  }

  const details = [
    input.occasion && `<strong>Occasion:</strong> ${escapeHtml(input.occasion)}`,
    input.preferredDate && `<strong>Preferred date:</strong> ${escapeHtml(input.preferredDate)}`,
    input.location && `<strong>Location:</strong> ${escapeHtml(input.location)}`,
    input.budget && `<strong>Budget:</strong> ${escapeHtml(input.budget)}`,
  ].filter(Boolean).join('<br>')

  const html = layout({
    title: `New ${input.serviceName} enquiry — ${input.enquiryNumber}`,
    preheader: `${input.customerName} requested ${input.serviceName}`,
    body: `
      <div style="margin:0 0 20px;color:${C.ink};font-family:Helvetica,Arial,sans-serif;font-size:13px;letter-spacing:1px;">
        <span style="background:${C.paper};border:1px solid ${C.line};padding:6px 14px;">ENQUIRY ${escapeHtml(input.enquiryNumber)}</span>
      </div>
      <p style="margin:8px 0 20px;color:${C.muted};font-family:Helvetica,Arial,sans-serif;font-size:14px;line-height:22px;">
        <strong style="color:${C.ink};">${escapeHtml(input.customerName)}</strong> just submitted a
        <strong style="color:${C.ink};">${escapeHtml(input.serviceName)}</strong> enquiry.
      </p>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:16px 0;background:${C.paper};border:1px solid ${C.line};">
        <tr><td style="padding:16px 20px;font-family:Helvetica,Arial,sans-serif;font-size:13px;line-height:20px;color:${C.muted};">
          <strong style="color:${C.ink};letter-spacing:1px;">CONTACT</strong><br>
          ${escapeHtml(input.customerName)}<br>
          ${escapeHtml(input.email)}<br>
          ${escapeHtml(input.phone)}
        </td></tr>
      </table>
      ${details ? `<p style="margin:12px 0;color:${C.muted};font-family:Helvetica,Arial,sans-serif;font-size:13px;line-height:20px;">${details}</p>` : ''}
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:16px 0;background:${C.paper};border:1px solid ${C.line};">
        <tr><td style="padding:16px 20px;font-family:Helvetica,Arial,sans-serif;font-size:13px;line-height:20px;color:${C.muted};">
          <strong style="color:${C.ink};letter-spacing:1px;">MESSAGE</strong><br>
          ${escapeHtml(input.message)}
        </td></tr>
      </table>
      ${button(`${baseUrl()}/admin/services/enquiries`, 'VIEW ENQUIRY')}
    `,
  })
  return sendEmail({
    to: target,
    subject: `🔔 New ${input.serviceName} enquiry — ${input.enquiryNumber}`,
    html,
  })
}

// ────────────────────────────────────────────────────────────
// 8. Sale/Deal campaign approval workflow alerts
//    (merchandiser submits → owner approves, or sends back)
// ────────────────────────────────────────────────────────────

/** Shared campaign summary block for the approval emails. */
function saleSummaryBlock(input: {
  saleName: string
  kind: string
  itemCount: number
  defaultPct: number
  startsAt?: string | null
  endsAt?: string | null
}): string {
  const schedule = [
    input.startsAt && `<strong>Starts:</strong> ${saleDateTime(input.startsAt)}`,
    input.endsAt && `<strong>Ends:</strong> ${saleDateTime(input.endsAt)}`,
  ].filter(Boolean).join('<br>')
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:16px 0;background:${C.paper};border:1px solid ${C.line};">
    <tr><td style="padding:16px 20px;font-family:Helvetica,Arial,sans-serif;font-size:13px;line-height:20px;color:${C.muted};">
      <strong style="color:${C.ink};letter-spacing:1px;">CAMPAIGN</strong><br>
      ${escapeHtml(input.saleName)}<br>
      ${input.itemCount} product${input.itemCount === 1 ? '' : 's'} &middot; up to ${input.defaultPct}% off &middot; ${escapeHtml(String(input.kind).toLowerCase())}
      ${schedule ? `<br>${schedule}` : ''}
    </td></tr>
  </table>`
}

/** "12 Feb 2026, 2:30 pm" style for emails; falls back to the raw value. */
function saleDateTime(iso?: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (isNaN(d.getTime())) return String(iso)
  return d.toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })
}

/**
 * Owner alert: a merchandiser submitted a sale/deal campaign for approval.
 * Nothing goes live until the owner opens the campaign and presses
 * "Approve & Publish".
 */
export async function notifyOwnersSaleSubmitted(
  input: {
    saleId: string
    saleName: string
    kind: string
    itemCount: number
    defaultPct: number
    startsAt?: string | null
    endsAt?: string | null
    submittedBy: string
  },
  adminEmail: string | null | undefined,
): Promise<EmailSendResult> {
  const target = adminEmail || process.env.ADMIN_NOTIFY_EMAIL
  if (!target) {
    console.log('[email] sale approval alert skipped (no admin email)')
    return { ok: false, skipped: true, error: 'no-admin-email' }
  }
  const html = layout({
    title: `Campaign "${input.saleName}" needs your approval`,
    preheader: `${input.submittedBy} submitted "${input.saleName}" for approval`,
    body: `
      <div style="margin:0 0 20px;color:${C.ink};font-family:Helvetica,Arial,sans-serif;font-size:13px;letter-spacing:1px;">
        <span style="background:#fff3d6;border:1px solid ${C.line};padding:6px 14px;">PENDING APPROVAL</span>
      </div>
      <p style="margin:8px 0 20px;color:${C.muted};font-family:Helvetica,Arial,sans-serif;font-size:14px;line-height:22px;">
        <strong style="color:${C.ink};">${escapeHtml(input.submittedBy)}</strong> submitted a campaign for your approval.
        It stays offline — customers see no changes — until you approve it.
      </p>
      ${saleSummaryBlock(input)}
      ${button(`${baseUrl()}/admin/sales/${input.saleId}`, 'REVIEW & APPROVE')}
      <p style="margin:16px 0 0;color:${C.muted};font-family:Helvetica,Arial,sans-serif;font-size:12px;line-height:18px;">
        Open the campaign and press <strong style="color:${C.ink};">Approve &amp; Publish</strong> to take it live,
        or <strong style="color:${C.ink};">Send back</strong> to return it to the merchandiser with a note on what to fix.
      </p>
    `,
  })
  return sendEmail({
    to: target,
    subject: `Approval needed: campaign "${input.saleName}" is waiting`,
    html,
  })
}

/**
 * Creator alert: the owner approved the campaign — it is now live
 * (or scheduled for its start date).
 */
export async function notifySaleApproved(
  input: {
    saleId: string
    saleName: string
    kind: string
    itemCount: number
    defaultPct: number
    startsAt?: string | null
    endsAt?: string | null
    liveLabel: string
    approvedBy: string
  },
  creatorEmail: string,
): Promise<EmailSendResult> {
  const html = layout({
    title: `Campaign "${input.saleName}" approved`,
    preheader: `Approved by ${input.approvedBy} — now ${input.liveLabel}`,
    body: `
      <div style="margin:0 0 20px;color:${C.ink};font-family:Helvetica,Arial,sans-serif;font-size:13px;letter-spacing:1px;">
        <span style="background:#e6f4ec;border:1px solid ${C.line};padding:6px 14px;">APPROVED — ${escapeHtml(input.liveLabel.toUpperCase())}</span>
      </div>
      <p style="margin:8px 0 20px;color:${C.muted};font-family:Helvetica,Arial,sans-serif;font-size:14px;line-height:22px;">
        <strong style="color:${C.ink};">${escapeHtml(input.approvedBy)}</strong> approved your campaign.
        It is now <strong style="color:${C.good};">${escapeHtml(input.liveLabel)}</strong> on the store.
      </p>
      ${saleSummaryBlock(input)}
      ${button(`${baseUrl()}/admin/sales/${input.saleId}/results`, 'VIEW RESULTS')}
    `,
  })
  return sendEmail({
    to: creatorEmail,
    subject: `Approved: campaign "${input.saleName}" is now ${input.liveLabel}`,
    html,
  })
}

/**
 * Creator alert: the owner sent the campaign back to draft with a note
 * explaining what to fix.
 */
export async function notifySaleSentBack(
  input: {
    saleId: string
    saleName: string
    kind: string
    itemCount: number
    defaultPct: number
    note: string
    sentBackBy: string
  },
  creatorEmail: string,
): Promise<EmailSendResult> {
  const html = layout({
    title: `Campaign "${input.saleName}" was sent back`,
    preheader: `${input.sentBackBy} asked for changes before approval`,
    body: `
      <div style="margin:0 0 20px;color:${C.ink};font-family:Helvetica,Arial,sans-serif;font-size:13px;letter-spacing:1px;">
        <span style="background:#fdeaea;border:1px solid ${C.line};padding:6px 14px;">SENT BACK TO DRAFT</span>
      </div>
      <p style="margin:8px 0 20px;color:${C.muted};font-family:Helvetica,Arial,sans-serif;font-size:14px;line-height:22px;">
        <strong style="color:${C.ink};">${escapeHtml(input.sentBackBy)}</strong> reviewed your campaign and sent it back for changes.
        It is a draft again — fix the note below, then resubmit it for approval.
      </p>
      ${saleSummaryBlock(input)}
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:16px 0;background:${C.paper};border:1px solid ${C.line};">
        <tr><td style="padding:16px 20px;font-family:Helvetica,Arial,sans-serif;font-size:13px;line-height:20px;color:${C.muted};">
          <strong style="color:${C.ink};letter-spacing:1px;">WHAT TO FIX</strong><br>
          ${escapeHtml(input.note)}
        </td></tr>
      </table>
      ${button(`${baseUrl()}/admin/sales/${input.saleId}`, 'OPEN CAMPAIGN')}
    `,
  })
  return sendEmail({
    to: creatorEmail,
    subject: `Changes needed: campaign "${input.saleName}" was sent back`,
    html,
  })
}

// ────────────────────────────────────────────────────────────
// Email verification
// ────────────────────────────────────────────────────────────

/**
 * Send a welcome + email-verification email to a newly-registered customer.
 *
 * The link carries an opaque token that the customer clicks to confirm
 * ownership of the address. The token is stored in the VerificationToken
 * table (identifier = the lowercase email, expires = 24h from now).
 *
 * @param input.to       The customer's email
 * @param input.name     The customer's name (best-effort personalisation)
 * @param input.token    The opaque verification token (already written to VerificationToken by the caller)
 * @returns              EmailSendResult — never throws
 */
export async function sendVerificationEmail(input: {
  to: string
  name?: string | null
  token: string
}): Promise<EmailSendResult> {
  const verifyUrl = `${baseUrl()}/account/verify?token=${encodeURIComponent(input.token)}`
  const firstName = (input.name || '').split(' ')[0] || 'there'

  const html = layout({
    title: 'Welcome to Wardrobecare — please confirm your email',
    preheader: 'One quick step to activate your account',
    body: `
      <p style="margin:8px 0 16px;color:${C.muted};font-family:Helvetica,Arial,sans-serif;font-size:14px;line-height:22px;">
        Hi ${escapeHtml(firstName)},
      </p>
      <p style="margin:8px 0 16px;color:${C.muted};font-family:Helvetica,Arial,sans-serif;font-size:14px;line-height:22px;">
        Welcome to Wardrobecare Clothing — your #1 personal shopper for distinguished men's fashion.
        To finish setting up your account and start shopping, please confirm your email address:
      </p>
      ${button(verifyUrl, 'CONFIRM MY EMAIL')}
      <p style="margin:16px 0 8px;color:${C.muted};font-family:Helvetica,Arial,sans-serif;font-size:12px;line-height:18px;">
        Or paste this link into your browser:<br>
        <a href="${verifyUrl}" style="color:${C.ink};word-break:break-all;">${verifyUrl}</a>
      </p>
      <p style="margin:24px 0 8px;color:${C.muted};font-family:Helvetica,Arial,sans-serif;font-size:11px;line-height:16px;">
        This link expires in 24 hours. If you didn't create an account with us, you can safely ignore this email.
      </p>
    `,
  })

  return sendEmail({
    to: input.to,
    subject: 'Welcome to Wardrobecare — please confirm your email',
    html,
  })
}

/**
 * Send a "your email was verified" confirmation email.
 */
export async function sendVerificationSuccessEmail(input: {
  to: string
  name?: string | null
}): Promise<EmailSendResult> {
  const firstName = (input.name || '').split(' ')[0] || 'there'
  const html = layout({
    title: 'Your email is verified — welcome to Wardrobecare',
    preheader: 'Your account is ready',
    body: `
      <p style="margin:8px 0 16px;color:${C.muted};font-family:Helvetica,Arial,sans-serif;font-size:14px;line-height:22px;">
        Hi ${escapeHtml(firstName)},
      </p>
      <p style="margin:8px 0 16px;color:${C.muted};font-family:Helvetica,Arial,sans-serif;font-size:14px;line-height:22px;">
        Your email address has been verified and your Wardrobecare account is now fully active.
        You can sign in and start shopping.
      </p>
      ${button(`${baseUrl()}/account/login`, 'SIGN IN')}
      <p style="margin:24px 0 8px;color:${C.muted};font-family:Helvetica,Arial,sans-serif;font-size:11px;line-height:16px;">
        If you didn't create this account, please reply to this email so we can investigate.
      </p>
    `,
  })
  return sendEmail({
    to: input.to,
    subject: 'Your Wardrobecare account is verified',
    html,
  })
}

// ────────────────────────────────────────────────────────────
// 9. Diagnostics + admin test send
//    (order-notification health: is the provider configured on
//     this deployment, and can it actually deliver?)
// ────────────────────────────────────────────────────────────

export type EmailDiagnostics = {
  provider: string                  // resolved provider preference
  runtime: 'cloudflare-workers' | 'node'
  resendConfigured: boolean         // RESEND_API_KEY present
  emailFrom: string                 // from address in use
  gmailConfigured: boolean          // legacy SMTP fallback usable
  adminNotifyEmail: string | null   // ADMIN_NOTIFY_EMAIL env
  supportEmail: string | null       // AdminSettings.supportEmail (passed in)
  hostBaseUrl: string | null         // request-host base captured for links
}

/** Read-only config snapshot — never reveals secret values. */
export async function emailDiagnostics(supportEmail?: string | null): Promise<EmailDiagnostics> {
  if (_runtimeCache === undefined) {
    _runtimeCache = await detectCloudflareWorkers()
  }
  let gmailOk = false
  try {
    const { gmailConfigured } = await import('@/lib/gmail')
    gmailOk = !!gmailConfigured()
  } catch {
    gmailOk = false
  }
  return {
    provider: (process.env.EMAIL_PROVIDER || (_runtimeCache ? 'resend' : 'gmail')).toLowerCase(),
    runtime: _runtimeCache ? 'cloudflare-workers' : 'node',
    resendConfigured: emailConfigured(),
    emailFrom: fromAddress(),
    gmailConfigured: gmailOk,
    adminNotifyEmail: process.env.ADMIN_NOTIFY_EMAIL || null,
    supportEmail: supportEmail || null,
    hostBaseUrl: _hostBaseUrl,
  }
}

/** Admin-triggered test email — proves the pipeline end-to-end. */
export async function sendTestEmail(to: string): Promise<EmailSendResult> {
  const html = layout({
    title: 'Test email — order notifications',
    preheader: 'This is a test of the Wardrobecare order notification pipeline',
    body: `
      ${paragraph('This is a test message sent from the Wardrobecare admin console. It proves that the email pipeline used for order confirmations, payment receipts and delivery updates is configured and delivering on this deployment.')}
      ${paragraph('If you received this, order notification emails will reach your customers too.')}
      ${button(`${baseUrl()}/track-order`, 'VIEW TRACK ORDER PAGE')}
    `,
  })
  return sendEmail({
    to,
    subject: 'Wardrobecare test email — order notification pipeline',
    html,
  })
}
