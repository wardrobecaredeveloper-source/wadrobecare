/**
 * Test the authenticated admin console flow:
 * 1. GET /wardrobe-hq-9xk2 (admin login page) — capture CSRF token
 * 2. POST /api/auth/callback/credentials with admin creds
 * 3. GET /wardrobe-hq-9xk2/orders/console with the session cookie
 * 4. Verify the response contains the new console UI
 *
 * Saves cookies to ./auth-cookies.txt for reuse.
 */
const http = require('http')
const fs = require('fs')

const HOST = '127.0.0.1'
const PORT = 3000
const COOKIE_JAR = '/home/z/my-project/auth-cookies.txt'

function request(method, path, body, cookies) {
  return new Promise((resolve, reject) => {
    const headers = { 'Host': `${HOST}:${PORT}` }
    if (cookies) headers['Cookie'] = cookies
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

function getCsrfToken(html) {
  // NextAuth CSRF input
  const m = html.match(/name="csrfToken" value="([^"]+)"/)
  return m ? m[1] : null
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

async function main() {
  console.log('=== Step 1: GET /api/auth/csrf (NextAuth CSRF endpoint) ===')
  let res = await request('GET', '/api/auth/csrf', null, null)
  console.log('Status:', res.status)
  let cookies = getCookiesFromResponse(res, '')
  fs.writeFileSync(COOKIE_JAR, cookies)
  console.log('CSRF response body:', res.body.slice(0, 200))
  // Body is JSON: {"csrfToken":"..."}
  let csrf
  try {
    csrf = JSON.parse(res.body).csrfToken
  } catch (e) {
    console.log('CSRF JSON parse failed:', e.message)
    return
  }
  console.log('CSRF token:', csrf ? csrf.slice(0, 20) + '...' : 'MISSING')

  console.log('\n=== Step 2: POST /api/auth/callback/credentials ===')
  const body = `csrfToken=${encodeURIComponent(csrf)}&email=admin%40wardrobecare.com&password=wardrobecare2026&callbackUrl=${encodeURIComponent('/wardrobe-hq-9xk2/orders/console')}&json=true`
  res = await request('POST', '/api/auth/callback/credentials', body, cookies)
  console.log('Status:', res.status)
  cookies = getCookiesFromResponse(res, cookies)
  fs.writeFileSync(COOKIE_JAR, cookies)
  console.log('Cookies after login:', cookies.slice(0, 150) + '...')
  console.log('Response body (first 200 chars):', res.body.slice(0, 200))
  // Successful login redirects via 307 to callbackUrl with the session cookie set
  // The response body when json=true is: {"url":"<callbackUrl>"}
  if (res.status !== 200 && res.status !== 307) {
    console.log('Login failed. Stopping.')
    return
  }

  console.log('\n=== Step 3: GET /wardrobe-hq-9xk2/orders/console (authenticated) ===')
  res = await request('GET', '/wardrobe-hq-9xk2/orders/console', null, cookies)
  console.log('Status:', res.status)
  console.log('Body size:', res.body.length, 'bytes')
  fs.writeFileSync('/home/z/my-project/console-authed.html', res.body)

  // Check for tell-tale signs that the new console rendered
  const hasConsoleUI = res.body.includes('Order Console')
  const hasFilterChip = res.body.includes('Pending payment')
  const hasPrintPanel = res.body.includes('Print order')
  const hasStaffNotes = res.body.includes('Staff notes')
  const hasStepper = res.body.includes('Out for delivery')
  const hasItemsTable = res.body.includes('Items')
  const hasOrderData = res.body.match(/WC-[A-Z0-9]{6,}/g) // Real order numbers
  console.log('Has "Order Console" title:', hasConsoleUI)
  console.log('Has filter chip "Pending payment":', hasFilterChip)
  console.log('Has "Print order" panel:', hasPrintPanel)
  console.log('Has "Staff notes" section:', hasStaffNotes)
  console.log('Has "Out for delivery" stepper step:', hasStepper)
  console.log('Has items table:', hasItemsTable)
  console.log('Has real order numbers (WC-XXXX):', hasOrderData ? hasOrderData.slice(0, 5) : 'NO')
  console.log('All checks pass:', hasConsoleUI && hasFilterChip && hasPrintPanel && hasStaffNotes && hasStepper && hasOrderData)

  console.log('\n=== Step 4: GET /wardrobe-hq-9xk2/orders (existing page, sanity check) ===')
  res = await request('GET', '/wardrobe-hq-9xk2/orders', null, cookies)
  console.log('Status:', res.status)
  console.log('Has Console view button:', res.body.includes('Console view'))

  console.log('\nDone.')
}

main().catch((e) => {
  console.error('Test failed:', e)
  process.exit(1)
})
