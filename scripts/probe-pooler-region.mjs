/** Probe Supabase transaction pooler IPs to find the region hosting our tenant. */
import { Pool } from 'pg'

const REF = 'uvnuhhazklixymhtcshq'
const PW = 'mm4you,,A..'
const CANDIDATES = [
  ['aws-0-us-east-1', '44.216.29.125'], ['aws-0-us-east-2', '3.13.175.194'],
  ['aws-0-us-west-1', '54.177.55.191'], ['aws-0-us-west-2', '54.70.143.232'],
  ['aws-0-ca-central-1', '15.156.188.226'], ['aws-0-sa-east-1', '52.67.1.88'],
  ['aws-0-eu-central-1', '18.198.145.223'], ['aws-0-eu-central-2', '51.96.34.188'],
  ['aws-0-eu-west-1', '108.128.216.176'], ['aws-0-eu-west-2', '18.135.253.94'],
  ['aws-0-eu-west-3', '13.39.246.141'], ['aws-0-eu-north-1', '16.16.102.12'],
  ['aws-0-ap-south-1', '3.111.105.85'], ['aws-0-ap-southeast-1', '54.255.219.82'],
  ['aws-0-ap-southeast-2', '13.237.241.81'], ['aws-0-ap-northeast-1', '52.68.3.1'],
  ['aws-0-ap-northeast-2', '13.124.111.232'], ['aws-0-ap-east-1', '18.163.249.119'],
  ['aws-1-us-east-1', '3.227.209.82'], ['aws-1-us-east-2', '3.148.140.216'],
]

for (const [region, ip] of CANDIDATES) {
  const pool = new Pool({
    connectionString: `postgres://postgres.${REF}:${encodeURIComponent(PW)}@${ip}:6543/postgres`,
    max: 1, connectionTimeoutMillis: 6000, ssl: { rejectUnauthorized: false },
  })
  try {
    const r = await pool.query('SELECT count(*)::int AS n FROM "Product"')
    console.log(`OK  ${region} (${ip}) — products: ${r.rows[0].n}`)
    await pool.end()
    process.exit(0)
  } catch (e) {
    const msg = (e.message || '').slice(0, 60)
    console.log(`--  ${region} (${ip}): ${msg}`)
    await pool.end().catch(() => {})
  }
}
console.log('NO REGION MATCHED')
