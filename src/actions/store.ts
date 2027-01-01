'use server'
import { getDb } from '@/lib/db-lazy'
import { query, queryOne, num } from '@/lib/db-pg'

import { generateOrderNumber, calculateDeliveryFee } from '@/lib/format'
import { initializePaystackTransaction, verifyPaystackTransaction } from '@/lib/paystack/server'
import { getSession } from '@/lib/session'
import { requireStaffWithPermission } from '@/lib/permissions'
import { auditLog, diffChangedFields, describeChanges } from '@/lib/audit'
import { z } from 'zod'
import { revalidatePath } from 'next/cache'
// Resilient Prisma select constants — list only pre-existing columns so
// queries work whether or not the SEO Manager migration has been applied.
import { PRODUCT_SELECT_BASE, CATEGORY_SELECT_BASE } from '@/lib/queries'
import { invalidateReadCache } from '@/lib/ttl-cache'
import { headers } from 'next/headers'
import { rateLimit, clientIpFromHeaders } from '@/lib/rate-limit'
import {
  sendOrderConfirmation,
  sendPaymentReceipt,
  sendOrderStatusUpdate,
  notifyAdminNewOrder,
  notifyAdminServiceEnquiry,
  type EmailOrder,
  type EmailOrderItem,
} from '@/lib/email'
import { notifyOwnerNewOrder } from '@/lib/sms'

// ============================================================
// CART — server-side line persistence (used after server verification)
// ============================================================

export type CartLineInput = {
  productId: string
  variantId?: string | null
  size?: string | null
  quantity: number
}

export async function getCartLinesWithProducts(lines: CartLineInput[]) {
  if (!lines.length) return []
  // Fetch products via raw pg with images, variants, and category in one query each.
  const productIds = lines.map((l) => l.productId)
  const products = await query<any>(`
    SELECT
      p.id, p.name, p.slug, p.price, p."salePrice", p.sku, p."categoryId",
      p.published, p.featured, p."outOfStock", p.status,
      c.name AS "categoryName",
      COALESCE((
        SELECT json_agg(json_build_object('id', pi.id, 'url', CASE WHEN pi.url LIKE 'data:%' THEN '/api/product-images/' || pi.id ELSE pi.url END, 'altText', pi."altText", 'position', pi.position, 'productId', pi."productId") ORDER BY pi.position ASC)
        FROM "ProductImage" pi WHERE pi."productId" = p.id
      ), '[]') AS images,
      COALESCE((
        SELECT json_agg(json_build_object('id', pv.id, 'size', pv.size, 'sku', pv.sku, 'price', pv.price, 'stock', pv.stock, 'color', pv.color))
        FROM "ProductVariant" pv WHERE pv."productId" = p.id
      ), '[]') AS variants
    FROM "Product" p
    LEFT JOIN "Category" c ON c.id = p."categoryId"
    WHERE p.id = ANY($1::text[])
  `, [productIds])

  // Coerce numeric fields (pg returns them as strings)
  for (const p of products) {
    p.price = num(p.price)
    p.salePrice = p.salePrice != null ? num(p.salePrice) : null
    p.images = Array.isArray(p.images) ? p.images : []
    p.variants = Array.isArray(p.variants) ? p.variants.map((v: any) => ({
      ...v,
      price: v.price != null ? num(v.price) : null,
      stock: num(v.stock),
    })) : []
    p.category = p.categoryName ? { name: p.categoryName } : null
  }

  // Get campaign prices for all products in the cart
  const { batchCurrentPrices } = await import('@/lib/pricing')
  const priceMap = await batchCurrentPrices(products.map((p) => ({ id: p.id, price: p.price, salePrice: p.salePrice })))

  return lines
    .map((line) => {
      const p = products.find((p) => p.id === line.productId)
      if (!p) return null
      const variant = line.variantId ? p.variants.find((v) => v.id === line.variantId) : undefined

      // Use campaign price if available, otherwise manual salePrice, otherwise normal price
      const campaignPrice = priceMap.get(p.id)
      let price: number
      let originalPrice: number | undefined

      if (campaignPrice?.isCampaignPrice) {
        // Campaign price takes priority
        price = campaignPrice.price
        originalPrice = p.price // always show original when campaign-discounted
      } else {
        price = variant?.price ?? p.salePrice ?? p.price
        originalPrice = p.salePrice && p.salePrice < p.price ? p.price : undefined
      }

      return {
        ...line,
        name: p.name,
        slug: p.slug,
        price,
        originalPrice,
        image: p.images[0]?.url,
        sku: variant?.sku ?? p.sku,
        inStock: variant ? variant.stock > 0 : p.variants.some((v) => v.stock > 0),
        maxQuantity: variant?.stock ?? Math.max(...p.variants.map((v) => v.stock), 0),
        categoryId: p.categoryId,
        categoryName: p.category?.name,
        // Campaign metadata for display
        isCampaignPrice: campaignPrice?.isCampaignPrice ?? false,
        campaignDiscountPct: campaignPrice?.discountPct ?? 0,
        dealReason: campaignPrice?.dealReason,
      }
    })
    .filter(Boolean) as any[]
}

// ============================================================
// NEWSLETTER
// ============================================================

const newsletterSchema = z.object({
  email: z.string().email(),
  name: z.string().optional(),
})

export async function subscribeToNewsletter(formData: FormData) {
  const parsed = newsletterSchema.safeParse({
    email: formData.get('email'),
    name: formData.get('name') || undefined,
  })
  if (!parsed.success) {
    return { ok: false, error: 'Please enter a valid email.' }
  }
  try {
    // Upsert via raw pg — check then insert/update
    const emailLower = parsed.data.email.toLowerCase()
    const existing = await queryOne<any>(
      `SELECT id FROM "NewsletterSubscriber" WHERE email = $1`,
      [emailLower],
    )
    if (existing) {
      await query(`UPDATE "NewsletterSubscriber" SET active = true, "updatedAt" = NOW() WHERE email = $1`, [emailLower])
    } else {
      const newId = crypto.randomUUID()
      await query(
        `INSERT INTO "NewsletterSubscriber" (id, email, name, source, active, "createdAt", "updatedAt")
         VALUES ($1, $2, $3, 'footer', true, NOW(), NOW())`,
        [newId, emailLower, parsed.data.name ?? null],
      )
    }
    return { ok: true }
  } catch (e) {
    return { ok: false, error: 'Could not subscribe. Try again.' }
  }
}

// ============================================================
// CHECKOUT — server-side order creation with server-calculated totals
// ============================================================

const checkoutSchema = z.object({
  customerName: z.string().min(2),
  email: z.string().email(),
  phone: z.string().min(7),
  whatsappNumber: z.string().optional(),
  state: z.string().min(2),
  city: z.string().min(2),
  address: z.string().min(5),
  deliveryInstructions: z.string().optional(),
  lines: z.array(
    z.object({
      productId: z.string(),
      variantId: z.string().nullable().optional(),
      size: z.string().nullable().optional(),
      quantity: z.number().int().min(1).max(99),
    }),
  ),
  couponCode: z.string().optional(),
  paymentMethod: z.enum(['PAYSTACK', 'WHATSAPP', 'BANK_TRANSFER']).default('PAYSTACK'),
})

export type CheckoutResult =
  | { ok: true; orderNumber: string; authorizationUrl?: string; reference: string; total: number }
  | { ok: false; error: string }

