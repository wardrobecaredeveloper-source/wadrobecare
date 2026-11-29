import { NextResponse } from "next/server";
import { getProducts, getCategories } from "@/lib/queries";
export const dynamic = "force-dynamic";
export async function GET() {
  const result: Record<string, unknown> = {};
  try {
    const start = Date.now();
    const [products, categories] = await Promise.all([
      getProducts({ limit: 24 }),
      getCategories(),
    ]);
    result.elapsed = Date.now() - start;
    result.ok = true;
    result.productCount = products.length;
    result.categoryCount = categories.length;
    result.firstProduct = products[0] ? { name: products[0].name, price: products[0].price, priceType: typeof products[0].price, hasImages: !!(products[0].images && products[0].images.length), hasVariants: !!(products[0].variants && products[0].variants.length), hasCategory: !!products[0].category } : null;
    result.firstCategory = categories[0] ? { name: categories[0].name, slug: categories[0].slug, childrenCount: categories[0].children?.length } : null;
  } catch (e: any) {
    result.ok = false;
    result.error = { name: e?.name, message: e?.message?.slice(0, 500), stack: e?.stack?.split("\n").slice(0, 10).join("\n") };
  }
  return NextResponse.json(result, { status: 200 });
}
