import { notFound } from 'next/navigation'
import { requireAdmin } from '@/lib/session'
import { getMyPermissionCodes } from '@/lib/permissions'
import { query, queryOne } from '@/lib/db-pg'
import { getAllCategories } from '@/lib/queries'
import { AdminLayout } from '@/components/admin/admin-layout'
import { ProductForm } from '@/components/admin/product-form'

export const dynamic = 'force-dynamic'

export const metadata = {
  title: 'Edit Product',
  robots: { index: false, follow: false },
}

export default async function EditProductPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  await requireAdmin()
  const perms = await getMyPermissionCodes()
  const { id } = await params

  // Fetch the product (filter by ID this time!), plus its images, variants, and brand
  const product = await queryOne<any>(
    `
    SELECT
      p.*,
      COALESCE(
        (
          SELECT json_agg(
            json_build_object(
              'id', pi.id,
              'url', pi.url,
              'altText', pi."altText",
              'position', pi.position
            )
            ORDER BY pi.position ASC
          )
          FROM "ProductImage" pi
          WHERE pi."productId" = p.id
        ),
        '[]'
      ) AS images,
      COALESCE(
        (
          SELECT json_agg(
            json_build_object(
              'id', pv.id,
              'size', pv.size,
              'sku', pv.sku,
              'price', pv.price,
              'stock', pv.stock,
              'lowStockThreshold', pv."lowStockThreshold",
              'imageUrl', pv."imageUrl"
            )
          )
          FROM "ProductVariant" pv
          WHERE pv."productId" = p.id
        ),
        '[]'
      ) AS variants,
      b.name AS "brandName"
    FROM "Product" p
    LEFT JOIN "Brand" b ON p."brandId" = b.id
    WHERE p.id = $1
    `,
    [id],
  )

  if (!product) notFound()

  const categories = await getAllCategories()

  // Serialise dates for client
  const serialised: any = {
    ...product,
    createdAt: product.createdAt instanceof Date ? product.createdAt.toISOString() : product.createdAt,
    updatedAt: product.updatedAt instanceof Date ? product.updatedAt.toISOString() : product.updatedAt,
    images: (product.images || []).map((img: any) => ({
      id: img.id,
      url: img.url,
      altText: img.altText ?? null,
      position: img.position ?? 0,
    })),
    variants: (product.variants || []).map((v: any) => ({
      id: v.id,
      size: v.size ?? null,
      sku: v.sku ?? null,
      price: v.price ?? null,
      stock: v.stock ?? 0,
      lowStockThreshold: v.lowStockThreshold ?? 5,
      imageUrl: v.imageUrl ?? null,
    })),
  }

  return (
    <AdminLayout
      title="Edit Product"
      description={product.name}
      permissions={perms}
    >
      <ProductForm categories={categories} product={serialised} />
    </AdminLayout>
  )
}