export async function createOrder(formData: FormData | Record<string, any>): Promise<CheckoutResult> {
  // Accept either FormData or a plain object (called from client)
  const input: Record<string, any> =
    formData instanceof FormData ? Object.fromEntries(formData.entries()) : formData
  // lines may arrive as JSON string from FormData
  if (typeof input.lines === 'string') {
    try { input.lines = JSON.parse(input.lines) } catch { input.lines = [] }
  }
  // Coerce quantity to number
  if (Array.isArray(input.lines)) {
    input.lines = input.lines.map((l: any) => ({ ...l, quantity: Number(l.quantity) }))
  }
  const parsed = checkoutSchema.safeParse(input)
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid checkout data.' }
  }
  const data = parsed.data

  if (!data.lines.length) {
    return { ok: false, error: 'Your bag is empty.' }
  }

  // Fetch products server-side to recompute totals — never trust client prices
  const products = await query<any>(`
    SELECT
      p.id, p.name, p.slug, p.price, p."salePrice", p.sku, p."categoryId",
      c.name AS "categoryName",
      COALESCE((
        SELECT json_agg(json_build_object('id', pi.id, 'url', CASE WHEN pi.url LIKE 'data:%' THEN '/api/product-images/' || pi.id ELSE pi.url END, 'altText', pi."altText", 'position', pi.position) ORDER BY pi.position ASC)
        FROM "ProductImage" pi WHERE pi."productId" = p.id
      ), '[]') AS images,
      COALESCE((
        SELECT json_agg(json_build_object('id', pv.id, 'size', pv.size, 'sku', pv.sku, 'price', pv.price, 'stock', pv.stock, 'color', pv.color))
        FROM "ProductVariant" pv WHERE pv."productId" = p.id
      ), '[]') AS variants
    FROM "Product" p
    LEFT JOIN "Category" c ON c.id = p."categoryId"
    WHERE p.id = ANY($1::text[])
  `, [data.lines.map((l) => l.productId)])

  // Coerce numeric fields
  for (const p of products) {
    p.price = num(p.price)
    p.salePrice = p.salePrice != null ? num(p.salePrice) : null
    p.images = Array.isArray(p.images) ? p.images : []
    p.variants = Array.isArray(p.variants) ? p.variants.map((v: any) => ({
      ...v,
      price: v.price != null ? num(v.price) : null,
      stock: num(v.stock),
    })) : []
    p.category = p.categoryName ? { name: p.categoryName } : null
  }

  // Get campaign prices for all products — the server is the boss
  const { batchCurrentPrices } = await import('@/lib/pricing')
  const priceMap = await batchCurrentPrices(products.map((p) => ({ id: p.id, price: p.price, salePrice: p.salePrice })))

  let subtotal = 0
  const orderItemsData: any[] = []
  for (const line of data.lines) {
    const p = products.find((p) => p.id === line.productId)
    if (!p) continue
    const variant = line.variantId ? p.variants.find((v) => v.id === line.variantId) : undefined
    // stock check
    if (variant) {
      if (variant.stock < line.quantity) {
        return { ok: false, error: `Insufficient stock for ${p.name} (${variant.size}).` }
      }
    } else {
      const totalStock = p.variants.reduce((s, v) => s + v.stock, 0)
      if (totalStock < line.quantity) {
        return { ok: false, error: `Insufficient stock for ${p.name}.` }
      }
    }

    // ── SERVER-SIDE PRICING: campaign price > manual salePrice > normal price ──
    // The client's mockup: "Never read a sale price from the browser" — every
    // line is re-priced here against the clock before the order is written.
    const campaignPrice = priceMap.get(p.id)
    let unitPrice: number
    let normalPrice: number = p.price
    let salePct: number | null = null
    let saleId: string | null = null
    let reasonSnapshot: string | null = null
    let blocksPromo = false

    if (campaignPrice?.isCampaignPrice) {
      // Campaign price takes priority — this is the authoritative price from the server
      unitPrice = campaignPrice.price
      salePct = campaignPrice.discountPct
      saleId = campaignPrice.saleId ?? null
      reasonSnapshot = campaignPrice.dealReason ?? null
      blocksPromo = !!campaignPrice.blockPromoCodes
      // Normal price snapshot: the undiscounted price for this exact line —
      // variant price when a size was chosen, else the product's base price.
      normalPrice = variant?.price ?? p.price
    } else {
      unitPrice = variant?.price ?? p.salePrice ?? p.price
      if (p.salePrice && p.salePrice < p.price) {
        salePct = Math.round((1 - p.salePrice / p.price) * 100)
      }
    }

    const totalPrice = unitPrice * line.quantity
    subtotal += totalPrice

    orderItemsData.push({
      productId: p.id,
      variantId: variant?.id,
      productName: p.name,
      productSlug: p.slug,
      productImage: p.images[0]?.url,
      size: line.size ?? variant?.size,
      color: variant?.color,
      sku: variant?.sku ?? p.sku,
      unitPrice,
      quantity: line.quantity,
      totalPrice,
      // ── Price snapshot for order history (never changes after creation) ──
      // These fields are stored on the OrderItem snapshot — when a campaign
      // ends later, the order still shows the price the customer actually paid.
      // The normalPrice and salePct are captured here and stored on the item.
      // (Stored as JSON in the existing schema's snapshot via internalNotes
      //  or we add fields to OrderItem — for now we capture in the item data)
      _normalPrice: normalPrice,
      _salePct: salePct,
      _saleId: saleId,
      _reasonSnapshot: reasonSnapshot,
      _blocksPromo: blocksPromo,
    })
  }

  if (!orderItemsData.length) {
    return { ok: false, error: 'No valid items in your bag.' }
  }

  // Apply coupon if provided — unless a sale line blocks promo codes (the
  // client's mockup rule: blockPromoCodes keeps sale items out of promo
  // code discounts, protecting the deal margin).
  let discount = 0
  if (data.couponCode) {
    if (orderItemsData.some((it: any) => it._saleId && it._blocksPromo)) {
      return {
        ok: false,
        error: 'Promo codes cannot be used on sale items in your bag. Remove the sale items or the code.',
      }
    }
    const coupon = await queryOne<any>(
      `SELECT * FROM "Coupon" WHERE code = $1`,
      [data.couponCode.toUpperCase()],
    )
    if (coupon && coupon.active && (!coupon.endsAt || new Date(coupon.endsAt) > new Date())) {
      const minOrder = num(coupon.minOrder)
      const couponValue = num(coupon.value)
      const maxDiscount = num(coupon.maxDiscount)
      if (minOrder && subtotal < minOrder) {
        return { ok: false, error: `Coupon requires a minimum order of ₦${minOrder.toLocaleString()}.` }
      }
      if (coupon.type === 'PERCENTAGE') {
        discount = (subtotal * couponValue) / 100
        if (maxDiscount) discount = Math.min(discount, maxDiscount)
      } else {
        discount = couponValue
      }
    }
  }

  // Delivery fee
  const settings = await queryOne<any>(`SELECT * FROM "AdminSettings" WHERE id = 'singleton'`)
  const deliveryFee = calculateDeliveryFee(
    subtotal - discount,
    num(settings?.defaultDeliveryFee) ?? 2500,
    num(settings?.freeDeliveryThreshold) ?? 500000,
  )

  const total = Math.max(0, subtotal - discount + deliveryFee)

  // Create order
  const session = await getSession()
  const orderNumber = generateOrderNumber()
  const reference = `${orderNumber}-${Date.now().toString(36)}`
  const orderId = crypto.randomUUID()

  // Insert the Order row
  await query(
    `INSERT INTO "Order" (
      id, "orderNumber", "userId", "customerName", email, phone, "whatsappNumber",
      state, city, address, "deliveryInstructions",
      subtotal, "deliveryFee", discount, total,
      "couponCode", "paymentMethod", status, "paymentStatus",
      "createdAt", "updatedAt"
    ) VALUES (
      $1, $2, $3, $4, $5, $6, $7,
      $8, $9, $10, $11,
      $12, $13, $14, $15,
      $16, $17, 'PENDING', 'PENDING',
      NOW(), NOW()
    )`,
    [
      orderId, orderNumber, session?.user?.id ?? null,
      data.customerName, data.email.toLowerCase(), data.phone, data.whatsappNumber ?? null,
      data.state, data.city, data.address, data.deliveryInstructions ?? null,
      subtotal, deliveryFee, discount, total,
      data.couponCode ?? null, data.paymentMethod,
    ],
  )

  // Insert OrderItem rows (one INSERT per item) — each line carries the
  // sale snapshot (saleId + normal price + percent + reason) so history is
  // frozen: when the campaign ends later, the order still shows what the
  // customer actually paid and why.
  for (const item of orderItemsData) {
    const itemId = crypto.randomUUID()
    await query(
      `INSERT INTO "OrderItem" (
        id, "orderId", "productId", "variantId",
        "productName", "productSlug", "productImage", size, color, sku,
        "unitPrice", quantity, "totalPrice",
        "saleId", "normalPrice", "salePct", "dealReason", "createdAt"
      ) VALUES (
        $1, $2, $3, $4,
        $5, $6, $7, $8, $9, $10,
        $11, $12, $13,
        $14, $15, $16, $17, NOW()
      )`,
      [
        itemId, orderId, item.productId, item.variantId ?? null,
        item.productName, item.productSlug, item.productImage ?? null,
        item.size ?? null, item.color ?? null, item.sku ?? null,
        item.unitPrice, item.quantity, item.totalPrice,
        item._saleId ?? null,
        item._normalPrice ?? null,
        item._salePct ?? null,
        item._reasonSnapshot ?? null,
      ],
    )
  }

  // Insert OrderStatusHistory row
  const statusHistoryId = crypto.randomUUID()
  await query(
    `INSERT INTO "OrderStatusHistory" (id, "orderId", status, note, "createdAt")
     VALUES ($1, $2, 'PENDING', 'Order received', NOW())`,
    [statusHistoryId, orderId],
  )

  // Insert Payment row if Paystack
  let paymentId: string | null = null
  if (data.paymentMethod === 'PAYSTACK') {
    paymentId = crypto.randomUUID()
    await query(
      `INSERT INTO "Payment" (id, "orderId", provider, reference, amount, status, "createdAt", "updatedAt")
       VALUES ($1, $2, 'PAYSTACK', $3, $4, 'PENDING', NOW(), NOW())`,
      [paymentId, orderId, reference, total],
    )
  }

  // Build the order object that the email/SMS helpers expect
  const order: any = {
    id: orderId,
    orderNumber,
    userId: session?.user?.id ?? null,
    customerName: data.customerName,
    email: data.email.toLowerCase(),
    phone: data.phone,
    whatsappNumber: data.whatsappNumber,
    state: data.state,
    city: data.city,
    address: data.address,
    subtotal,
    deliveryFee,
    discount,
    total,
    couponCode: data.couponCode,
    paymentMethod: data.paymentMethod,
    status: 'PENDING',
    paymentStatus: 'PENDING',
    items: orderItemsData.map((it) => ({
      productName: it.productName,
      productSlug: it.productSlug,
      quantity: it.quantity,
      unitPrice: it.unitPrice,
      totalPrice: it.totalPrice,
      size: it.size,
      sku: it.sku,
    })),
  }

  // ── Transactional emails: customer confirmation + owner alert ──
  // sendEmail never throws and skips instantly when RESEND_API_KEY is not
  // configured, so checkout cannot be slowed or broken by email.
  try {
    await Promise.all([
      sendOrderConfirmation(
        order as unknown as EmailOrder,
        order.items as unknown as EmailOrderItem[],
        settings?.supportEmail ?? undefined,
      ),
      notifyAdminNewOrder(order as unknown as EmailOrder, order.items as unknown as EmailOrderItem[], settings?.supportEmail),
    ])
  } catch (e: any) {
    console.error('[email] order confirmation flow error:', e?.message)
  }

  // ── SMS notification to the store owner ──
  // Best-effort — never blocks the order. Uses Termii SMS API.
  // The SMS is sent only when the order meets the confirmation criteria
  // (order was successfully created — payment status is handled separately
  // by the Paystack webhook for online payments).
  try {
    await notifyOwnerNewOrder(
      {
        orderNumber: order.orderNumber,
        customerName: order.customerName,
        customerPhone: order.phone,
        items: order.items.map((it: any) => ({
          productName: it.productName,
          quantity: it.quantity,
        })),
        total: order.total,
        paymentStatus: order.paymentStatus,
        paymentMethod: order.paymentMethod,
      },
      settings?.supportPhone,
      order.id,
    )
  } catch (e: any) {
    console.error('[sms] order notification error:', e?.message)
  }

  // For WhatsApp orders, return the order number so the client can compose a
  // WhatsApp message. No payment initialization needed.
  if (data.paymentMethod === 'WHATSAPP') {
    return {
      ok: true,
      orderNumber: order.orderNumber,
      reference,
      total,
    }
  }

  // Bank transfer — order is already stored with paymentStatus PENDING; the
  // admin confirms the transfer manually. Initializing a Paystack
  // transaction here made no sense (and produced a dangling reference).
  if (data.paymentMethod === 'BANK_TRANSFER') {
    return {
      ok: true,
      orderNumber: order.orderNumber,
      reference,
      total,
    }
  }

  // For Paystack: initialize transaction
  const callbackUrl = `${process.env.NEXTAUTH_URL ?? 'http://localhost:3000'}/checkout/verify?order=${order.orderNumber}`
  const init = await initializePaystackTransaction({
    email: data.email,
    amount: total,
    reference,
    callback_url: callbackUrl,
    metadata: {
      order_id: order.id,
      order_number: order.orderNumber,
      customer_name: data.customerName,
      custom_fields: [
        { display_name: 'Order Number', variable_name: 'order_number', value: order.orderNumber },
        { display_name: 'Items', variable_name: 'items', value: `${orderItemsData.length} item(s)` },
      ],
    },
  })

  if (!init.status) {
    return { ok: false, error: init.message || 'Could not initialise payment.' }
  }

  return {
    ok: true,
    orderNumber: order.orderNumber,
    authorizationUrl: init.data.authorization_url,
    reference,
    total,
  }
}

