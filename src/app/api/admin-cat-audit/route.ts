import { NextResponse } from "next/server";
import { query, queryOne } from "@/lib/db-pg";
import { getSession } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const session = await getSession();
  if (!session?.user || (session.user as any).role !== 'ADMIN') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await req.json();
  if (body.action !== 'reorganize') {
    return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
  }

  const results: any[] = [];

  // Helper: get a category by slug, or create it
  async function getOrCreateCategory(name: string, slug: string, parentId?: string) {
    let cat = await queryOne<any>(`SELECT id FROM "Category" WHERE slug = $1`, [slug]);
    if (cat) return cat;
    const id = crypto.randomUUID();
    await query(
      `INSERT INTO "Category" (id, name, slug, "parentId", "order", featured, active, "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, 0, false, true, NOW(), NOW())`,
      [id, name, slug, parentId ?? null],
    );
    return { id };
  }

  // STEP 1: Create/clean parent categories
  // Keep existing parents, just make sure they're active

  // Clothing — already exists as slug=mens-clothing-surulere-lagos, 283 products
  const clothing = await queryOne<any>(`SELECT id FROM "Category" WHERE slug = $1`, ['mens-clothing-surulere-lagos']);
  results.push(`Clothing parent: ${clothing?.id} (${clothing ? 'exists' : 'MISSING'})`);

  // Accessories — already exists as slug=mens-fashion-accessories-in-nigeria, 119 products
  const accessories = await queryOne<any>(`SELECT id FROM "Category" WHERE slug = $1`, ['mens-fashion-accessories-in-nigeria']);
  results.push(`Accessories parent: ${accessories?.id} (${accessories ? 'exists' : 'MISSING'})`);

  // Footwear — already exists as slug=footwear, 8 products
  const footwear = await queryOne<any>(`SELECT id FROM "Category" WHERE slug = $1`, ['footwear']);
  results.push(`Footwear parent: ${footwear?.id} (${footwear ? 'exists' : 'MISSING'})`);

  // Fragrance & Grooming — exists as slug=fragrance-grooming, 0 products
  const fragranceGrooming = await queryOne<any>(`SELECT id FROM "Category" WHERE slug = $1`, ['fragrance-grooming']);
  results.push(`Fragrance & Grooming parent: ${fragranceGrooming?.id} (${fragranceGrooming ? 'exists' : 'MISSING'})`);

  if (!clothing || !accessories || !footwear) {
    return NextResponse.json({ error: 'Missing parent categories', results });
  }

  // STEP 2: Merge duplicate sub-categories and set parent relationships
  // For each group of duplicates, pick the one WITH products (or the first one),
  // reassign products from the duplicates to the winner, then delete the duplicates.

  async function mergeAndSetParent(keepSlug: string, dropSlugs: string[], parentId: string) {
    const keepCat = await queryOne<any>(`SELECT id, name FROM "Category" WHERE slug = $1`, [keepSlug]);
    if (!keepCat) {
      results.push(`SKIP: keep category slug=${keepSlug} not found`);
      return;
    }

    // Set the parent on the kept category
    await query(`UPDATE "Category" SET "parentId" = $1, "updatedAt" = NOW() WHERE id = $2`, [parentId, keepCat.id]);
    results.push(`SET PARENT: "${keepCat.name}" (slug=${keepSlug}) → parent=${parentId}`);

    // Reassign products from duplicate categories to the kept one
    for (const dropSlug of dropSlugs) {
      const dropCat = await queryOne<any>(`SELECT id, name FROM "Category" WHERE slug = $1`, [dropSlug]);
      if (!dropCat) {
        results.push(`  DROP: slug=${dropSlug} not found (already gone)`);
        continue;
      }
      // Move products
      const moved = await query<any>(`UPDATE "Product" SET "categoryId" = $1 WHERE "categoryId" = $2 RETURNING id`, [keepCat.id, dropCat.id]);
      if (moved.length > 0) {
        results.push(`  MOVED ${moved.length} products from "${dropCat.name}" (slug=${dropSlug}) → "${keepCat.name}"`);
      }
      // Delete the duplicate category (ON DELETE SET NULL won't fire since we moved products)
      await query(`DELETE FROM "Category" WHERE id = $1`, [dropCat.id]);
      results.push(`  DELETED duplicate: "${dropCat.name}" (slug=${dropSlug})`);
    }
  }

  // === CLOTHING sub-categories ===
  // Casual Shirts → under Clothing (keep mens-casual-shirts-in-lagos, has 53 products)
  await mergeAndSetParent('mens-casual-shirts-in-lagos', [], clothing.id);

  // Formal Shirts → merge duplicates under Clothing
  // Two entries: formal-office-shirts-shirts-clothing (0 products), formal-office-shirts (0 products)
  // Pick formal-office-shirts as the canonical, delete the other
  await mergeAndSetParent('formal-office-shirts', ['formal-office-shirts-shirts-clothing'], clothing.id);

  // T-Shirts → merge duplicates under Clothing
  // t-shirt (1 product), t-shirts (0 products) — keep t-shirt
  await mergeAndSetParent('t-shirt', ['t-shirts'], clothing.id);

  // Shirts → merge duplicates under Clothing
  // mens-shirts-surulere-lagos (0), shirts-clothing (0) — keep mens-shirts-surulere-lagos
  await mergeAndSetParent('mens-shirts-surulere-lagos', ['shirts-clothing'], clothing.id);

  // Polo Shirts → under Clothing (polo, 1 product)
  await mergeAndSetParent('polo', [], clothing.id);

  // Chinos → under Clothing (mens-chinos-nigeria, 30 products)
  await mergeAndSetParent('mens-chinos-nigeria', [], clothing.id);

  // Jeans → merge duplicates under Clothing
  // jeans (0), jeans-clothing (0) — keep jeans-clothing
  await mergeAndSetParent('jeans-clothing', ['jeans'], clothing.id);

  // Shorts → merge duplicates under Clothing
  // shorts (2 products), shorts-clothing (0) — keep shorts
  await mergeAndSetParent('shorts', ['shorts-clothing'], clothing.id);

  // Trousers/Pants → merge duplicates under Clothing
  // pants (0), pants-clothing (0) — keep pants-clothing as "Trousers"
  await mergeAndSetParent('pants-clothing', ['pants'], clothing.id);

  // Joggers → merge duplicates under Clothing
  // joggers (0), joggers-clothing (0) — keep joggers-clothing
  await mergeAndSetParent('joggers-clothing', ['joggers'], clothing.id);

  // Blazers → merge duplicates under Clothing
  // mens-blazers-in-nigeria (1 product), blazers-jackets (1 product) — keep mens-blazers-in-nigeria
  await mergeAndSetParent('mens-blazers-in-nigeria', ['blazers-jackets'], clothing.id);

  // Classic → under Clothing (1 product)
  await mergeAndSetParent('classic', [], clothing.id);

  // Tops → under Clothing (0 products)
  await mergeAndSetParent('tops', [], clothing.id);

  // Undershirts → under Clothing (0 products)
  await mergeAndSetParent('undershirts', [], clothing.id);

  // === ACCESSORIES sub-categories ===
  // Belts → merge duplicates under Accessories
  // belts-accessories (2 products), mens-leather-belts-in-nigeria (0) — keep belts-accessories
  await mergeAndSetParent('belts-accessories', ['mens-leather-belts-in-nigeria'], accessories.id);

  // Wallets → under Accessories (wallets-purse, 0 products)
  await mergeAndSetParent('wallets-purse', [], accessories.id);

  // Pocket Squares → merge duplicates under Accessories
  // pocket-square (0), pocket-squares (0) — keep pocket-squares
  await mergeAndSetParent('pocket-squares', ['pocket-square'], accessories.id);

  // Cufflinks → under Accessories (0 products)
  await mergeAndSetParent('mens-cufflinks-lagos', [], accessories.id);

  // Ties → under Accessories (0 products)
  await mergeAndSetParent('mens-necktie-in-lagos-nigeria', [], accessories.id);

  // Bracelets → under Accessories (0 products)
  await mergeAndSetParent('mens-bracelets-in-lagos-nigeria', [], accessories.id);

  // Tag Clips → under Accessories (0 products)
  await mergeAndSetParent('tag-clips', [], accessories.id);

  // Suspenders → under Accessories (0 products)
  await mergeAndSetParent('suspenders', [], accessories.id);

  // Caps & Hats → under Accessories (0 products)
  await mergeAndSetParent('mens-caps-and-hats-online', [], accessories.id);

  // Socks → under Accessories (0 products)
  await mergeAndSetParent('socks', [], accessories.id);

  // === FOOTWEAR sub-categories ===
  // Sneakers → merge duplicates under Footwear
  // sneakers (0), sneakers-footwear (0) — keep sneakers
  await mergeAndSetParent('sneakers', ['sneakers-footwear'], footwear.id);

  // Shoes → under Footwear (0 products)
  await mergeAndSetParent('shoes', [], footwear.id);

  // Loafers → under Footwear (1 product)
  await mergeAndSetParent('loafers', [], footwear.id);

  // Casual Shoes → under Footwear (1 product)
  await mergeAndSetParent('mens-casual-shoes-nigeria', [], footwear.id);

  // === FRAGRANCE & GROOMING sub-categories ===
  // Fragrance → merge into Fragrance & Grooming
  // male-fragrance (0 products) → under fragrance-grooming parent
  await mergeAndSetParent('male-fragrance', [], fragranceGrooming.id);

  // === UNDERWEAR sub-category ===
  // Underwear → merge duplicates under Clothing
  // boxers-underwear (4 products), underwear (0) — keep boxers-underwear
  await mergeAndSetParent('boxers-underwear', ['underwear'], clothing.id);

  // Boxers → under Clothing (3 products) — but boxers is separate from underwear
  await mergeAndSetParent('mens-boxers-in-surulere-lagos-nigeria', [], clothing.id);

  // === FINAL: Delete any remaining empty categories that are still top-level
  // and have no products and no children
  const orphans = await query<any>(`
    SELECT c.id, c.name, c.slug
    FROM "Category" c
    WHERE c."parentId" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "Product" p WHERE p."categoryId" = c.id AND p.status <> 'ARCHIVED')
      AND NOT EXISTS (SELECT 1 FROM "Category" ch WHERE ch."parentId" = c.id)
  `);
  for (const o of orphans) {
    // Don't delete if it's one of our main parent categories (even if 0 products)
    if (['fragrance-grooming'].includes(o.slug)) continue;
    await query(`DELETE FROM "Category" WHERE id = $1`, [o.id]);
    results.push(`DELETED orphan top-level: "${o.name}" (slug=${o.slug})`);
  }

  // Get final state
  const finalCats = await query<any>(`
    SELECT 
      c.id, c.name, c.slug, c."parentId",
      p.name AS "parentName",
      (SELECT COUNT(*)::int FROM "Product" pr WHERE pr."categoryId" = c.id AND pr.status <> 'ARCHIVED') AS "productCount",
      (SELECT COUNT(*)::int FROM "Category" ch WHERE ch."parentId" = c.id) AS "childCount"
    FROM "Category" c
    LEFT JOIN "Category" p ON c."parentId" = p.id
    ORDER BY c."parentId" IS NULL DESC, c."parentId", c.name
  `);

  return NextResponse.json({
    ok: true,
    actions: results,
    finalCategoryCount: finalCats.length,
    finalCategories: finalCats.map(c => ({
      name: c.name,
      slug: c.slug,
      parent: c.parentName || '(TOP-LEVEL)',
      products: c.productCount,
      children: c.childCount,
    })),
  });
}
