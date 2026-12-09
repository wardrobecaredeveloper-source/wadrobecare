import { NextResponse } from "next/server";
import { query } from "@/lib/db-pg";
import { getSession } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function GET() {
  const session = await getSession();
  if (!session?.user || (session.user as any).role !== 'ADMIN') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Get all categories with their parent info and product counts
  const categories = await query<any>(`
    SELECT 
      c.id, c.name, c.slug, c."parentId", c."order", c.featured, c.active,
      p.name AS "parentName",
      (SELECT COUNT(*)::int FROM "Product" pr WHERE pr."categoryId" = c.id AND pr.status <> 'ARCHIVED') AS "productCount",
      (SELECT COUNT(*)::int FROM "Category" ch WHERE ch."parentId" = c.id) AS "childCount"
    FROM "Category" c
    LEFT JOIN "Category" p ON c."parentId" = p.id
    ORDER BY c."parentId" IS NULL DESC, c."parentId", c.name
  `);

  // Group into parent and child
  const parents = categories.filter(c => !c.parentId);
  const children = categories.filter(c => c.parentId);

  return NextResponse.json({
    totalCategories: categories.length,
    parentCategories: parents.length,
    childCategories: children.length,
    parents: parents.map(c => ({ id: c.id, name: c.name, slug: c.slug, productCount: c.productCount, childCount: c.childCount })),
    children: children.map(c => ({ id: c.id, name: c.name, slug: c.slug, parentName: c.parentName, parentId: c.parentId, productCount: c.productCount })),
    allCategories: categories.map(c => ({ id: c.id, name: c.name, slug: c.slug, parentName: c.parentName, parentId: c.parentId, productCount: c.productCount, childCount: c.childCount }))
  });
}