// ============================================================
// PAYMENT VERIFICATION (called from /checkout/verify)
// ============================================================

export type VerifyResult =
  | { ok: true; orderNumber: string; status: string; total: number }
  | { ok: false; error: string }

export async function verifyPayment(reference: string): Promise<VerifyResult> {
  if (!reference) return { ok: false, error: 'Missing payment reference.' }

  // Fetch payment + order + items via raw pg with json_agg
  const payment = await queryOne<any>(`
    SELECT
      p.*,
      o.*,
      COALESCE((
        SELECT json_agg(json_build_object(
          'id', oi.id, 'orderId', oi."orderId", 'productId', oi."productId",
          'variantId', oi."variantId", 'quantity', oi.quantity
        ))
        FROM "OrderItem" oi WHERE oi."orderId" = o.id
      ), '[]') AS items
    FROM "Payment" p
    JOIN "Order" o ON o.id = p."orderId"
    WHERE p.reference = $1
  `, [reference])

  if (!payment) return { ok: false, error: 'Payment not found.' }

  // Restructure: payment.order is the order object
  const order: any = {
    id: payment.orderId,
    orderNumber: payment.orderNumber,
    customerName: payment.customerName,
    email: payment.email,
    phone: payment.phone,
    total: num(payment.total),
    status: payment.status,
    paymentStatus: payment.paymentStatus,
  }
  const paymentRow: any = {
    id: payment.id,
    amount: num(payment.amount),
    verified: payment.verified,
    orderId: payment.orderId,
    reference: payment.reference,
  }
  ;(paymentRow as any).order = order
  ;(paymentRow as any).order.items = Array.isArray(payment.items) ? payment.items : []

  if (paymentRow.verified) {
    return { ok: true, orderNumber: order.orderNumber, status: order.status, total: order.total }
  }

  const verifyResp = await verifyPaystackTransaction(reference)
  if (!verifyResp || !verifyResp.status) {
    return { ok: false, error: 'Payment verification failed.' }
  }

  const isMock = process.env.PAYSTACK_SECRET_KEY === 'sk_test_x' || !process.env.PAYSTACK_SECRET_KEY
  const paidAmount = verifyResp.data.amount / 100 // kobo → naira

  // Verify amount matches (skip for mock)
  if (!isMock && Math.abs(paidAmount - paymentRow.amount) > 1) {
    await query(
      `UPDATE "Payment" SET status = 'FAILED', "rawResponse" = $1, "updatedAt" = NOW() WHERE id = $2`,
      [JSON.stringify(verifyResp), paymentRow.id],
    )
    return { ok: false, error: 'Payment amount mismatch.' }
  }

  if (verifyResp.data.status !== 'success' && !isMock) {
    await query(
      `UPDATE "Payment" SET status = 'FAILED', "rawResponse" = $1, "updatedAt" = NOW() WHERE id = $2`,
      [JSON.stringify(verifyResp), paymentRow.id],
    )
    return { ok: false, error: 'Payment was not successful.' }
  }

  // Mark payment verified — THIS is the only place an order becomes paid
  // Use individual UPDATEs (Cloudflare Workers can't use Prisma transactions).
  await query(
    `UPDATE "Payment" SET status = 'SUCCESS', verified = true, "paidAt" = NOW(), "rawResponse" = $1, "updatedAt" = NOW() WHERE id = $2`,
    [JSON.stringify(verifyResp), paymentRow.id],
  )

  await query(
    `UPDATE "Order" SET status = 'PAID', "paymentStatus" = 'SUCCESS', "updatedAt" = NOW() WHERE id = $1`,
    [paymentRow.orderId],
  )

  // Insert PAID status history
  const statusHistoryId = crypto.randomUUID()
  await query(
    `INSERT INTO "OrderStatusHistory" (id, "orderId", status, note, "createdAt")
     VALUES ($1, $2, 'PAID', 'Payment confirmed', NOW())`,
    [statusHistoryId, paymentRow.orderId],
  )

  // Decrement stock for each order item
  for (const item of (paymentRow.order.items || [])) {
    if (item.variantId) {
      await query(
        `UPDATE "ProductVariant" SET stock = stock - $1 WHERE id = $2`,
        [item.quantity, item.variantId],
      )
    }
  }

  // ── Payment receipt email ──
  try {
    const receiptSettings = await queryOne<any>(`SELECT * FROM "AdminSettings" WHERE id = 'singleton'`)
    await sendPaymentReceipt(
      order as unknown as EmailOrder,
      (paymentRow.order.items || []) as unknown as EmailOrderItem[],
      { reference, paidAt: new Date() },
      receiptSettings?.supportEmail ?? undefined,
    )
  } catch (e: any) {
    console.error('[email] receipt flow error:', e?.message)
  }

  return { ok: true, orderNumber: order.orderNumber, status: 'PAID', total: order.total }
}

