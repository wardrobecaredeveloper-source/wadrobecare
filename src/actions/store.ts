'use server'
import { getDb } from '@/lib/db-lazy'
import { query, queryOne } from '@/lib/db-pg'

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
import { headers } from 'next/headers'
import { rateLimit, clientIpFromHeaders } from '@/lib/rate-limit'
import {
  sendOrderConfirmation,
  sendPaymentReceipt,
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
  const products = await (await getDb()).product.findMany({
    where: { id: { in: lines.map((l) => l.productId) } },
    select: {
      ...PRODUCT_SELECT_BASE,
      images: { orderBy: { position: 'asc' }, take: 1, select: { id: true, url: true, altText: true, position: true, productId: true } },
      variants: true,
      category: { select: CATEGORY_SELECT_BASE },
    },
  })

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
        categoryName: p.category.name,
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
    await (await getDb()).newsletterSubscriber.upsert({
      where: { email: parsed.data.email.toLowerCase() },
      update: { active: true },
      create: {
        email: parsed.data.email.toLowerCase(),
        name: parsed.data.name,
        source: 'footer',
      },
    })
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
  const products = await (await getDb()).product.findMany({
    where: { id: { in: data.lines.map((l) => l.productId) } },
    select: {
      ...PRODUCT_SELECT_BASE,
      variants: true,
      category: { select: CATEGORY_SELECT_BASE },
      images: { take: 1, orderBy: { position: 'asc' }, select: { id: true, url: true, altText: true, position: true, productId: true } },
    },
  })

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
    const campaignPrice = priceMap.get(p.id)
    let unitPrice: number
    let normalPrice: number = p.price
    let salePct: number | null = null
    let saleId: string | null = null
    let reasonSnapshot: string | null = null

    if (campaignPrice?.isCampaignPrice) {
      // Campaign price takes priority — this is the authoritative price from the server
      unitPrice = campaignPrice.price
      salePct = campaignPrice.discountPct
      saleId = campaignPrice.saleId ?? null
      reasonSnapshot = campaignPrice.dealReason ?? null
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
    })
  }

  if (!orderItemsData.length) {
    return { ok: false, error: 'No valid items in your bag.' }
  }

  // Apply coupon if provided
  let discount = 0
  if (data.couponCode) {
    const coupon = await (await getDb()).coupon.findUnique({ where: { code: data.couponCode.toUpperCase() } })
    if (coupon && coupon.active && (!coupon.endsAt || coupon.endsAt > new Date())) {
      if (coupon.minOrder && subtotal < coupon.minOrder) {
        return { ok: false, error: `Coupon requires a minimum order of ₦${coupon.minOrder.toLocaleString()}.` }
      }
      if (coupon.type === 'PERCENTAGE') {
        discount = (subtotal * coupon.value) / 100
        if (coupon.maxDiscount) discount = Math.min(discount, coupon.maxDiscount)
      } else {
        discount = coupon.value
      }
    }
  }

  // Delivery fee
  const settings = await (await getDb()).adminSettings.findUnique({ where: { id: 'singleton' } })
  const deliveryFee = calculateDeliveryFee(
    subtotal - discount,
    settings?.defaultDeliveryFee ?? 2500,
    settings?.freeDeliveryThreshold ?? 500000,
  )

  const total = Math.max(0, subtotal - discount + deliveryFee)

  // Create order
  const session = await getSession()
  const orderNumber = generateOrderNumber()
  const reference = `${orderNumber}-${Date.now().toString(36)}`

  const order = await (await getDb()).order.create({
    data: {
      orderNumber,
      userId: session?.user?.id,
      customerName: data.customerName,
      email: data.email.toLowerCase(),
      phone: data.phone,
      whatsappNumber: data.whatsappNumber,
      state: data.state,
      city: data.city,
      address: data.address,
      deliveryInstructions: data.deliveryInstructions,
      subtotal,
      deliveryFee,
      discount,
      total,
      couponCode: data.couponCode,
      paymentMethod: data.paymentMethod,
      status: data.paymentMethod === 'WHATSAPP' ? 'PENDING' : 'PENDING',
      paymentStatus: 'PENDING',
      items: { create: orderItemsData },
      statusHistory: {
        create: { status: 'PENDING', note: 'Order received' },
      },
      payments: data.paymentMethod === 'PAYSTACK' ? {
        create: {
          provider: 'PAYSTACK',
          reference,
          amount: total,
          status: 'PENDING',
        },
      } : undefined,
    },
    include: { items: true },
  })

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

  const payment = await (await getDb()).payment.findUnique({
    where: { reference },
    include: { order: { include: { items: true } } },
  })
  if (!payment) return { ok: false, error: 'Payment not found.' }

  if (payment.verified) {
    return { ok: true, orderNumber: payment.order.orderNumber, status: payment.order.status, total: payment.order.total }
  }

  const verifyResp = await verifyPaystackTransaction(reference)
  if (!verifyResp || !verifyResp.status) {
    return { ok: false, error: 'Payment verification failed.' }
  }

  const isMock = process.env.PAYSTACK_SECRET_KEY === 'sk_test_x' || !process.env.PAYSTACK_SECRET_KEY
  const paidAmount = verifyResp.data.amount / 100 // kobo → naira

  // Verify amount matches (skip for mock)
  if (!isMock && Math.abs(paidAmount - payment.amount) > 1) {
    await (await getDb()).payment.update({
      where: { id: payment.id },
      data: {
        status: 'FAILED',
        rawResponse: JSON.stringify(verifyResp),
      },
    })
    return { ok: false, error: 'Payment amount mismatch.' }
  }

  if (verifyResp.data.status !== 'success' && !isMock) {
    await (await getDb()).payment.update({
      where: { id: payment.id },
      data: { status: 'FAILED', rawResponse: JSON.stringify(verifyResp) },
    })
    return { ok: false, error: 'Payment was not successful.' }
  }

  // Mark payment verified — THIS is the only place an order becomes paid
  await db.$transaction(async (tx) => {
    await tx.payment.update({
      where: { id: payment.id },
      data: {
        status: 'SUCCESS',
        verified: true,
        paidAt: new Date(),
        rawResponse: JSON.stringify(verifyResp),
      },
    })

    await tx.order.update({
      where: { id: payment.orderId },
      data: {
        status: 'PAID',
        paymentStatus: 'SUCCESS',
        statusHistory: {
          create: { status: 'PAID', note: 'Payment confirmed' },
        },
      },
    })

    // Decrement stock for each order item
    for (const item of payment.order.items) {
      if (item.variantId) {
        await tx.productVariant.update({
          where: { id: item.variantId },
          data: { stock: { decrement: item.quantity } },
        })
      }
    }
  })

  // ── Payment receipt email (guarded: only reached when payment was not
  // previously verified, so duplicate verifications never double-send) ──
  try {
    const receiptSettings = await (await getDb()).adminSettings.findUnique({ where: { id: 'singleton' } })
    await sendPaymentReceipt(
      payment.order as unknown as EmailOrder,
      payment.order.items as unknown as EmailOrderItem[],
      { reference, paidAt: new Date() },
      receiptSettings?.supportEmail ?? undefined,
    )
  } catch (e: any) {
    console.error('[email] receipt flow error:', e?.message)
  }

  return { ok: true, orderNumber: payment.order.orderNumber, status: 'PAID', total: payment.order.total }
}

