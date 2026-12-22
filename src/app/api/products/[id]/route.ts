import { query, queryOne, num, numOrNull } from '@/lib/db-pg'
import { NextRequest, NextResponse } from 'next/server'

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params

  // ── Fetch the product (PRODUCT_SELECT_BASE column set) ──
  const row = await queryOne<any>(
    `SELECT
       p.id, p.name, p.slug, p.description, p.sku, p.price, p."salePrice", p."costPrice",
       p.currency, p."categoryId", p."brandId", p.tags, p.featured, p.published,
       p.rating, p."reviewCount", p."outOfStock", p."freeShipping",
       p."seoTitle", p."seoDescription", p."seoKeywords", p."canonicalUrl",
       p."ogImage", p.status, p."createdAt", p."updatedAt"
     FROM "Product" p
     WHERE p.id = $1`,
    [id],
  )
  if (!row) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const product: Record<string, any> = {
    ...row,
    price: num(row.price),
    salePrice: numOrNull(row.salePrice),
    costPrice: numOrNull(row.costPrice),
    rating: numOrNull(row.rating),
  }

  // ── Images (ordered by position) ──
  // data: URI rows are rewritten to the image-serving route — the quick-view
  // modal consumes this API, so base64 blobs must not bloat the JSON.
  const images = await query<any>(
    `SELECT id,
            CASE WHEN url LIKE 'data:%' THEN '/api/product-images/' || id ELSE url END AS url,
            "altText", position, "productId"
     FROM "ProductImage"
     WHERE "productId" = $1
     ORDER BY position ASC`,
    [id],
  )
  product.images = images

  // ── Variants (all columns) ──
  const variantRows = await query<any>(
    `SELECT
       id, "productId", size, color, sku, barcode, price, stock,
       "reservedStock", "lowStockThreshold", "weightKg", "imageUrl",
       "createdAt", "updatedAt"
     FROM "ProductVariant"
     WHERE "productId" = $1`,
    [id],
  )
  product.variants = variantRows.map((v) => ({
    ...v,
    price: numOrNull(v.price),
    weightKg: numOrNull(v.weightKg),
  }))

  // ── Category (CATEGORY_SELECT_BASE column set) ──
  if (product.categoryId) {
    product.category = await queryOne<any>(
      `SELECT
         c.id, c.name, c.slug, c.description, c."parentId", c.image,
         c."order", c.featured, c.active,
         c."seoTitle", c."seoDescription", c."seoKeywords",
         c."createdAt", c."updatedAt"
       FROM "Category" c
       WHERE c.id = $1`,
      [product.categoryId],
    )
  } else {
    product.category = null
  }

  return NextResponse.json(product)
}