// ============================================================
// TRACK ORDER (public)
// ============================================================

export async function trackOrder(orderNumber: string) {
  if (!orderNumber) return null
  const order = await queryOne<any>(`
    SELECT
      o.*,
      COALESCE((
        SELECT json_agg(json_build_object(
          'id', oi.id, 'productName', oi."productName", 'productSlug', oi."productSlug",
          'productImage', oi."productImage", 'size', oi.size, 'sku', oi.sku,
          'unitPrice', oi."unitPrice", 'quantity', oi.quantity, 'totalPrice', oi."totalPrice"
        ) ORDER BY oi.id)
        FROM "OrderItem" oi WHERE oi."orderId" = o.id
      ), '[]') AS items,
      COALESCE((
        SELECT json_agg(json_build_object(
          'id', sh.id, 'status', sh.status, 'note', sh.note, 'createdAt', sh."createdAt"
        ) ORDER BY sh."createdAt" ASC)
        FROM "OrderStatusHistory" sh WHERE sh."orderId" = o.id
      ), '[]') AS "statusHistory"
    FROM "Order" o
    WHERE o."orderNumber" = $1
  `, [orderNumber.trim().toUpperCase()])

  if (!order) return null
  // Coerce numeric fields
  order.subtotal = num(order.subtotal)
  order.deliveryFee = num(order.deliveryFee)
  order.discount = num(order.discount)
  order.total = num(order.total)
  order.items = (Array.isArray(order.items) ? order.items : []).map((it: any) => ({
    ...it,
    unitPrice: num(it.unitPrice),
    totalPrice: num(it.totalPrice),
    quantity: num(it.quantity),
  }))
  order.statusHistory = Array.isArray(order.statusHistory) ? order.statusHistory : []
  return order
}

// ============================================================
// ADMIN: PRODUCT CRUD
// ============================================================

const productSchema = z.object({
  name: z.string().min(2),
  slug: z.string().min(2),
  description: z.string().min(10),
  features: z.string().optional(),
  material: z.string().optional(),
  fit: z.string().optional(),
  care: z.string().optional(),
  sku: z.string().min(2),
  price: z.coerce.number().min(0),
  salePrice: z.coerce.number().optional(),
  costPrice: z.coerce.number().optional(),
  categoryId: z.string().min(1),
  brandId: z.string().optional().nullable(),
  tags: z.string().optional(),
  featured: z.coerce.boolean().optional(),
  published: z.coerce.boolean().optional(),
  // Explicit "Out of Stock" flag — independent of variant stock sums
  outOfStock: z.coerce.boolean().optional(),
  // Optional status override — used by the Send-to-Trash flow
  status: z.enum(['ACTIVE', 'DRAFT', 'ARCHIVED', 'DISCONTINUED']).optional(),
  // Physical
  weightKg: z.coerce.number().optional(),
  lengthCm: z.coerce.number().optional(),
  widthCm: z.coerce.number().optional(),
  heightCm: z.coerce.number().optional(),
  // Shipping
  freeShipping: z.coerce.boolean().optional(),
  shippingClass: z.string().optional(),
  // SEO
  seoTitle: z.string().optional(),
  seoDescription: z.string().optional(),
  seoKeywords: z.string().optional(),
  images: z.array(z.string()).min(1),
  variants: z.array(z.object({
    id: z.string().optional(),
    size: z.string(),
    sku: z.string().optional(),
    barcode: z.string().optional(),
    price: z.coerce.number().optional(),
    stock: z.coerce.number().int().min(0),
    lowStockThreshold: z.coerce.number().int().min(0).optional(),
    imageUrl: z.string().optional(),
    weightKg: z.coerce.number().optional(),
  })),
})

