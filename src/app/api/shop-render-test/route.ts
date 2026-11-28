import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

/**
 * EXACT mirror of /shop's rendering path, with try/catch around each step
 * to capture the actual exception. Returns JSON instead of opaque 1101.
 *
 * /shop does:
 *   1. await searchParams
 *   2. Promise.all([getProducts({limit:100}), getCategories()])
 *   3. categories.find(c => c.slug === category)
 *   4. Render Navbar, ProductCard * 100, ShopFilters, Footer
 *
 * This endpoint replicates steps 1-3 (we can't render React components
 * to a string in an API route, but we CAN call them and inspect the data).
 */
export async function GET() {
  const result: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    runtime: {
      userAgent:
        (globalThis as { navigator?: { userAgent?: string } }).navigator
          ?.userAgent ?? "unknown",
      hasDatabaseUrl: !!process.env.DATABASE_URL,
      hasNextAuthSecret: !!process.env.NEXTAUTH_SECRET,
    },
    steps: {} as Record<string, unknown>,
  };

  // Step 1: import queries (loads Prisma Wasm engine on cold start)
  try {
    const start = Date.now();
    const queries = await import("@/lib/queries");
    const elapsed = Date.now() - start;
    result.steps.import_queries = {
      ok: true,
      elapsedMs: elapsed,
      exportedFunctions: Object.keys(queries).slice(0, 10),
    };
  } catch (e: any) {
    result.steps.import_queries = {
      ok: false,
      error: {
        name: e?.name,
        message: e?.message?.slice(0, 500),
        stack: e?.stack?.split("\n").slice(0, 15).join("\n"),
      },
    };
    return NextResponse.json(result, { status: 200 });
  }

  // Step 2: import Prisma directly (separates import from query)
  try {
    const start = Date.now();
    const { db } = await import("@/lib/db");
    const elapsed = Date.now() - start;
    result.steps.import_db = {
      ok: true,
      elapsedMs: elapsed,
      typeOfDb: typeof db,
    };
  } catch (e: any) {
    result.steps.import_db = {
      ok: false,
      error: {
        name: e?.name,
        message: e?.message?.slice(0, 500),
        stack: e?.stack?.split("\n").slice(0, 15).join("\n"),
      },
    };
    return NextResponse.json(result, { status: 200 });
  }

  // Step 3: call getCategories (lighter query)
  try {
    const { getCategories } = await import("@/lib/queries");
    const start = Date.now();
    const categories = await getCategories();
    const elapsed = Date.now() - start;
    result.steps.getCategories = {
      ok: true,
      elapsedMs: elapsed,
      categoryCount: categories.length,
      firstCat: categories[0]
        ? { id: categories[0].id, name: categories[0].name, slug: categories[0].slug }
        : null,
    };
  } catch (e: any) {
    result.steps.getCategories = {
      ok: false,
      error: {
        name: e?.name,
        message: e?.message?.slice(0, 500),
        stack: e?.stack?.split("\n").slice(0, 15).join("\n"),
      },
    };
    return NextResponse.json(result, { status: 200 });
  }

  // Step 4: call getProducts (the heavy query /shop uses)
  try {
    const { getProducts } = await import("@/lib/queries");
    const start = Date.now();
    const products = await getProducts({
      category: undefined,
      search: undefined,
      sort: "featured",
      size: undefined,
      tag: undefined,
      limit: 100, // matches /shop
    });
    const elapsed = Date.now() - start;
    result.steps.getProducts = {
      ok: true,
      elapsedMs: elapsed,
      productCount: products.length,
      firstProduct: products[0]
        ? {
            id: products[0].id,
            name: products[0].name?.slice(0, 50),
            slug: products[0].slug,
            hasImages: !!(products[0].images && products[0].images.length),
            imageCount: products[0].images?.length ?? 0,
            hasVariants: !!(products[0].variants && products[0].variants.length),
            variantCount: products[0].variants?.length ?? 0,
            hasCategory: !!products[0].category,
            categoryName: products[0].category?.name,
          }
        : null,
      // Total data size (rough estimate of how much memory this consumes)
      totalDataBytes: JSON.stringify(products).length,
    };
  } catch (e: any) {
    result.steps.getProducts = {
      ok: false,
      error: {
        name: e?.name,
        message: e?.message?.slice(0, 500),
        stack: e?.stack?.split("\n").slice(0, 15).join("\n"),
      },
    };
    return NextResponse.json(result, { status: 200 });
  }

  // Step 5: Promise.all (what /shop actually does)
  try {
    const { getProducts, getCategories } = await import("@/lib/queries");
    const start = Date.now();
    const [products, categories] = await Promise.all([
      getProducts({ limit: 100 }),
      getCategories(),
    ]);
    const elapsed = Date.now() - start;
    result.steps.parallel = {
      ok: true,
      elapsedMs: elapsed,
      productCount: products.length,
      categoryCount: categories.length,
      totalDataBytes: JSON.stringify({ products, categories }).length,
    };
  } catch (e: any) {
    result.steps.parallel = {
      ok: false,
      error: {
        name: e?.name,
        message: e?.message?.slice(0, 500),
        stack: e?.stack?.split("\n").slice(0, 15).join("\n"),
      },
    };
  }

  return NextResponse.json(result, { status: 200 });
}
