const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const q = (sql, p = []) => pool.query(sql, p).then(r => r.rows).catch(e => { console.error('SQL ERR:', e.message); return []; });
async function main() {
  const belts = await q(`SELECT id, name, slug, price, "salePrice" FROM "Product" WHERE name ILIKE '%Matte Finish Leather%'`);
  console.log('BELTS:', JSON.stringify(belts, null, 1));
  const sales = await q(`SELECT id, name, kind, status, "startsAt", "endsAt", "endedAt", "defaultPct" FROM "Sale" WHERE status IN ('LIVE','SCHEDULED')`);
  console.log('ACTIVE SALES:', JSON.stringify(sales, null, 1));
  for (const b of belts) {
    const items = await q(`SELECT si."saleId", si.pct, s.name AS "saleName", s.status, s.kind FROM "SaleItem" si JOIN "Sale" s ON s.id = si."saleId" WHERE si."productId" = $1`, [b.id]);
    console.log('BELT SALE ITEMS:', JSON.stringify(items));
    const variants = await q(`SELECT id, size, price, stock FROM "ProductVariant" WHERE "productId" = $1`, [b.id]);
    console.log('BELT VARIANTS:', JSON.stringify(variants));
  }
  const reasons = await q(`SELECT id, label, type, active FROM "DealReason"`);
  console.log('DEAL REASONS:', JSON.stringify(reasons));
  await pool.end();
}
main();