export async function adminCreateProduct(input: Record<string, any>) {
  const user = await requireStaffWithPermission('product.create')
  const parsed = productSchema.safeParse(input)
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join(' · ')
    return { ok: false, error: `Validation failed: ${issues}` }
  }
  const data = parsed.data
  try {
    const existingSku = await queryOne<any>(`SELECT id, name FROM "Product" WHERE sku = $1`, [data.sku])
    if (existingSku) return { ok: false, error: `A product with SKU "${data.sku}" already exists (${existingSku.name}). Use a different SKU.` }
    const existingSlug = await queryOne<any>(`SELECT id, name FROM "Product" WHERE slug = $1`, [data.slug])
    if (existingSlug) return { ok: false, error: `A product with slug "${data.slug}" already exists (${existingSlug.name}). Change the slug.` }

    const newId = crypto.randomUUID()
    await query(
      `INSERT INTO "Product" (id, name, slug, description, features, material, fit, care, sku, price, "salePrice", "costPrice", "categoryId", "brandId", tags, featured, published, "outOfStock", status, "weightKg", "lengthCm", "widthCm", "heightCm", "freeShipping", "shippingClass", "seoTitle", "seoDescription", "seoKeywords", "createdAt", "updatedAt")
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,NOW(),NOW())`,
      [newId, data.name, data.slug, data.description, data.features ?? null, data.material ?? null, data.fit ?? null, data.care ?? null, data.sku, Number(data.price)||0, data.salePrice!=null?Number(data.salePrice):null, data.costPrice!=null?Number(data.costPrice):null, data.categoryId, data.brandId||null, data.tags??null, !!data.featured, data.published!==false, !!data.outOfStock, data.status??'ACTIVE', data.weightKg!=null?Number(data.weightKg):null, data.lengthCm!=null?Number(data.lengthCm):null, data.widthCm!=null?Number(data.widthCm):null, data.heightCm!=null?Number(data.heightCm):null, !!data.freeShipping, data.shippingClass??null, data.seoTitle??null, data.seoDescription??null, data.seoKeywords??null],
    )
    const images: string[] = Array.isArray(data.images) ? data.images : []
    for (let i = 0; i < images.length; i++) {
      if (!images[i]) continue
      await query(`INSERT INTO "ProductImage" (id, "productId", url, "altText", position) VALUES ($1,$2,$3,$4,$5)`, [crypto.randomUUID(), newId, images[i], data.name, i])
    }
    const variants: any[] = Array.isArray(data.variants) ? data.variants : []
    for (const v of variants) {
      await query(`INSERT INTO "ProductVariant" (id, "productId", size, sku, barcode, price, stock, "lowStockThreshold", "imageUrl", "weightKg", "createdAt", "updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW(),NOW())`, [crypto.randomUUID(), newId, v.size??null, v.sku??`${data.sku}-${v.size??'OS'}`, v.barcode??null, v.price!=null?Number(v.price):null, Number(v.stock)||0, Number(v.lowStockThreshold)||5, v.imageUrl??null, v.weightKg!=null?Number(v.weightKg):null])
    }
    await auditLog({ actorId: user.id, action: 'product.create', entityType: 'Product', entityId: newId, after: { name: data.name, slug: data.slug, sku: data.sku, price: data.price, salePrice: data.salePrice }, description: `Created product "${data.name}" (SKU ${data.sku}, ₦${Number(data.price).toLocaleString()})` })
    invalidateReadCache()
    revalidatePath('/shop')
    revalidatePath('/admin/products')
    return { ok: true, id: newId }
  } catch (e: any) {
    let msg = e?.message ?? 'Could not create product'
    if (e?.code === '23505') msg = `A product with this SKU or slug already exists. Use different values.`
    return { ok: false, error: msg }
  }
}

export async function adminUpdateProduct(id: string, input: Record<string, any>) {
  const user = await requireStaffWithPermission('product.update')
  const parsed = productSchema.safeParse(input)
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join(' · ')
    return { ok: false, error: `Validation failed: ${issues}` }
  }
  const data = parsed.data
  try {
    const before = await queryOne<any>(`SELECT id, name, slug, sku, price, "salePrice", featured, published, "outOfStock" FROM "Product" WHERE id = $1`, [id])
    if (!before) return { ok: false, error: 'Product not found' }

    if (data.sku !== before.sku) {
      const c = await queryOne<any>(`SELECT id, name FROM "Product" WHERE sku = $1 AND id <> $2`, [data.sku, id])
      if (c) return { ok: false, error: `A different product (${c.name}) already uses SKU "${data.sku}".` }
    }
    if (data.slug !== before.slug) {
      const c = await queryOne<any>(`SELECT id, name FROM "Product" WHERE slug = $1 AND id <> $2`, [data.slug, id])
      if (c) return { ok: false, error: `A different product (${c.name}) already uses slug "${data.slug}".` }
    }

    const statusClause = data.status ? ', status = $28' : ''
    const params: any[] = [
      data.name, data.slug, data.description, data.features ?? null, data.material ?? null, data.fit ?? null, data.care ?? null, data.sku,
      Number(data.price)||0, data.salePrice!=null?Number(data.salePrice):null, data.costPrice!=null?Number(data.costPrice):null,
      data.categoryId, data.brandId||null, data.tags??null, !!data.featured, data.published!==false, !!data.outOfStock,
      data.weightKg!=null?Number(data.weightKg):null, data.lengthCm!=null?Number(data.lengthCm):null, data.widthCm!=null?Number(data.widthCm):null, data.heightCm!=null?Number(data.heightCm):null,
      !!data.freeShipping, data.shippingClass??null, data.seoTitle??null, data.seoDescription??null, data.seoKeywords??null, id,
    ]
    if (data.status) params.push(data.status)
    await query(`UPDATE "Product" SET name=$1, slug=$2, description=$3, features=$4, material=$5, fit=$6, care=$7, sku=$8, price=$9, "salePrice"=$10, "costPrice"=$11, "categoryId"=$12, "brandId"=$13, tags=$14, featured=$15, published=$16, "outOfStock"=$17, "weightKg"=COALESCE($18, "weightKg"), "lengthCm"=$19, "widthCm"=$20, "heightCm"=$21, "freeShipping"=$22, "shippingClass"=$23, "seoTitle"=$24, "seoDescription"=$25, "seoKeywords"=$26, "updatedAt"=NOW()${statusClause} WHERE id=$27${data.status ? '' : ''}`, params)

    await query(`DELETE FROM "ProductImage" WHERE "productId" = $1`, [id])
    const images: string[] = Array.isArray(data.images) ? data.images : []
    for (let i = 0; i < images.length; i++) {
      if (!images[i]) continue
      await query(`INSERT INTO "ProductImage" (id, "productId", url, "altText", position) VALUES ($1,$2,$3,$4,$5)`, [crypto.randomUUID(), id, images[i], data.name, i])
    }
    await query(`DELETE FROM "ProductVariant" WHERE "productId" = $1`, [id])
    const variants: any[] = Array.isArray(data.variants) ? data.variants : []
    for (const v of variants) {
      await query(`INSERT INTO "ProductVariant" (id, "productId", size, sku, barcode, price, stock, "lowStockThreshold", "imageUrl", "weightKg", "createdAt", "updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW(),NOW())`, [crypto.randomUUID(), id, v.size??null, v.sku??`${data.sku}-${v.size??'OS'}`, v.barcode??null, v.price!=null?Number(v.price):null, Number(v.stock)||0, Number(v.lowStockThreshold)||5, v.imageUrl??null, v.weightKg!=null?Number(v.weightKg):null])
    }

    const changes = diffChangedFields({ name: before.name, price: before.price, salePrice: before.salePrice, featured: before.featured, published: before.published, sku: before.sku, outOfStock: before.outOfStock }, { name: data.name, price: data.price, salePrice: data.salePrice, featured: data.featured, published: data.published, sku: data.sku, outOfStock: data.outOfStock })
    const desc = Object.keys(changes).length > 0 ? `Updated product "${data.name}" — ${describeChanges(changes, { name: 'name', price: 'price', salePrice: 'salePrice', featured: 'featured', published: 'published', sku: 'SKU', outOfStock: 'outOfStock' })}` : `Updated product "${data.name}" (images/variants refreshed)`
    await auditLog({ actorId: user.id, action: 'product.update', entityType: 'Product', entityId: id, before: { name: before.name, sku: before.sku, price: before.price }, after: { name: data.name, sku: data.sku, price: data.price }, description: desc })
    invalidateReadCache()
    revalidatePath('/shop')
    revalidatePath('/admin/products')
    revalidatePath(`/product/${data.slug}`)
    return { ok: true }
  } catch (e: any) {
    let msg = e?.message ?? 'Could not update product'
    if (e?.code === '23505') msg = `Unique constraint failed — a product with this SKU or slug already exists.`
    return { ok: false, error: msg }
  }
}

