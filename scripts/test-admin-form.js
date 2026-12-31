const https = require('https')
const fs = require('fs')

const HOST = 'www.wardrobecare.com.ng'
let cookies = ''

function request(method, path, body) {
  return new Promise((resolve, reject) => {
    const headers = { Host: HOST }
    if (cookies) headers.Cookie = cookies
    if (body) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded'
      headers['Content-Length'] = Buffer.byteLength(body)
    }
    const req = https.request({ host: HOST, port: 443, path, method, headers }, (res) => {
      let data = ''
      res.on('data', c => data += c)
      res.on('end', () => {
        const setCookies = res.headers['set-cookie'] || []
        for (const c of setCookies) {
          const [pair] = c.split(';')
          const [k, v] = pair.split('=')
          if (k) cookies = cookies.replace(new RegExp(k + '=[^;]*;?\\s*'), '')
          cookies += (cookies ? '; ' : '') + pair
        }
        resolve({ status: res.statusCode, body: data })
      })
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

async function main() {
  // Step 1: CSRF
  let res = await request('GET', '/api/auth/csrf')
  const csrf = JSON.parse(res.body).csrfToken
  
  // Step 2: Login
  const body = `csrfToken=${encodeURIComponent(csrf)}&email=admin%40wardrobecare.com&password=wardrobecare2026&callbackUrl=%2Fwardrobe-hq-9xk2&json=true`
  res = await request('POST', '/api/auth/callback/credentials', body)
  console.log('Login:', res.status, res.body.slice(0, 100))
  
  // Step 3: Fetch admin new product page
  res = await request('GET', '/admin/products/new')
  console.log('Admin page:', res.status, 'size:', res.body.length)
  
  if (res.status === 200 && res.body.length > 1000) {
    const html = res.body.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    console.log('Has "Select main category":', html.includes('Select main category'))
    console.log('Has "Select subcategory":', html.includes('Select subcategory'))
    console.log('Has "Select the main category first":', html.includes('Select the main category first'))
    console.log('Has old "Select category":', html.includes('Select category'))
    console.log('Has "parentCategory":', html.includes('parentCategory'))
  } else {
    console.log('Page did not load properly')
    console.log('First 200 chars:', res.body.slice(0, 200))
  }
}

main().catch(e => console.error(e))