// ============================================================
// TRACK ORDER (public)
// ============================================================

export async function trackOrder(orderNumber: string) {
  if (!orderNumber) return null
  const order = await (await getDb()).order.findUnique({
    where: { orderNumber: orderNumber.trim().toUpperCase() },
    include: {
      items: true,
      statusHistory: { orderBy: { createdAt: 'asc' } },
    },
  })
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
  // Auth + permission gate
  const user = await requireStaffWithPermission('product.create')

  const parsed = productSchema.safeParse(input)
  if (!parsed.success) {
    // Surface the FULL list of validation errors — not just the first
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join(' · ')
    return { ok: false, error: `Validation failed: ${issues}` }
  }
  const data = parsed.data
  try {
    // Pre-check for SKU uniqueness — fail with a clear message instead of a Prisma error
    const existing = await (await getDb()).product.findUnique({ where: { sku: data.sku }, select: { id: true, name: true } })
    if (existing) {
      return { ok: false, error: `A product with SKU "${data.sku}" already exists (${existing.name}). Use a different SKU.` }
    }
    const existingSlug = await (await getDb()).product.findUnique({ where: { slug: data.slug }, select: { id: true, name: true } })
    if (existingSlug) {
      return { ok: false, error: `A product with slug "${data.slug}" already exists (${existingSlug.name}). Change the slug.` }
    }

    const created = await (await getDb()).product.create({
      data: {
        name: data.name,
        slug: data.slug,
        description: data.description,
        features: data.features,
        material: data.material,
        fit: data.fit,
        care: data.care,
        sku: data.sku,
        price: data.price,
        salePrice: data.salePrice,
        costPrice: data.costPrice,
        categoryId: data.categoryId,
        brandId: data.brandId || null,
        tags: data.tags,
        featured: data.featured ?? false,
        published: data.published ?? true,
        outOfStock: data.outOfStock ?? false,
        status: data.status ?? 'ACTIVE',
        weightKg: data.weightKg,
        lengthCm: data.lengthCm,
        widthCm: data.widthCm,
        heightCm: data.heightCm,
        freeShipping: data.freeShipping,
        shippingClass: data.shippingClass,
        seoTitle: data.seoTitle,
        seoDescription: data.seoDescription,
        seoKeywords: data.seoKeywords,
        images: {
          create: data.images.map((url, i) => ({ url, altText: data.name, position: i })),
        },
        variants: {
          create: data.variants.map((v) => ({
            size: v.size,
            sku: v.sku ?? `${data.sku}-${v.size}`,
            barcode: v.barcode,
            price: v.price,
            stock: v.stock,
            lowStockThreshold: v.lowStockThreshold ?? 5,
            imageUrl: v.imageUrl,
            weightKg: v.weightKg,
          })),
        },
      },
      // Use explicit select to avoid fetching the new SEO columns
      // (seoH1, noindex, inSitemap) that may not exist on the DB yet.
      select: {
        ...PRODUCT_SELECT_BASE,
        images: { select: { id: true, url: true, altText: true, position: true, productId: true } },
        variants: true,
      },
    })

    // Audit log
    await auditLog({
      actorId: user.id,
      action: 'product.create',
      entityType: 'Product',
      entityId: created.id,
      after: { name: created.name, slug: created.slug, sku: created.sku, price: created.price, salePrice: created.salePrice },
      description: `Created product "${created.name}" (SKU ${created.sku}, ₦${created.price.toLocaleString()})`,
    })

    revalidatePath('/shop')
    revalidatePath('/admin/products')
    return { ok: true, id: created.id }
  } catch (e: any) {
    // Unwrap Prisma errors to be useful to the admin
    let msg = e?.message ?? 'Could not create product'
    if (e?.code === 'P2002') {
      msg = `Unique constraint failed on ${(e?.meta?.target as string[])?.join(', ') ?? 'unknown field'}. This value already exists.`
    }
    return { ok: false, error: msg }
  }
}