export async function adminDeleteProduct(id: string) {
  const user = await requireStaffWithPermission('product.delete')
  try {
    const product = await queryOne<any>(`SELECT name, sku, slug FROM "Product" WHERE id = $1`, [id])
    if (!product) return { ok: false, error: 'Product not found' }
    await query(`DELETE FROM "Product" WHERE id = $1`, [id])
    await auditLog({ actorId: user.id, action: 'product.delete', entityType: 'Product', entityId: id, before: product, description: `Deleted product "${product.name}" (SKU ${product.sku})` })
    invalidateReadCache()
    revalidatePath('/shop')
    revalidatePath('/admin/products')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

// ============================================================
// ADMIN: ORDER MANAGEMENT
// ============================================================

export async function adminUpdateOrderStatus(orderId: string, status: any, note?: string, trackingNumber?: string, trackingUrl?: string) {
  const permCode = status === 'CANCELLED' || status === 'REFUNDED' || status === 'PARTIALLY_REFUNDED' ? 'order.refund' : 'order.update_status'
  const user = await requireStaffWithPermission(permCode)

  try {
    const before = await queryOne<any>(`SELECT "orderNumber", status, "trackingNumber", "customerName" FROM "Order" WHERE id = $1`, [orderId])
    if (!before) return { ok: false, error: 'Order not found' }

    // Update the order
    const setParts = ['status = $2', '"updatedAt" = NOW()']
    const params: any[] = [orderId, status]
    let idx = 3
    if (trackingNumber !== undefined) { setParts.push(`"trackingNumber" = $${idx}`); params.push(trackingNumber); idx++ }
    if (trackingUrl !== undefined) { setParts.push(`"trackingUrl" = $${idx}`); params.push(trackingUrl); idx++ }
    if (status === 'SHIPPED') { setParts.push(`"shippedAt" = NOW()`) }
    if (status === 'DELIVERED') { setParts.push(`"deliveredAt" = NOW()`) }
    if (status === 'CANCELLED') { setParts.push(`"cancelledAt" = NOW()`) }
    await query(`UPDATE "Order" SET ${setParts.join(', ')} WHERE id = $1`, params)

    // Insert status history
    await query(`INSERT INTO "OrderStatusHistory" (id, "orderId", status, note, "createdAt") VALUES ($1, $2, $3, $4, NOW())`, [crypto.randomUUID(), orderId, status, note ?? null])

    // ── Customer status-change email ──
    // Every meaningful transition now notifies the customer (the old flow
    // only emailed when a tracking NUMBER was added, so orders marked
    // "Shipped"/"Delivered"/"Cancelled" without one went silent).
    // Refund statuses are covered by the dedicated refund email instead.
    // Best-effort — never blocks the status update.
    if (before.status !== status && !['REFUNDED', 'PARTIALLY_REFUNDED', 'PENDING', 'PAID'].includes(status)) {
      try {
        const fullOrder = await queryOne<any>(
          `SELECT "orderNumber", "customerName", email, phone, state, city, address,
                  subtotal, "deliveryFee", discount, total, "paymentMethod", carrier,
                  "trackingNumber" AS "orderTracking"
           FROM "Order" WHERE id = $1`,
          [orderId],
        )
        if (fullOrder?.email) {
          const items = await query<any>(
            `SELECT "productName", size, color, quantity, "unitPrice", "totalPrice"
             FROM "OrderItem" WHERE "orderId" = $1 ORDER BY id`,
            [orderId],
          )
          const emailOrder: EmailOrder = {
            orderNumber: fullOrder.orderNumber,
            customerName: fullOrder.customerName,
            email: fullOrder.email,
            phone: fullOrder.phone,
            state: fullOrder.state ?? '',
            city: fullOrder.city ?? '',
            address: fullOrder.address ?? '',
            subtotal: num(fullOrder.subtotal),
            deliveryFee: num(fullOrder.deliveryFee),
            discount: fullOrder.discount != null ? num(fullOrder.discount) : undefined,
            total: num(fullOrder.total),
            paymentMethod: fullOrder.paymentMethod,
            status,
          }
          const emailItems: EmailOrderItem[] = items.map((it: any) => ({
            productName: it.productName,
            size: it.size ?? null,
            color: it.color ?? null,
            quantity: num(it.quantity),
            unitPrice: num(it.unitPrice),
            totalPrice: num(it.totalPrice),
          }))
          const settings = await queryOne<any>(
            `SELECT "supportEmail" FROM "AdminSettings" WHERE id = 'singleton'`,
          )
          await sendOrderStatusUpdate(
            emailOrder,
            emailItems,
            {
              status,
              note: note ?? null,
              trackingNumber: trackingNumber ?? fullOrder.orderTracking ?? null,
              carrier: fullOrder.carrier ?? null,
            },
            settings?.supportEmail ?? undefined,
          )
        }
      } catch (e: any) {
        console.error('[email] order status update error:', e?.message)
      }
    }

    await auditLog({
      actorId: user.id, action: 'order.update_status', entityType: 'Order', entityId: orderId,
      before: { status: before.status, trackingNumber: before.trackingNumber },
      after: { status, trackingNumber, note },
      description: `Updated order ${before.orderNumber} status: ${before.status} → ${status}${note ? ` (${note})` : ''}`,
    })
    revalidatePath('/admin/orders')
    revalidatePath(`/admin/orders/${orderId}`)
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

// ============================================================
// ADMIN: SETTINGS
// ============================================================

export async function adminUpdateSettings(input: Record<string, any>) {
  const user = await requireStaffWithPermission('settings.manage')
  try {
    const before = await queryOne<any>(`SELECT * FROM "AdminSettings" WHERE id = 'singleton'`)
    // Build SET clause from input keys
    const keys = Object.keys(input)
    if (keys.length > 0) {
      const setParts = keys.map((k, i) => `"${k}" = $${i + 1}`)
      const params = keys.map((k) => input[k])
      if (before) {
        params.push('singleton')
        await query(`UPDATE "AdminSettings" SET ${setParts.join(', ')}, "updatedAt" = NOW() WHERE id = $${keys.length + 1}`, params)
      } else {
        // Insert — add id = 'singleton'
        const cols = ['id', ...keys, '"createdAt"', '"updatedAt"'].join(', ')
        const placeholders = [`'singleton'`, ...keys.map((_, i) => `$${i + 1}`), 'NOW()', 'NOW()'].join(', ')
        await query(`INSERT INTO "AdminSettings" (${cols}) VALUES (${placeholders})`, params)
      }
    }
    await auditLog({ actorId: user.id, action: 'settings.update', entityType: 'AdminSettings', entityId: 'singleton', before, after: input, description: 'Updated store settings' })
    revalidatePath('/admin/settings')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminUpdateHomepageContent(input: Record<string, any>) {
  const user = await requireStaffWithPermission('cms.manage')
  try {
    const before = await queryOne<any>(`SELECT * FROM "HomepageContent" WHERE id = 'singleton'`)
    const keys = Object.keys(input)
    if (keys.length > 0) {
      const setParts = keys.map((k, i) => `"${k}" = $${i + 1}`)
      const params = keys.map((k) => input[k])
      if (before) {
        params.push('singleton')
        await query(`UPDATE "HomepageContent" SET ${setParts.join(', ')}, "updatedAt" = NOW() WHERE id = $${keys.length + 1}`, params)
      } else {
        const cols = ['id', ...keys, '"createdAt"', '"updatedAt"'].join(', ')
        const placeholders = [`'singleton'`, ...keys.map((_, i) => `$${i + 1}`), 'NOW()', 'NOW()'].join(', ')
        await query(`INSERT INTO "HomepageContent" (${cols}) VALUES (${placeholders})`, params)
      }
    }
    await auditLog({ actorId: user.id, action: 'cms.update', entityType: 'HomepageContent', entityId: 'singleton', before, after: input, description: 'Updated homepage content' })
    revalidatePath('/')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

// ============================================================
// AUTH: REGISTER / RESET
// ============================================================
async function createStoreNotification(input: { type: 'NEW_CUSTOMER' | 'SYSTEM'; title: string; body?: string; link?: string }) {
  try {
    const staff = await query<any>(`SELECT id FROM "User" WHERE role <> 'CUSTOMER' AND active = true`)
    if (!staff.length) return
    for (const s of staff) {
      await query(
        `INSERT INTO "Notification" (id, "recipientId", type, title, body, link, read, "createdAt")
         VALUES ($1, $2, $3, $4, $5, $6, false, NOW())`,
        [crypto.randomUUID(), s.id, input.type, input.title, input.body ?? null, input.link ?? null],
      )
    }
  } catch (e) {
    console.error('[createStoreNotification] failed:', e)
  }
}


const registerSchema = z.object({
  name: z.string().min(2),
  email: z.string().email(),
  password: z.string().min(6),
  phone: z.string().optional(),
})

export async function registerUser(formData: FormData) {
  // Abuse throttle: max 5 registrations per hour per IP (1h lockout after).
  const rl = rateLimit(`register:${clientIpFromHeaders(await headers())}`, {
    limit: 5,
    windowMs: 60 * 60 * 1000,
    blockMs: 60 * 60 * 1000,
  })
  if (!rl.ok) {
    return { ok: false, error: 'Too many sign-up attempts. Please try again later.' }
  }

  const parsed = registerSchema.safeParse(Object.fromEntries(formData.entries()))
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' }
  }
  const { name, email, password, phone } = parsed.data
  const emailLower = email.toLowerCase()
  const bcrypt = await import('bcryptjs')

  // Use raw pg — Prisma can't run on Cloudflare Workers
  const existing = await queryOne(`SELECT id, email FROM "User" WHERE email = $1`, [emailLower])
  if (existing) {
    return { ok: false, error: 'An account with this email already exists.' }
  }

  const passwordHash = await bcrypt.hash(password, 10)
  // Generate a UUID in JS (avoids relying on pgcrypto extension).
  const newId = (crypto.randomUUID && crypto.randomUUID()) ||
    (await import('crypto')).randomUUID()
  // Create the user. We auto-verify emailVerified (column added in the
  // schema, but may not exist on the live DB until the next migration —
  // if it doesn't, the INSERT below will fail and we fall back to an
  // INSERT without emailVerified).
  let created: any = null
  try {
    created = await queryOne<any>(
      `INSERT INTO "User" (id, name, email, "passwordHash", phone, role, "emailVerified", active, "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, 'CUSTOMER', NOW(), true, NOW(), NOW())
       RETURNING id, name, email`,
      [newId, name, emailLower, passwordHash, phone ?? null],
    )
  } catch (e: any) {
    // Likely the emailVerified column doesn't exist yet — fall back
    created = await queryOne<any>(
      `INSERT INTO "User" (id, name, email, "passwordHash", phone, role, active, "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, 'CUSTOMER', true, NOW(), NOW())
       RETURNING id, name, email`,
      [newId, name, emailLower, passwordHash, phone ?? null],
    )
  }
  if (!created) {
    return { ok: false, error: 'Could not create account. Please try again.' }
  }

  // Best-effort: create a verification token + send the verification email.
  // The email is sent even though we auto-verified — the link in the email
  // serves as a "confirm you own this address" check and a future-proof
  // hook for if we ever want to gate login on it.
  try {
    const token = crypto.randomUUID() + crypto.randomUUID() // ~72 chars of entropy
    const expires = new Date(Date.now() + 24 * 60 * 60 * 1000) // 24h
    await query(
      `INSERT INTO "VerificationToken" (identifier, token, expires) VALUES ($1, $2, $3)`,
      [emailLower, token, expires],
    )
    const { sendVerificationEmail } = await import('@/lib/email')
    await sendVerificationEmail({ to: emailLower, name, token })
  } catch (e: any) {
    console.warn('[registerUser] verification email failed (non-fatal):', e?.message?.slice(0, 200))
  }

  await createStoreNotification({
    type: 'NEW_CUSTOMER',
    title: 'New customer registered',
    body: `${created.name ?? created.email} created a new customer account.`,
    link: `/admin/customers/${created.id}`,
  })
  return { ok: true }
}

/**
 * Verify a customer's email using the token from the verification email.
 * Marks the matching VerificationToken row as consumed (deletes it) and
 * sets `emailVerified = NOW()` on the User.
 */
export async function verifyEmailAction(token: string): Promise<{ ok: boolean; error?: string }> {
  if (!token || token.length < 30) return { ok: false, error: 'Invalid verification link.' }
  // Look up the token
  const vt = await queryOne<any>(
    `SELECT identifier, expires FROM "VerificationToken" WHERE token = $1`,
    [token],
  )
  if (!vt) return { ok: false, error: 'This verification link is invalid or has already been used.' }
  if (vt.expires instanceof Date && vt.expires.getTime() < Date.now()) {
    // Expired — clean it up
    await query(`DELETE FROM "VerificationToken" WHERE token = $1`, [token])
    return { ok: false, error: 'This verification link has expired. Please request a new one.' }
  }
  // Mark the user as verified + delete the token
  // The emailVerified column is a Prisma-managed column that may not
  // exist on the live DB until the next migration. Use a try/catch so
  // the verify flow succeeds even if the column is missing.
  try {
    await query(`UPDATE "User" SET "emailVerified" = NOW() WHERE email = $1`, [vt.identifier])
  } catch (e: any) {
    console.warn('[verifyEmailAction] could not set emailVerified (column may be missing):', e?.message?.slice(0, 150))
  }
  await query(`DELETE FROM "VerificationToken" WHERE token = $1`, [token])
  // Best-effort welcome email
  try {
    const user = await queryOne<any>(`SELECT name, email FROM "User" WHERE email = $1`, [vt.identifier])
    if (user) {
      const { sendVerificationSuccessEmail } = await import('@/lib/email')
      await sendVerificationSuccessEmail({ to: user.email, name: user.name })
    }
  } catch {}
  return { ok: true }
}

/**
 * Resend a verification email to a user who hasn't verified yet.
 * Used by the /account/verify page if the user lost the original email.
 */
export async function resendVerificationEmailAction(email: string): Promise<{ ok: boolean; error?: string }> {
  const emailLower = (email || '').toLowerCase().trim()
  if (!emailLower) return { ok: false, error: 'Please enter your email.' }
  const user = await queryOne<any>(`SELECT id, name, email FROM "User" WHERE email = $1`, [emailLower])
  if (!user) return { ok: false, error: 'No account found with this email.' }
  // Create a fresh token (delete any old ones for this email first)
  await query(`DELETE FROM "VerificationToken" WHERE identifier = $1`, [emailLower])
  const token = crypto.randomUUID() + crypto.randomUUID()
  const expires = new Date(Date.now() + 24 * 60 * 60 * 1000)
  await query(
    `INSERT INTO "VerificationToken" (identifier, token, expires) VALUES ($1, $2, $3)`,
    [emailLower, token, expires],
  )
  try {
    const { sendVerificationEmail } = await import('@/lib/email')
    await sendVerificationEmail({ to: emailLower, name: user.name, token })
  } catch (e: any) {
    console.warn('[resendVerificationEmail] failed:', e?.message?.slice(0, 200))
    return { ok: false, error: 'Could not send email — please try again later.' }
  }
  return { ok: true }
}

// ============================================================
// ACCOUNT: ADDRESS MANAGEMENT
// ============================================================

const addressSchema = z.object({
  fullName: z.string().min(2),
  phone: z.string().min(7),
  state: z.string().min(2),
  city: z.string().min(2),
  address: z.string().min(5),
  landmark: z.string().optional(),
  isDefault: z.coerce.boolean().optional(),
})

export async function saveAddress(formData: FormData) {
  const session = await getSession()
  if (!session?.user?.id) return { ok: false, error: 'Not authenticated' }
  const parsed = addressSchema.safeParse(Object.fromEntries(formData.entries()))
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message }
  const data = parsed.data
  const id = formData.get('id') as string | null
  try {
    if (data.isDefault) {
      // Unset all other defaults for this user
      await query(`UPDATE "Address" SET "isDefault" = false WHERE "userId" = $1`, [session.user.id])
    }
    if (id) {
      await query(
        `UPDATE "Address" SET "fullName" = $1, phone = $2, state = $3, city = $4, address = $5, landmark = $6, "isDefault" = $7, "updatedAt" = NOW() WHERE id = $8 AND "userId" = $9`,
        [data.fullName, data.phone, data.state, data.city, data.address, data.landmark ?? null, !!data.isDefault, id, session.user.id],
      )
    } else {
      await query(
        `INSERT INTO "Address" (id, "userId", "fullName", phone, state, city, address, landmark, "isDefault", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), NOW())`,
        [crypto.randomUUID(), session.user.id, data.fullName, data.phone, data.state, data.city, data.address, data.landmark ?? null, !!data.isDefault],
      )
    }
    revalidatePath('/account/addresses')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function deleteAddress(id: string) {
  const session = await getSession()
  if (!session?.user?.id) return { ok: false, error: 'Not authenticated' }
  await query(`DELETE FROM "Address" WHERE id = $1 AND "userId" = $2`, [id, session.user.id])
  revalidatePath('/account/addresses')
  return { ok: true }
}

// ============================================================
// ACCOUNT: PROFILE MANAGEMENT
// ============================================================

const profileSchema = z.object({
  name: z.string().min(2, 'Name must be at least 2 characters'),
  phone: z.string().min(7, 'Phone number must be at least 7 characters'),
  whatsappNumber: z.string().optional(),
})

export async function updateProfile(formData: FormData) {
  const session = await getSession()
  if (!session?.user?.id) return { ok: false, error: 'Not authenticated' }
  const parsed = profileSchema.safeParse(Object.fromEntries(formData.entries()))
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' }
  }
  const { name, phone, whatsappNumber } = parsed.data
  try {
    await query(
      `UPDATE "User" SET name = $1, phone = $2, "whatsappNumber" = $3, "updatedAt" = NOW() WHERE id = $4`,
      [name, phone ?? null, whatsappNumber || null, session.user.id],
    )
    revalidatePath('/account')
    revalidatePath('/account/profile')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'Could not update profile' }
  }
}

/**
 * Change the authenticated user's password. Requires the current password
 * to match. The new password is hashed with bcrypt (10 rounds) before storage.
 */
export async function changePassword(formData: FormData) {
  const session = await getSession()
  if (!session?.user?.id) return { ok: false, error: 'Not authenticated' }
  const currentPassword = String(formData.get('currentPassword') ?? '')
  const newPassword = String(formData.get('newPassword') ?? '')
  if (!currentPassword || !newPassword) {
    return { ok: false, error: 'Please enter your current and new password.' }
  }
  if (newPassword.length < 6) {
    return { ok: false, error: 'New password must be at least 6 characters.' }
  }
  if (currentPassword === newPassword) {
    return { ok: false, error: 'New password must be different from your current password.' }
  }
  // Fetch current password hash
  const user = await queryOne<any>(
    `SELECT "passwordHash" FROM "User" WHERE id = $1`,
    [session.user.id],
  )
  if (!user?.passwordHash) {
    return { ok: false, error: 'Your account has no password set.' }
  }
  const bcrypt = await import('bcryptjs')
  const ok = await bcrypt.compare(currentPassword, user.passwordHash)
  if (!ok) {
    return { ok: false, error: 'Your current password is incorrect.' }
  }
  const newHash = await bcrypt.hash(newPassword, 10)
  await query(
    `UPDATE "User" SET "passwordHash" = $1, "updatedAt" = NOW() WHERE id = $2`,
    [newHash, session.user.id],
  )
  return { ok: true }
}

// ============================================================
// SERVICES — service enquiry submission (public, guest-friendly)
// ============================================================

const serviceEnquirySchema = z.object({
  name: z.string().min(2, 'Please enter your full name'),
  email: z.string().email('Please enter a valid email'),
  phone: z.string().min(7, 'Please enter a valid phone number'),
  whatsappNumber: z.string().optional(),
  serviceSlug: z.string().min(1, 'Please select a service'),
  serviceName: z.string().min(1),
  occasion: z.string().optional(),
  preferredDate: z.string().optional(),
  preferredTime: z.string().optional(),
  location: z.string().optional(),
  budget: z.string().optional(),
  clothingSize: z.string().optional(),
  message: z.string().min(5, 'Please tell us a bit more about what you need'),
})

export async function submitServiceEnquiry(formData: FormData) {
  const parsed = serviceEnquirySchema.safeParse(Object.fromEntries(formData.entries()))
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Please check the form and try again.' }
  }
  const d = parsed.data

  // Optional: link to authenticated user if logged in
  const session = await getSession()
  const userId = session?.user?.id || null

  // Generate enquiry number: SVC-YYYY-NNNN
  const year = new Date().getFullYear()
  const countRow = await queryOne<any>(`SELECT COUNT(*)::int as c FROM "ServiceEnquiry"`)
  const enquiryNumber = `SVC-${year}-${String(num(countRow?.c) + 1).padStart(4, '0')}`

  try {
    const enquiryId = crypto.randomUUID()
    await query(
      `INSERT INTO "ServiceEnquiry" (
        id, "enquiryNumber", "userId", "customerName", email, phone, "whatsappNumber",
        "serviceSlug", "serviceName", occasion, "preferredDate", "preferredTime",
        location, budget, "clothingSize", message, status, "createdAt", "updatedAt"
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        $8, $9, $10, $11, $12,
        $13, $14, $15, $16, 'NEW', NOW(), NOW()
      )`,
      [
        enquiryId, enquiryNumber, userId, d.name, d.email.toLowerCase(), d.phone, d.whatsappNumber || null,
        d.serviceSlug, d.serviceName, d.occasion || null,
        d.preferredDate ? new Date(d.preferredDate) : null, d.preferredTime || null,
        d.location || null, d.budget || null, d.clothingSize || null, d.message,
      ],
    )
    await createStoreNotification({
      type: 'SYSTEM',
      title: `New service enquiry ${enquiryNumber}`,
      body: `${d.name} requested ${d.serviceName}.`,
      link: `/admin/services/enquiries/${enquiryId}`,
    })

    // ── Email alert to the store owner ──
    try {
      const settings = await queryOne<any>(`SELECT * FROM "AdminSettings" WHERE id = 'singleton'`)
      await notifyAdminServiceEnquiry({
        enquiryNumber,
        customerName: d.name,
        email: d.email.toLowerCase(),
        phone: d.phone,
        serviceSlug: d.serviceSlug,
        serviceName: d.serviceName,
        message: d.message,
        occasion: d.occasion || null,
        preferredDate: d.preferredDate ? new Date(d.preferredDate).toISOString() : null,
        location: d.location || null,
        budget: d.budget || null,
      }, settings?.supportEmail)
    } catch (e: any) {
      console.error('[email] service enquiry notification error:', e?.message)
    }

    revalidatePath('/admin/services/enquiries')
    return { ok: true, enquiryNumber }
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'Could not submit enquiry. Please try again.' }
  }
}
