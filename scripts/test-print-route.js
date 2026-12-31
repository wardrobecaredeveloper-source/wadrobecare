/**
 * Test the authenticated print route — fetch the first order's print page
 * with all three copies and check it renders with the print-specific CSS.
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

async function main() {
  const cookies = fs.readFileSync(COOKIE_JAR, 'utf8').trim()
  if (!cookies) {
    console.error('No cookies. Run test-authed-console.js first.')
    process.exit(1)
  }

  // Step 1: Find a real order id by hitting the console page and parsing it
  console.log('=== Step 1: Get a real order id from the console ===')
  let res = await request('GET', '/wardrobe-hq-9xk2/orders/console', null, cookies)
  console.log('Console status:', res.status)
  // Look for an order id (cuid format) in the HTML — they appear in links/buttons
  const idMatch = res.body.match(/\/admin\/orders\/([a-z0-9]{20,})/)
  if (!idMatch) {
    console.log('No order id found. Body size:', res.body.length)
    // Try to find any cuid-style id
    const anyId = res.body.match(/"id":"([a-z0-9]{20,})"/)
    console.log('Found id pattern:', anyId ? anyId[1] : 'none')
    process.exit(1)
  }
  const orderId = idMatch[1]
  console.log('Order id:', orderId)

  // Step 2: Hit the print route with all 3 copies and images on
  console.log('\n=== Step 2: GET /admin/orders/console/print?id=<orderId>&file=1&ship=1&cust=1&imgs=1 ===')
  const url = `/admin/orders/console/print?id=${orderId}&file=1&ship=1&cust=1&imgs=1`
  res = await request('GET', url, null, cookies)
  console.log('Print route status:', res.status)
  console.log('Body size:', res.body.length, 'bytes')
  fs.writeFileSync('/home/z/my-project/print-preview.html', res.body)

  // Check for the print-specific content
  const hasPrintToolbar = res.body.includes('Print preview')
  const hasFileCopy = res.body.includes('FILE COPY')
  const hasShippingCopy = res.body.includes('SHIPPING COPY')
  const hasCustomerCopy = res.body.includes('RECEIPT')
  const hasPrintCSS = res.body.includes('@media print')
  const hasA4PageSize = res.body.includes('size: A4')
  const hasOrderNumber = res.body.match(/WC-[A-Z0-9]{6,}/g)
  const hasExchangePolicy = res.body.includes('Exchange policy')
  const hasCodBox = res.body.includes('COLLECT ON DELIVERY')
  const hasPrintSheet = res.body.includes('print-root')
  console.log('Has "Print preview" toolbar:', hasPrintToolbar)
  console.log('Has "FILE COPY" header:', hasFileCopy)
  console.log('Has "SHIPPING COPY" header:', hasShippingCopy)
  console.log('Has "RECEIPT" header:', hasCustomerCopy)
  console.log('Has @media print CSS:', hasPrintCSS)
  console.log('Has A4 page size:', hasA4PageSize)
  console.log('Has real order number:', hasOrderNumber ? hasOrderNumber.slice(0, 3) : 'NO')
  console.log('Has exchange policy footer:', hasExchangePolicy)
  console.log('Has COD collect box (only for COD orders):', hasCodBox)
  console.log('Has .print-root class:', hasPrintSheet)

  // Test 3: Hit print route with only file copy
  console.log('\n=== Step 3: GET print route with only file=1 (single copy) ===')
  const url2 = `/admin/orders/console/print?id=${orderId}&file=1`
  res = await request('GET', url2, null, cookies)
  console.log('Status:', res.status)
  console.log('Body size:', res.body.length, 'bytes')
  console.log('Has FILE COPY:', res.body.includes('FILE COPY'))
  console.log('Has SHIPPING COPY (should be false):', res.body.includes('SHIPPING COPY'))
  console.log('Has RECEIPT (should be false):', res.body.includes('RECEIPT'))

  console.log('\nDone.')
}

main().catch((e) => {
  console.error('Test failed:', e)
  process.exit(1)
})