export async function adminUpdateProduct(id: string, input: Record<string, any>) {
  // Auth + permission gate
  const user = await requireStaffWithPermission('product.update')

  const parsed = productSchema.safeParse(input)
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join(' · ')
    return { ok: false, error: `Validation failed: ${issues}` }
  }
  const data = parsed.data
  try {
    // Fetch existing for audit diff — use explicit select to avoid fetching
    // the new SEO columns (seoH1, noindex, inSitemap) that may not exist on
    // the production DB yet (migration not applied).
    const before = await (await getDb()).product.findUnique({
      where: { id },
      select: {
        ...PRODUCT_SELECT_BASE,
        images: { select: { id: true, url: true, altText: true, position: true, productId: true } },
        variants: true,
      },
    })
    if (!before) {
      return { ok: false, error: 'Product not found' }
    }

    // Pre-check for SKU uniqueness — make sure we're not colliding with another product
    if (data.sku !== before.sku) {
      const skuCollision = await (await getDb()).product.findUnique({ where: { sku: data.sku }, select: { id: true, name: true } })
      if (skuCollision && skuCollision.id !== id) {
        return { ok: false, error: `A different product (${skuCollision.name}) already uses SKU "${data.sku}".` }
      }
    }
    if (data.slug !== before.slug) {
      const slugCollision = await (await getDb()).product.findUnique({ where: { slug: data.slug }, select: { id: true, name: true } })
      if (slugCollision && slugCollision.id !== id) {
        return { ok: false, error: `A different product (${slugCollision.name}) already uses slug "${data.slug}".` }
      }
    }

    await db.$transaction(async (tx) => {
      await tx.product.update({
        where: { id },
        data: {
          name: data.name,
          slug: data.slug,
          description: data.description,
          features: data.features,
          material: data.material,
          fit: data.fit,
          care: data.care,
          sku: data.sku,
          price: data.price,
          salePrice: data.salePrice,
          costPrice: data.costPrice,
          categoryId: data.categoryId,
          brandId: data.brandId || null,
          tags: data.tags,
          featured: data.featured ?? false,
          published: data.published ?? true,
          outOfStock: data.outOfStock ?? false,
          // Only update status if explicitly provided (e.g. Send-to-Trash flow)
          ...(data.status ? { status: data.status } : {}),
          weightKg: data.weightKg,
          lengthCm: data.lengthCm,
          widthCm: data.widthCm,
          heightCm: data.heightCm,
          freeShipping: data.freeShipping,
          shippingClass: data.shippingClass,
          seoTitle: data.seoTitle,
          seoDescription: data.seoDescription,
          seoKeywords: data.seoKeywords,
        },
      })
      // Replace images
      await tx.productImage.deleteMany({ where: { productId: id } })
      await tx.productImage.createMany({
        data: data.images.map((url, i) => ({ url, altText: data.name, position: i, productId: id })),
      })
      // Replace variants (simple approach — could be improved for diffing)
      await tx.productVariant.deleteMany({ where: { productId: id } })
      await tx.productVariant.createMany({
        data: data.variants.map((v) => ({
          productId: id,
          size: v.size,
          sku: v.sku ?? `${data.sku}-${v.size}`,
          barcode: v.barcode,
          price: v.price,
          stock: v.stock,
          lowStockThreshold: v.lowStockThreshold ?? 5,
          imageUrl: v.imageUrl,
          weightKg: v.weightKg,
        })),
      })
    })

    // Audit log
    if (before) {
      const changes = diffChangedFields(
        { name: before.name, price: before.price, salePrice: before.salePrice, featured: before.featured, published: before.published, sku: before.sku, outOfStock: before.outOfStock },
        { name: data.name, price: data.price, salePrice: data.salePrice, featured: data.featured, published: data.published, sku: data.sku, outOfStock: data.outOfStock },
      )
      const desc = Object.keys(changes).length > 0
        ? `Updated product "${data.name}" — ${describeChanges(changes, { name: 'name', price: 'price', salePrice: 'salePrice', featured: 'featured', published: 'published', sku: 'SKU', outOfStock: 'outOfStock' })}`
        : `Updated product "${data.name}" (images/variants refreshed)`
      await auditLog({
        actorId: user.id,
        action: 'product.update',
        entityType: 'Product',
        entityId: id,
        before: { name: before.name, sku: before.sku, price: before.price },
        after: { name: data.name, sku: data.sku, price: data.price },
        description: desc,
      })
    }

    revalidatePath('/shop')
    revalidatePath('/admin/products')
    revalidatePath(`/product/${data.slug}`)
    return { ok: true }
  } catch (e: any) {
    let msg = e?.message ?? 'Could not update product'
    if (e?.code === 'P2002') {
      msg = `Unique constraint failed on ${(e?.meta?.target as string[])?.join(', ') ?? 'unknown field'}. This value already exists.`
    }
    return { ok: false, error: msg }
  }
}

