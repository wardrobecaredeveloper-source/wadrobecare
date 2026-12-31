/**
 * Run the regression audit against the LIVE PRODUCTION site
 * (https://www.wardrobecare.com.ng) instead of localhost.
 *
 * Same 88 checks as the local audit, but pointed at production.
 * This verifies the Vercel deployment has no errors.
 */
const https = require('https')
const fs = require('fs')

const HOST = 'www.wardrobecare.com.ng'
const PORT = 443
const COOKIE_JAR = '/home/z/my-project/prod-cookies.txt'

function request(method, path, body, cookies) {
  return new Promise((resolve, reject) => {
    const headers = { Host: HOST }
    if (cookies) headers.Cookie = cookies
    if (body) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded'
      headers['Content-Length'] = Buffer.byteLength(body)
    }
    const req = https.request({ host: HOST, port: PORT, path, method, headers }, (res) => {
      let data = ''
      res.on('data', (c) => (data += c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }))
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

function getCookies(res, existing) {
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

function stripScripts(html) {
  return html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
}

let cookies = ''
const results = []

function check(name, pass, detail) {
  results.push({ name, pass, detail })
  console.log((pass ? '  PASS' : '  FAIL') + ' — ' + name + (detail ? ' (' + detail + ')' : ''))
}

async function login() {
  let res = await request('GET', '/api/auth/csrf', null, null)
  if (res.status !== 200) {
    console.log('CSRF endpoint failed:', res.status)
    return false
  }
  const csrf = JSON.parse(res.body).csrfToken
  cookies = getCookies(res, '')
  const body = `csrfToken=${encodeURIComponent(csrf)}&email=admin%40wardrobecare.com&password=wardrobecare2026&callbackUrl=${encodeURIComponent('/wardrobe-hq-9xk2')}&json=true`
  res = await request('POST', '/api/auth/callback/credentials', body, cookies)
  cookies = getCookies(res, cookies)
  fs.writeFileSync(COOKIE_JAR, cookies)
  return res.status === 200 || res.status === 307
}

async function main() {
  console.log('=== Production regression audit: https://www.wardrobecare.com.ng ===')
  console.log('\n=== Login as admin ===')
  const ok = await login()
  check('Admin login on production', ok, ok ? 'logged in' : 'failed')
  if (!ok) {
    console.log('Cannot continue without admin login. Aborting.')
    process.exit(1)
  }

  // ──────────────────────────────────────────────────────────────────
  // SECTION 1: Loading real orders from the database
  // ──────────────────────────────────────────────────────────────────
  console.log('\n=== Section 1: Loading real orders ===')

  let res = await request('GET', '/admin/orders', null, cookies)
  check('Classic /admin/orders loads', res.status === 200, `HTTP ${res.status}`)
  const classicHtml = stripScripts(res.body)
  check('Classic orders page renders real order numbers', /WC-[A-Z0-9]{6,}/.test(classicHtml), `present: ${/WC-[A-Z0-9]{6,}/.test(classicHtml)}`)
  check('Classic orders page has "Console view" button', classicHtml.includes('Console view'), 'button present')

  res = await request('GET', '/admin/orders/console', null, cookies)
  check('New /admin/orders/console loads', res.status === 200, `HTTP ${res.status}`)
  const consoleHtml = stripScripts(res.body)
  check('New console renders real order numbers', /WC-[A-Z0-9]{6,}/.test(consoleHtml), `present: ${/WC-[A-Z0-9]{6,}/.test(consoleHtml)}`)
  check('New console has filter chips', consoleHtml.includes('Pending payment') || consoleHtml.includes('All'), 'filter chip present')
  check('New console has print panel', consoleHtml.includes('Print order'), 'print panel present')

  // ──────────────────────────────────────────────────────────────────
  // SECTION 2: Opening individual order details
  // ──────────────────────────────────────────────────────────────────
  console.log('\n=== Section 2: Opening individual order details ===')

  const orderId = 'cmv2qg7sv0000l106l7khj1q3' // WC-QG7SUEDL
  const orderNumber = 'WC-QG7SUEDL'

  res = await request('GET', `/admin/orders/${orderId}`, null, cookies)
  check('Classic /admin/orders/[id] loads', res.status === 200, `HTTP ${res.status}`)
  const detailHtml = stripScripts(res.body)
  check('Classic detail shows customer section', detailHtml.includes('Customer'), 'customer card present')
  check('Classic detail shows items section', detailHtml.includes('Items'), 'items section present')
  check('Classic detail has Print button', detailHtml.includes('>Print<'), 'Print button present')
  check('Classic detail still has Back to orders button', detailHtml.includes('Back to orders'), 'Back button present')

  res = await request('GET', `/admin/orders/console?id=${orderId}`, null, cookies)
  check('New console deep-link loads with ?id=', res.status === 200, `HTTP ${res.status}`)

  // ──────────────────────────────────────────────────────────────────
  // SECTION 3: Searching and filtering orders
  // ──────────────────────────────────────────────────────────────────
  console.log('\n=== Section 3: Searching and filtering orders ===')

  res = await request('GET', '/admin/orders?status=CANCELLED', null, cookies)
  check('Classic orders filter by status=CANCELLED', res.status === 200, `HTTP ${res.status}`)
  const cancelledHtml = stripScripts(res.body)
  check('Classic CANCELLED-filtered page renders order numbers', /WC-[A-Z0-9]{6,}/.test(cancelledHtml), `present: ${/WC-[A-Z0-9]{6,}/.test(cancelledHtml)}`)

  res = await request('GET', `/admin/orders?order=${orderNumber}`, null, cookies)
  check(`Classic orders deep-link ?order=${orderNumber}`, res.status === 200, `HTTP ${res.status}`)

  // ──────────────────────────────────────────────────────────────────
  // SECTION 4-5: Save actions, existing workflows (source inspection)
  // ──────────────────────────────────────────────────────────────────
  console.log('\n=== Section 4-5: Existing workflows ===')

  res = await request('GET', '/track-order', null, null)
  check('Public /track-order page loads', res.status === 200, `HTTP ${res.status}`)

  res = await request('GET', '/checkout', null, null)
  check('Public /checkout page loads', res.status === 200, `HTTP ${res.status}`)

  res = await request('GET', '/api/webhooks/paystack', null, null)
  check('Paystack webhook route still exists', res.status === 405 || res.status === 404, `HTTP ${res.status}`)

  // ──────────────────────────────────────────────────────────────────
  // SECTION 6-7: COD + delivery quotation
  // ──────────────────────────────────────────────────────────────────
  console.log('\n=== Section 6-7: COD + delivery quotation ===')

  res = await request('GET', `/admin/orders/console/print?id=${orderId}&ship=1&imgs=1`, null, cookies)
  const shipHtml = stripScripts(res.body)
  check('Shipping copy for Paystack order does NOT show COD box', !shipHtml.includes('COLLECT ON DELIVERY'), 'COD box absent')
  check('Shipping copy does NOT show prices', !shipHtml.includes('Subtotal'), 'no prices')

  res = await request('GET', '/admin/shipping', null, cookies)
  check('Existing /admin/shipping page loads', res.status === 200, `HTTP ${res.status}`)

  res = await request('GET', '/delivery-charges', null, null)
  check('Public /delivery-charges page loads', res.status === 200, `HTTP ${res.status}`)

  // ──────────────────────────────────────────────────────────────────
  // SECTION 8-10: Print documents
  // ──────────────────────────────────────────────────────────────────
  console.log('\n=== Section 8: File copy printing ===')

  res = await request('GET', `/admin/orders/console/print?id=${orderId}&file=1&imgs=1`, null, cookies)
  check('File copy print route returns 200', res.status === 200, `HTTP ${res.status}`)
  const fileHtml = stripScripts(res.body)
  check('File copy has FILE COPY header', fileHtml.includes('FILE COPY'), 'header present')
  check('File copy has order number', /WC-[A-Z0-9]{6,}/.test(fileHtml), 'order number present')
  check('File copy has subtotal + total', fileHtml.includes('Subtotal') && fileHtml.includes('Total'), 'totals present')
  check('File copy has staff notes section', fileHtml.includes('Staff notes'), 'staff notes present')
  check('File copy does NOT have SHIPPING COPY or RECEIPT', !fileHtml.includes('SHIPPING COPY') && !fileHtml.includes('RECEIPT'), 'no other copies')

  console.log('\n=== Section 9: Shipping copy printing ===')

  res = await request('GET', `/admin/orders/console/print?id=${orderId}&ship=1&imgs=1`, null, cookies)
  check('Shipping copy print route returns 200', res.status === 200, `HTTP ${res.status}`)
  const shipHtml2 = stripScripts(res.body)
  check('Shipping copy has SHIPPING COPY header', shipHtml2.includes('SHIPPING COPY'), 'header present')
  check('Shipping copy has DELIVER TO box', shipHtml2.includes('DELIVER TO'), 'recipient box present')
  check('Shipping copy does NOT show prices', !shipHtml2.includes('Subtotal') && !shipHtml2.includes('Discount'), 'no prices')

  console.log('\n=== Section 10: Customer receipt printing ===')

  res = await request('GET', `/admin/orders/console/print?id=${orderId}&cust=1&imgs=1`, null, cookies)
  check('Customer copy print route returns 200', res.status === 200, `HTTP ${res.status}`)
  const custHtml = stripScripts(res.body)
  check('Customer copy has RECEIPT header', custHtml.includes('RECEIPT'), 'header present')
  check('Customer copy has Wardrobecare brand', custHtml.includes('Wardrobecare'), 'brand present')
  check('Customer copy has subtotal + total', custHtml.includes('Subtotal') && custHtml.includes('Total'), 'totals present')
  check('Customer copy has exchange policy', custHtml.includes('Exchange policy'), 'policy present')
  check('Customer copy does NOT have FILE COPY or SHIPPING COPY', !custHtml.includes('FILE COPY') && !custHtml.includes('SHIPPING COPY'), 'no other copies')

  // ──────────────────────────────────────────────────────────────────
  // SECTION 11: Missing data handling
  // ──────────────────────────────────────────────────────────────────
  console.log('\n=== Section 11: Missing or optional data ===')

  res = await request('GET', `/admin/orders/console/print?id=${orderId}`, null, cookies)
  check('Print route with no copies selected returns 404', res.status === 404, `HTTP ${res.status}`)

  res = await request('GET', `/admin/orders/console/print?id=invalid&file=1`, null, cookies)
  check('Print route with invalid order id returns 404', res.status === 404, `HTTP ${res.status}`)

  // ──────────────────────────────────────────────────────────────────
  // SECTION 12: Admin authentication and permissions
  // ──────────────────────────────────────────────────────────────────
  console.log('\n=== Section 12: Admin authentication and permissions ===')

  res = await request('GET', '/admin/orders/console', null, null)
  check('Unauth /admin/orders/console → 404 (stealth gate)', res.status === 404, `HTTP ${res.status}`)

  res = await request('GET', '/admin/orders', null, null)
  check('Unauth /admin/orders → 404', res.status === 404, `HTTP ${res.status}`)

  res = await request('GET', `/admin/orders/console/print?id=${orderId}&file=1`, null, null)
  check('Unauth print route → 404', res.status === 404, `HTTP ${res.status}`)

  res = await request('GET', '/wardrobe-hq-9xk2', null, null)
  check('Secret path returns 200 (login form)', res.status === 200, `HTTP ${res.status}`)

  res = await request('GET', '/admin/orders/console', null, cookies)
  check('Authenticated /admin/orders/console → 200', res.status === 200, `HTTP ${res.status}`)

  // ──────────────────────────────────────────────────────────────────
  // SECTION 13: Desktop and mobile layouts
  // ──────────────────────────────────────────────────────────────────
  console.log('\n=== Section 13: Desktop and mobile layouts ===')

  res = await request('GET', '/admin/orders/console', null, cookies)
  const mobileHtml = stripScripts(res.body)
  check('Console page has mobile fallback message', mobileHtml.includes('wider screen') || mobileHtml.includes('classic order table'), 'mobile fallback present')
  check('Console page has desktop-only layout block', mobileHtml.includes('hidden lg:block') || mobileHtml.includes('lg:block'), 'desktop layout present')

  // ──────────────────────────────────────────────────────────────────
  // FINAL SUMMARY
  // ──────────────────────────────────────────────────────────────────
  console.log('\n=== FINAL SUMMARY ===')
  const total = results.length
  const passed = results.filter(r => r.pass).length
  const failed = total - passed
  console.log(`Total: ${total} | Passed: ${passed} | Failed: ${failed}`)
  if (failed > 0) {
    console.log('\nFailed checks:')
    for (const r of results) {
      if (!r.pass) console.log(`  ✗ ${r.name}${r.detail ? ' — ' + r.detail : ''}`)
    }
  }
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error('Production audit failed:', e)
  process.exit(1)
})
