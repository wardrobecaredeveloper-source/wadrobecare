import { NextResponse } from "next/server";
import { query } from "@/lib/db-pg";
import { getSession } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function GET() {
  const session = await getSession();
  if (!session?.user || (session.user as any).role !== 'ADMIN') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const result: Record<string, any> = {};

  // 1. Total product count
  const totalRow = await query<any>(`SELECT COUNT(*)::int as c FROM "Product" WHERE status <> 'ARCHIVED'`);
  result.totalProducts = totalRow[0]?.c ?? 0;

  // 2. Products with NO variants
  const noVariants = await query<any>(`
    SELECT p.id, p.name, p.sku, p.slug, c.name as "categoryName"
    FROM "Product" p
    LEFT JOIN "Category" c ON c.id = p."categoryId"
    WHERE p.status <> 'ARCHIVED' AND p.published = true
    AND NOT EXISTS (SELECT 1 FROM "ProductVariant" pv WHERE pv."productId" = p.id)
    ORDER BY p.name
  `);
  result.productsWithNoVariants = noVariants.length;
  result.noVariantsSample = noVariants.slice(0, 20);

  // 3. Products with only "One Size" variants
  const oneSizeOnly = await query<any>(`
    SELECT p.id, p.name, p.sku, p.slug, c.name as "categoryName",
      (SELECT COUNT(*) FROM "ProductVariant" pv WHERE pv."productId" = p.id) as "variantCount",
      (SELECT COUNT(DISTINCT pv.size) FROM "ProductVariant" pv WHERE pv."productId" = p.id AND pv.size <> 'One Size') as "realSizeCount"
    FROM "Product" p
    LEFT JOIN "Category" c ON c.id = p."categoryId"
    WHERE p.status <> 'ARCHIVED' AND p.published = true
    AND EXISTS (SELECT 1 FROM "ProductVariant" pv WHERE pv."productId" = p.id)
    AND NOT EXISTS (SELECT 1 FROM "ProductVariant" pv WHERE pv."productId" = p.id AND pv.size <> 'One Size')
    ORDER BY p.name
  `);
  result.productsWithOnlyOneSize = oneSizeOnly.length;
  result.oneSizeSample = oneSizeOnly.slice(0, 30);

  // 4. Products with actual sizes (S, M, L, etc.)
  const realSizes = await query<any>(`
    SELECT COUNT(DISTINCT p.id) as c
    FROM "Product" p
    JOIN "ProductVariant" pv ON pv."productId" = p.id
    WHERE p.status <> 'ARCHIVED' AND p.published = true
    AND pv.size <> 'One Size' AND pv.size IS NOT NULL
  `);
  result.productsWithRealSizes = realSizes[0]?.c ?? 0;

  // 5. Size distribution across all variants
  const sizeDist = await query<any>(`
    SELECT pv.size, COUNT(*) as count
    FROM "ProductVariant" pv
    JOIN "Product" p ON p.id = pv."productId"
    WHERE p.status <> 'ARCHIVED' AND p.published = true
    GROUP BY pv.size
    ORDER BY count DESC
    LIMIT 30
  `);
  result.sizeDistribution = sizeDist;

  // 6. Products with no images
  const noImages = await query<any>(`
    SELECT p.id, p.name, p.sku
    FROM "Product" p
    WHERE p.status <> 'ARCHIVED' AND p.published = true
    AND NOT EXISTS (SELECT 1 FROM "ProductImage" pi WHERE pi."productId" = p.id)
    ORDER BY p.name
    LIMIT 20
  `);
  result.productsWithNoImages = noImages.length;
  result.noImagesSample = noImages.slice(0, 10);

  // 7. Duplicate SKUs
  const dupSkus = await query<any>(`
    SELECT sku, COUNT(*) as c FROM "Product" WHERE status <> 'ARCHIVED' GROUP BY sku HAVING COUNT(*) > 1
  `);
  result.duplicateSkus = dupSkus;

  // 8. Duplicate slugs
  const dupSlugs = await query<any>(`
    SELECT slug, COUNT(*) as c FROM "Product" WHERE status <> 'ARCHIVED' GROUP BY slug HAVING COUNT(*) > 1
  `);
  result.duplicateSlugs = dupSlugs;

  // 9. Products with broken image URLs (data: URLs that are very long — from our base64 upload)
  const dataUrlImages = await query<any>(`
    SELECT COUNT(*) as c FROM "ProductImage" WHERE url LIKE 'data:%'
  `);
  result.dataUrlImageCount = dataUrlImages[0]?.c ?? 0;

  // 10. Category distribution
  const catDist = await query<any>(`
    SELECT c.name, c.slug, COUNT(p.id) as "productCount"
    FROM "Category" c
    LEFT JOIN "Product" p ON p."categoryId" = c.id AND p.status <> 'ARCHIVED' AND p.published = true
    WHERE c."parentId" IS NULL
    GROUP BY c.id, c.name, c.slug
    ORDER BY "productCount" DESC
  `);
  result.categoryDistribution = catDist;

  return NextResponse.json(result, { status: 200 });
}
