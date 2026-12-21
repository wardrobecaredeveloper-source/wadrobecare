// Egress audit: find remaining base64 data: URIs and measure heavy tables.
// Credentials are read from .env — never printed.
import { readFileSync } from 'fs'
import pg from 'pg'

const env = readFileSync('/home/z/my-project/.env', 'utf8')
const url = env.match(/DATABASE_URL=(.+)/)?.[1]?.trim()
if (!url) { console.error('no DATABASE_URL'); process.exit(1) }

const client = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } })
await client.connect()

const q = async (sql) => (await client.query(sql)).rows

// 1. Table sizes (top 15)
const sizes = await q(`
  SELECT c.relname,
         pg_size_pretty(pg_total_relation_size(c.oid)) AS total,
         pg_total_relation_size(c.oid) AS total_bytes
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind = 'r'
  ORDER BY pg_total_relation_size(c.oid) DESC LIMIT 15`)
console.log('== TABLE SIZES ==')
for (const s of sizes) console.log(`${s.relname.padEnd(28)} ${String(s.total).padStart(10)}`)

// 2. Base64 data: URIs still stored in ProductImage
const imgBase64 = await q(`
  SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(url)),0) AS bytes
  FROM "ProductImage" WHERE url LIKE 'data:%'`)
console.log('\n== ProductImage data: URIs ==')
console.log(`rows: ${imgBase64[0].n}, total bytes: ${imgBase64[0].bytes}`)

// 3. Any other table with text columns holding base64 (sample the likely ones)
const cols = await q(`
  SELECT table_name, column_name FROM information_schema.columns
  WHERE table_schema='public' AND data_type IN ('text','character varying') AND length(character_maximum_length::text) IS NULL OR (table_schema='public' AND data_type='text')`)
const textCols = await q(`
  SELECT c.table_name, c.column_name
  FROM information_schema.columns c
  JOIN pg_class p ON p.relname = c.table_name
  JOIN pg_namespace n ON n.oid = p.relnamespace AND n.nspname='public'
  WHERE c.table_schema='public' AND c.data_type='text' AND p.relkind='r'`)
console.log('\n== Scanning text columns for base64 blobs ==')
for (const { table_name, column_name } of textCols) {
  try {
    const r = await q(`SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH("${column_name}")),0) AS bytes
                       FROM "${table_name}" WHERE "${column_name}" LIKE 'data:%' LIMIT 1`)
    if (Number(r[0].n) > 0) {
      console.log(`${table_name}.${column_name}: ${r[0].n} rows, ${r[0].bytes} bytes`)
    }
  } catch (e) { /* column error — skip */ }
}
console.log('(scan done)')

// 4. Row counts + total text payload of the biggest text tables
for (const t of ['Product', 'ProductImage', 'ProductVariant', 'Category', 'Sale', 'SaleItem', 'SeoOverride', 'HomepageContent']) {
  try {
    const r = await q(`SELECT COUNT(*) AS n FROM "${t}"`)
    console.log(`${t.padEnd(20)} rows: ${r[0].n}`)
  } catch { console.log(`${t.padEnd(20)} (missing)`) }
}

// 5. Description/SEO text totals on Product
const prodText = await q(`
  SELECT COUNT(*) AS n,
         COALESCE(SUM(LENGTH(description)),0) AS desc_bytes,
         COALESCE(SUM(LENGTH("seoDescription")),0) AS seo_desc,
         COALESCE(SUM(LENGTH("seoTitle")),0) AS seo_title
  FROM "Product"`)
console.log('\n== Product text totals ==')
console.log(JSON.stringify(prodText[0]))

await client.end()
