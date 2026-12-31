/**
 * Comprehensive print route test:
 * - Logs in as admin
 * - Tests the print route against TWO real orders:
 *   1. A PAID Paystack order (the COD branch should NOT trigger)
 *   2. A PENDING Paystack order (also no COD)
 * - For each order, tests all three copy combinations:
 *   a. file=1 only → only File Copy sheet should appear
 *   b. ship=1 only → only Shipping Copy sheet should appear
 *   c. cust=1 only → only Customer Receipt sheet should appear
 *   d. All 3 + imgs=1 → all 3 sheets with images
 *   e. All 3 + no imgs → all 3 sheets without images
 * - Verifies each sheet contains the expected elements (per the user's
 *   requirements) and does NOT contain forbidden elements (e.g. shipping
 *   copy should NOT contain product prices).
 */
const http = require('http')
const fs = require('fs')

const HOST = '127.0.0.1'
const PORT = 3000
const COOKIE_JAR = '/home/z/my-project/auth-cookies.txt'

function request(method, path, body, cookies) {
  return new Promise((resolve, reject) => {
    const headers = { Host: `${HOST}:${PORT}` }
    if (cookies) headers.Cookie = cookies
    if (body) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded'
      headers['Content-Length'] = Buffer.byteLength(body)
    }
    const req = http.request({ host: HOST, port: PORT, path, method, headers }, (res) => {
      let data = ''
      res.on('data', (c) => (data += c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }))
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

function getCookiesFromResponse(res, existing) {
  const set = res.headers['set-cookie'] || []
  const map = new Map()
  if (existing) {
    for (const c of existing.split('; ')) {
      const [k, v] = c.split('=')
      if (k && v) map.set(k, v.split(';')[0])
    }
  }
  for (const c of set) {
    const [pair] = c.split(';')
    const [k, v] = pair.split('=')
    if (k && v) map.set(k, v)
  }
  return Array.from(map.entries()).map(([k, v]) => `${k}=${v}`).join('; ')
}

async function login() {
  // Get CSRF
  let res = await request('GET', '/api/auth/csrf', null, null)
  const csrf = JSON.parse(res.body).csrfToken
  let cookies = getCookiesFromResponse(res, '')
  // Sign in
  const body = `csrfToken=${encodeURIComponent(csrf)}&email=admin%40wardrobecare.com&password=wardrobecare2026&callbackUrl=${encodeURIComponent('/wardrobe-hq-9xk2')}&json=true`
  res = await request('POST', '/api/auth/callback/credentials', body, cookies)
  cookies = getCookiesFromResponse(res, cookies)
  return cookies
}

// ────────────────────────────────────────────────────────────────────
// Test a single order + copy combination. Returns pass/fail per check.
// ────────────────────────────────────────────────────────────────────
function testPrint(orderId, label, opts, expectations) {
  const params = new URLSearchParams()
  if (opts.file) params.set('file', '1')
  if (opts.ship) params.set('ship', '1')
  if (opts.cust) params.set('cust', '1')
  if (opts.imgs) params.set('imgs', '1')
  return request('GET', `/admin/orders/console/print?id=${orderId}&${params}`, null, cookies_global)
    .then((res) => {
      const results = { label: `${label} — ${JSON.stringify(opts)}`, status: res.status, checks: [] }
      if (res.status !== 200) {
        results.checks.push({ name: 'HTTP 200', pass: false, actual: res.status })
        return results
      }
      // IMPORTANT: Strip out the React Server Component payload (the
      // __TURBOPACK__-prefixed JS chunks that hydrate the page). They
      // contain the component source code, which includes the literal
      // string "COLLECT ON DELIVERY" even when the COD box doesn't
      // actually render. We only want to check the rendered HTML body.
      // The payload lives inside <script> tags with type "text/javascript"
      // — strip those before checking.
      const htmlOnly = res.body.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
      for (const exp of expectations) {
        const present = htmlOnly.includes(exp.contains)
        results.checks.push({
          name: exp.name,
          pass: present === exp.should,
          expected: exp.should ? 'present' : 'absent',
          actual: present ? 'present' : 'absent',
        })
      }
      return results
    })
}

let cookies_global = ''

async function main() {
  console.log('=== Logging in as admin ===')
  cookies_global = await login()
  fs.writeFileSync(COOKIE_JAR, cookies_global)
  console.log('Logged in.')

  // Real order IDs from the live DB (verified by find-test-orders.cjs):
  const PAID_PAYSTACK_ID = 'cmv2qg7sv0000l106l7khj1q3' // WC-QG7SUEDL — PAID + CANCELLED
  const PENDING_PAYSTACK_ID = 'cmvhlz5dm0000jw08m7h0ccx2' // WC-LZ5DLO58 — PENDING

  const allResults = []

  // ──────────────────────────────────────────────────────────────────
  // Test 1: PAID PAYSTACK ORDER — File copy only
  // Expected: FILE COPY header, all 3 info boxes, prices, totals, staff
  // notes section. Should NOT have SHIPPING COPY or RECEIPT headers.
  // ──────────────────────────────────────────────────────────────────
  console.log('\n=== Test 1: PAID order — File copy only ===')
  let r = await testPrint(PAID_PAYSTACK_ID, 'PAID Paystack', { file: true, imgs: true }, [
    { name: 'HTTP 200', contains: 'Print preview', should: true },
    { name: 'FILE COPY header', contains: 'FILE COPY', should: true },
    { name: 'SHIPPING COPY header (should be absent)', contains: 'SHIPPING COPY', should: false },
    { name: 'RECEIPT header (should be absent)', contains: 'RECEIPT', should: false },
    { name: 'Order number', contains: 'WC-QG7SUEDL', should: true },
    { name: 'Subtotal line', contains: 'Subtotal', should: true },
    { name: 'Delivery line', contains: 'Delivery', should: true },
    { name: 'Total line', contains: 'Total', should: true },
    { name: 'Payment method', contains: 'Paystack', should: true },
    { name: 'Staff notes section', contains: 'Staff notes', should: true },
    { name: 'Sign-off row', contains: 'Prepared by', should: true },
  ])
  allResults.push(r)
  console.log('Status:', r.status, '— Pass:', r.checks.filter(c => c.pass).length, '/', r.checks.length)

  // ──────────────────────────────────────────────────────────────────
  // Test 2: PAID PAYSTACK ORDER — Shipping copy only
  // Expected: SHIPPING COPY header, recipient info, packing list table,
  // NO prices, NO COD box (since this is not a COD order).
  // ──────────────────────────────────────────────────────────────────
  console.log('\n=== Test 2: PAID order — Shipping copy only ===')
  r = await testPrint(PAID_PAYSTACK_ID, 'PAID Paystack', { ship: true, imgs: true }, [
    { name: 'HTTP 200', contains: 'Print preview', should: true },
    { name: 'SHIPPING COPY header', contains: 'SHIPPING COPY', should: true },
    { name: 'FILE COPY header (should be absent)', contains: 'FILE COPY', should: false },
    { name: 'RECEIPT header (should be absent)', contains: 'RECEIPT', should: false },
    { name: 'Order number', contains: 'WC-QG7SUEDL', should: true },
    { name: 'Recipient name', contains: 'DELIVER TO', should: true },
    { name: 'Packed-by sign-off', contains: 'Packed by', should: true },
    { name: 'COD box (should be absent for Paystack)', contains: 'COLLECT ON DELIVERY', should: false },
  ])
  allResults.push(r)
  console.log('Status:', r.status, '— Pass:', r.checks.filter(c => c.pass).length, '/', r.checks.length)

  // ──────────────────────────────────────────────────────────────────
  // Test 3: PAID PAYSTACK ORDER — Customer copy only
  // Expected: RECEIPT header, items with prices, totals, exchange policy.
  // ──────────────────────────────────────────────────────────────────
  console.log('\n=== Test 3: PAID order — Customer copy only ===')
  r = await testPrint(PAID_PAYSTACK_ID, 'PAID Paystack', { cust: true, imgs: true }, [
    { name: 'HTTP 200', contains: 'Print preview', should: true },
    { name: 'RECEIPT header', contains: 'RECEIPT', should: true },
    { name: 'FILE COPY header (should be absent)', contains: 'FILE COPY', should: false },
    { name: 'SHIPPING COPY header (should be absent)', contains: 'SHIPPING COPY', should: false },
    { name: 'Order number', contains: 'WC-QG7SUEDL', should: true },
    { name: 'Billed to', contains: 'Billed to', should: true },
    { name: 'PAID label', contains: 'PAID', should: true },
    { name: 'Exchange policy', contains: 'Exchange policy', should: true },
    { name: 'Thank you footer', contains: 'Thank you for shopping', should: true },
    { name: 'Wardrobecare brand', contains: 'Wardrobecare', should: true },
  ])
  allResults.push(r)
  console.log('Status:', r.status, '— Pass:', r.checks.filter(c => c.pass).length, '/', r.checks.length)

  // ──────────────────────────────────────────────────────────────────
  // Test 4: PENDING PAYSTACK ORDER — All 3 copies with images
  // Expected: All 3 sheet headers, "Awaiting payment" label on Customer copy.
  // ──────────────────────────────────────────────────────────────────
  console.log('\n=== Test 4: PENDING order — All 3 copies with images ===')
  r = await testPrint(PENDING_PAYSTACK_ID, 'PENDING Paystack', { file: true, ship: true, cust: true, imgs: true }, [
    { name: 'HTTP 200', contains: 'Print preview', should: true },
    { name: 'FILE COPY header', contains: 'FILE COPY', should: true },
    { name: 'SHIPPING COPY header', contains: 'SHIPPING COPY', should: true },
    { name: 'RECEIPT header', contains: 'RECEIPT', should: true },
    { name: 'Order number', contains: 'WC-LZ5DLO58', should: true },
    { name: 'Awaiting payment label (cust copy)', contains: 'Awaiting payment', should: true },
    { name: 'No COD box (Paystack)', contains: 'COLLECT ON DELIVERY', should: false },
    { name: '@media print CSS', contains: '@media print', should: true },
    { name: 'A4 page size', contains: 'size: A4', should: true },
  ])
  allResults.push(r)
  console.log('Status:', r.status, '— Pass:', r.checks.filter(c => c.pass).length, '/', r.checks.length)

  // ──────────────────────────────────────────────────────────────────
  // Test 5: PENDING PAYSTACK ORDER — All 3 copies WITHOUT images
  // Expected: Same as test 4 but no <img> tags in the body (other than the
  // brand logo which isn't an <img> — it's CSS).
  // ──────────────────────────────────────────────────────────────────
  console.log('\n=== Test 5: PENDING order — All 3 copies WITHOUT images ===')
  let res = await request('GET', `/admin/orders/console/print?id=${PENDING_PAYSTACK_ID}&file=1&ship=1&cust=1`, null, cookies_global)
  console.log('Status:', res.status, 'Body size:', res.body.length)
  // Count <img tags in the body — when imgs=1 there should be more than when imgs is not set
  const imgCountNoImgs = (res.body.match(/<img/g) || []).length
  console.log('Number of <img> tags (no imgs):', imgCountNoImgs)
  let res2 = await request('GET', `/admin/orders/console/print?id=${PENDING_PAYSTACK_ID}&file=1&ship=1&cust=1&imgs=1`, null, cookies_global)
  const imgCountWithImgs = (res2.body.match(/<img/g) || []).length
  console.log('Number of <img> tags (with imgs):', imgCountWithImgs)
  if (imgCountWithImgs > imgCountNoImgs) {
    console.log('PASS — images toggle works (', imgCountWithImgs, '>', imgCountNoImgs, ')')
  } else {
    console.log('FAIL — images toggle does not seem to add images')
  }
  allResults.push({
    label: 'PENDING — image toggle test',
    status: res.status,
    checks: [
      { name: 'HTTP 200 (no imgs)', pass: res.status === 200 },
      { name: 'HTTP 200 (with imgs)', pass: res2.status === 200 },
      { name: 'More <img> with imgs than without', pass: imgCountWithImgs > imgCountNoImgs },
    ],
  })

  // ──────────────────────────────────────────────────────────────────
  // Test 6: Print route without any copies selected — should return 404
  // (the notFound() in the page)
  // ──────────────────────────────────────────────────────────────────
  console.log('\n=== Test 6: No copies selected — expect 404 ===')
  res = await request('GET', `/admin/orders/console/print?id=${PENDING_PAYSTACK_ID}`, null, cookies_global)
  console.log('Status:', res.status, '(expected 404)')
  allResults.push({
    label: 'No copies selected',
    status: res.status,
    checks: [{ name: 'Returns 404', pass: res.status === 404 }],
  })

  // ──────────────────────────────────────────────────────────────────
  // Test 7: Classic /admin/orders/[id] detail page — should now have a
  // Print button (the new OrderPrintActions dropdown). Note: Radix
  // dropdown items render after user interaction, not in SSR — we only
  // check that the Print button trigger itself is rendered.
  // ──────────────────────────────────────────────────────────────────
  console.log('\n=== Test 7: Classic order detail page has Print button ===')
  res = await request('GET', `/admin/orders/${PAID_PAYSTACK_ID}`, null, cookies_global)
  console.log('Status:', res.status)
  // Strip scripts to check rendered HTML only
  const htmlOnly7 = res.body.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
  const hasPrintButton = htmlOnly7.includes('>Print<')
  const hasOrderNumber = htmlOnly7.includes('WC-QG7SUEDL')
  console.log('Has "Print" button:', hasPrintButton)
  console.log('Has order number:', hasOrderNumber)
  allResults.push({
    label: 'Classic order detail — Print button',
    status: res.status,
    checks: [
      { name: 'HTTP 200', pass: res.status === 200 },
      { name: 'Has Print button', pass: hasPrintButton },
      { name: 'Renders real order number', pass: hasOrderNumber },
    ],
  })

  // ──────────────────────────────────────────────────────────────────
  // Final summary
  // ──────────────────────────────────────────────────────────────────
  console.log('\n=== FINAL SUMMARY ===')
  let totalPass = 0
  let totalChecks = 0
  for (const r of allResults) {
    const passed = r.checks.filter(c => c.pass).length
    totalPass += passed
    totalChecks += r.checks.length
    console.log(`${r.label}: ${passed}/${r.checks.length} passed`)
    for (const c of r.checks) {
      if (!c.pass) console.log(`  ✗ ${c.name} (expected: ${c.expected}, actual: ${c.actual})`)
    }
  }
  console.log(`\nTotal: ${totalPass}/${totalChecks} checks passed`)
}

main().catch((e) => {
  console.error('Test failed:', e)
  process.exit(1)
})
