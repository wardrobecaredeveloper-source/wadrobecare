// Audit all ProductImage URLs in production DB: group by pattern, find suspicious ones
import { Pool } from 'pg'

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
})

async function main() {
  // Group URLs by type
  const rows = await pool.query(`
    SELECT pi."url", COUNT(*) as cnt
    FROM "ProductImage" pi
    GROUP BY pi."url"
    ORDER BY pi."url"
  `)
  const urls = rows.rows.map((r) => r.url as string)
  console.log(`Total distinct ProductImage URLs: ${urls.length}`)

  const buckets = {
    supabase: [],
    dataUri: [],
    productsLocal: [],
    imagesLocal: [],
    productImagesLegacy: [],
    other: [],
    empty: [],
  }
  for (const u of urls) {
    if (!u || !u.trim()) { buckets.empty.push(u); continue }
    if (u.startsWith('data:')) buckets.dataUri.push(u.slice(0, 60) + '...')
    else if (/^https?:\/\//i.test(u)) buckets.supabase.push(u)
    else if (u.startsWith('/products/') || /^products\//.test(u)) buckets.productsLocal.push(u)
    else if (u.startsWith('/images/') || /^images\//.test(u)) buckets.imagesLocal.push(u)
    else if (u.includes('/product-images/')) buckets.productImagesLegacy.push(u)
    else buckets.other.push(u)
  }
  console.log('\n=== URL type counts ===')
  for (const [k, v] of Object.entries(buckets)) console.log(`${k}: ${v.length}`)

  console.log('\n=== Supabase URLs (first 30) ===')
  console.log(buckets.supabase.slice(0, 30).join('\n'))

  console.log('\n=== data: URIs (first 10, truncated) ===')
  console.log(buckets.dataUri.slice(0, 10).join('\n'))

  console.log('\n=== Other (suspicious, first 40) ===')
  console.log(buckets.other.slice(0, 40).join('\n') || '(none)')

  console.log('\n=== Empty ===')
  console.log(buckets.empty.length)

  // Check products with zero images
  const noImg = await pool.query(`
    SELECT p.id, p.name, p.slug FROM "Product" p
    WHERE NOT EXISTS (SELECT 1 FROM "ProductImage" pi WHERE pi."productId" = p.id)
    AND p.status = 'ACTIVE'
    LIMIT 30
  `)
  console.log(`\n=== ACTIVE products with NO images: ${noImg.rows.length} ===`)
  for (const r of noImg.rows) console.log(`${r.name} (slug=${r.slug})`)

  // Products whose images are all data URIs
  const dataOnly = await pool.query(`
    SELECT p.id, p.name, COUNT(pi.id) as imgs
    FROM "Product" p
    JOIN "ProductImage" pi ON pi."productId" = p.id
    WHERE pi.url LIKE 'data:%'
    GROUP BY p.id, p.name
    LIMIT 20
  `)
  console.log(`\n=== Products with data: URI images: ${dataOnly.rows.length} ===`)
  for (const r of dataOnly.rows) console.log(`${r.name}: ${r.imgs} image(s)`)

  // Banner / category images
  const banners = await pool.query(`SELECT id, title, image FROM "Banner" LIMIT 20`).catch(() => null)
  if (banners) {
    console.log('\n=== Banner images ===')
    for (const r of banners.rows) console.log(`${r.title}: ${r.image}`)
  }
  const cats = await pool.query(`SELECT id, name, image FROM "Category" LIMIT 30`).catch(() => null)
  if (cats) {
    console.log('\n=== Category images ===')
    for (const r of cats.rows) console.log(`${r.name}: ${r.image}`)
  }
  await pool.end()
}

main().catch((e) => { console.error(e); process.exit(1) })