export async function adminDeleteProduct(id: string) {
  const user = await requireStaffWithPermission('product.delete')
  try {
    const product = await (await getDb()).product.findUnique({ where: { id }, select: { name: true, sku: true, slug: true } })
    if (!product) return { ok: false, error: 'Product not found' }

    await (await getDb()).product.delete({ where: { id } })

    await auditLog({
      actorId: user.id,
      action: 'product.delete',
      entityType: 'Product',
      entityId: id,
      before: product,
      description: `Deleted product "${product.name}" (SKU ${product.sku})`,
    })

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
  // Permission: cancel/refund have stricter requirements than status update
  const permCode = status === 'CANCELLED' || status === 'REFUNDED' || status === 'PARTIALLY_REFUNDED'
    ? 'order.refund'
    : 'order.update_status'
  const user = await requireStaffWithPermission(permCode)

  try {
    const before = await (await getDb()).order.findUnique({
      where: { id: orderId },
      select: { orderNumber: true, status: true, trackingNumber: true, customerName: true },
    })
    if (!before) return { ok: false, error: 'Order not found' }

    await db.$transaction(async (tx) => {
      await tx.order.update({
        where: { id: orderId },
        data: {
          status,
          ...(trackingNumber !== undefined ? { trackingNumber } : {}),
          ...(trackingUrl !== undefined ? { trackingUrl } : {}),
          // Set timestamps for shipped/delivered/cancelled
          ...(status === 'SHIPPED' ? { shippedAt: new Date() } : {}),
          ...(status === 'DELIVERED' ? { deliveredAt: new Date() } : {}),
          ...(status === 'CANCELLED' ? { cancelledAt: new Date() } : {}),
          statusHistory: { create: { status, note } },
        },
      })
    })

    await auditLog({
      actorId: user.id,
      action: 'order.update_status',
      entityType: 'Order',
      entityId: orderId,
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
    const before = await (await getDb()).adminSettings.findUnique({ where: { id: 'singleton' } })
    await (await getDb()).adminSettings.upsert({
      where: { id: 'singleton' },
      update: input,
      create: { id: 'singleton', ...input },
    })
    await auditLog({
      actorId: user.id,
      action: 'settings.update',
      entityType: 'AdminSettings',
      entityId: 'singleton',
      before,
      after: input,
      description: 'Updated store settings',
    })
    revalidatePath('/admin/settings')
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

export async function adminUpdateHomepageContent(input: Record<string, any>) {
  const user = await requireStaffWithPermission('cms.manage')
  try {
    const before = await (await getDb()).homepageContent.findUnique({ where: { id: 'singleton' } })
    await (await getDb()).homepageContent.upsert({
      where: { id: 'singleton' },
      update: input,
      create: { id: 'singleton', ...input },
    })
    await auditLog({
      actorId: user.id,
      action: 'cms.update',
      entityType: 'HomepageContent',
      entityId: 'singleton',
      before,
      after: input,
      description: 'Updated homepage content',
    })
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
    const staff = await (await getDb()).user.findMany({
      where: { role: { not: 'CUSTOMER' }, active: true },
      select: { id: true },
    })
    if (!staff.length) return
    await (await getDb()).notification.createMany({
      data: staff.map((s) => ({
        recipientId: s.id,
        type: input.type,
        title: input.title,
        body: input.body,
        link: input.link,
      })),
    })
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
      await (await getDb()).address.updateMany({
        where: { userId: session.user.id },
        data: { isDefault: false },
      })
    }
    if (id) {
      await (await getDb()).address.update({ where: { id }, data })
    } else {
      await (await getDb()).address.create({ data: { ...data, userId: session.user.id } })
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
  await (await getDb()).address.deleteMany({ where: { id, userId: session.user.id } })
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
  const count = await (await getDb()).serviceEnquiry.count()
  const enquiryNumber = `SVC-${year}-${String(count + 1).padStart(4, '0')}`

  try {
    const created = await (await getDb()).serviceEnquiry.create({
      data: {
        enquiryNumber,
        userId,
        customerName: d.name,
        email: d.email.toLowerCase(),
        phone: d.phone,
        whatsappNumber: d.whatsappNumber || null,
        serviceSlug: d.serviceSlug,
        serviceName: d.serviceName,
        occasion: d.occasion || null,
        preferredDate: d.preferredDate ? new Date(d.preferredDate) : null,
        preferredTime: d.preferredTime || null,
        location: d.location || null,
        budget: d.budget || null,
        clothingSize: d.clothingSize || null,
        message: d.message,
      },
    })
    await createStoreNotification({
      type: 'SYSTEM',
      title: `New service enquiry ${created.enquiryNumber}`,
      body: `${created.customerName} requested ${created.serviceName}.`,
      link: `/admin/services/enquiries/${created.id}`,
    })

    // ── Email alert to the store owner ──
    // Best-effort — never blocks the enquiry submission.
    try {
      const settings = await (await getDb()).adminSettings.findUnique({ where: { id: 'singleton' } })
      await notifyAdminServiceEnquiry({
        enquiryNumber: created.enquiryNumber,
        customerName: created.customerName,
        email: created.email,
        phone: created.phone,
        serviceSlug: created.serviceSlug,
        serviceName: created.serviceName,
        message: created.message,
        occasion: created.occasion,
        preferredDate: created.preferredDate?.toISOString() ?? null,
        location: created.location,
        budget: created.budget,
      }, settings?.supportEmail)
    } catch (e: any) {
      console.error('[email] service enquiry notification error:', e?.message)
    }

    revalidatePath('/admin/services/enquiries')
    return { ok: true, enquiryNumber: created.enquiryNumber }
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'Could not submit enquiry. Please try again.' }
  }
}
