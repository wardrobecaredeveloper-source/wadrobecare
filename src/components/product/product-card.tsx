'use client'

import Link from 'next/link'
import Image from 'next/image'
import { Heart, Eye, ShoppingBag, Pencil } from 'lucide-react'
import { useWishlistStore } from '@/lib/stores/wishlist-store'
import { useCartStore } from '@/lib/stores/cart-store'
import { useUIStore } from '@/lib/stores/ui-store'
import { formatNGN, effectivePrice } from '@/lib/format'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { useSession } from 'next-auth/react'

type ProductCardProps = {
  product: {
    id: string
    name: string
    slug: string
    price: number
    salePrice?: number | null
    images: { url: string; altText?: string | null }[]
    variants?: { size: string | null; stock: number }[]
    category?: { name: string } | null
    outOfStock?: boolean
    campaignPct?: number
    campaignSaleName?: string
    campaignReason?: string | null
  }
  className?: string
  priority?: boolean
  showQuickAdd?: boolean
}

export function ProductCard({ product, className, priority, showQuickAdd = true }: ProductCardProps) {
  const { toggle: toggleWishlist, has: hasWishlist } = useWishlistStore()
  const { add: addToCart } = useCartStore()
  const setQuickView = useUIStore((s) => s.setQuickView)
  const setCartOpen = useUIStore((s) => s.setCartOpen)
  const { data: session } = useSession()
  const isAdmin = (session?.user as any)?.role === 'ADMIN' || (session?.user as any)?.isAdmin === true

  const price = effectivePrice(product.price, product.salePrice)
  const inWishlist = hasWishlist(product.id)
  const image = product.images[0]?.url
  const hoverImage = product.images[1]?.url
  const sizes = product.variants?.map((v) => v.size) ?? []
  // The "Sold Out" badge only respects the explicit admin-set outOfStock flag.
  // Variant stock still gates add-to-cart (see handleQuickAdd below), but we
  // never auto-flag a product as sold out just because all variants have
  // stock = 0 — the admin may simply not track inventory, in which case
  // stock defaults to 0 and the product should remain visible & purchasable.
  const inStock = product.outOfStock !== true

  const handleQuickAdd = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    if (!inStock) {
      toast.error('Out of stock')
      return
    }
    // If at least one variant has stock > 0, pick the first in-stock one.
    // If none has tracked stock, treat as "stock not tracked" and add anyway.
    const hasTrackedStock = product.variants?.some((v) => v.stock > 0) ?? false
    const firstInStock = hasTrackedStock ? product.variants?.find((v) => v.stock > 0) : product.variants?.[0]
    addToCart({
      productId: product.id,
      variantId: undefined,
      size: firstInStock?.size ?? undefined,
      quantity: 1,
      name: product.name,
      slug: product.slug,
      price,
      originalPrice: product.salePrice && product.salePrice < product.price ? product.price : undefined,
      image,
    })
    toast.success('Added to bag')
    setCartOpen(true)
  }

  const handleWishlist = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    toggleWishlist({
      productId: product.id,
      name: product.name,
      slug: product.slug,
      price,
      image,
    })
    toast.success(inWishlist ? 'Removed from wishlist' : 'Added to wishlist')
  }

  const handleQuickView = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setQuickView(product.id)
  }

  return (
    <article className={cn('group relative', className)}>
      <Link href={`/product/${product.slug}`} className="block">
        <div className="relative aspect-[4/5] bg-muted overflow-hidden">
          {image && (
            <Image
              src={image}
              alt={product.images[0]?.altText ?? product.name}
              fill
              sizes="(max-width: 768px) 50vw, (max-width: 1200px) 33vw, 25vw"
              priority={priority}
              className={cn(
                'object-cover transition-transform duration-[1.2s] ease-out group-hover:scale-[1.04]',
                !inStock && 'grayscale-[40%] opacity-90',
              )}
            />
          )}
          {hoverImage && (
            <Image
              src={hoverImage}
              alt={product.name}
              fill
              sizes="(max-width: 768px) 50vw, (max-width: 1200px) 33vw, 25vw"
              className="object-cover opacity-0 transition-opacity duration-700 group-hover:opacity-100"
            />
          )}

          {/* Sale badge — show campaign pct if available, otherwise "Sale" */}
          {product.salePrice && product.salePrice < product.price && (
            <span className="absolute top-3 left-3 bg-foreground text-background text-[9px] uppercase tracking-[0.15em] px-2 py-1 font-medium">
              {product.campaignPct ? `Sale -${product.campaignPct}%` : 'Sale'}
            </span>
          )}
          {!inStock && (
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
              <span className="bg-foreground/95 text-background text-base md:text-lg font-bold uppercase tracking-[0.18em] px-5 py-2.5 shadow-lg">
                Sold Out
              </span>
            </div>
          )}

          {/* Admin inline-edit button — only visible to signed-in admins */}
          {isAdmin && (
            <Link
              href={`/admin/products/${product.id}`}
              onClick={(e) => { e.preventDefault(); e.stopPropagation() }}
              className="absolute top-3 left-1/2 -translate-x-1/2 bg-foreground text-background text-[9px] uppercase tracking-[0.15em] px-3 py-1.5 font-medium flex items-center gap-1.5 opacity-0 group-hover:opacity-100 transition-opacity duration-200 hover:bg-rust z-10"
              aria-label="Edit product"
              title="Edit product (admin)"
            >
              <Pencil className="h-3 w-3" strokeWidth={1.8} />
              Edit
            </Link>
          )}

          {/* Hover actions */}
          <div className="absolute top-3 right-3 flex flex-col gap-2 opacity-0 group-hover:opacity-100 transition-opacity duration-300">
            <button
              onClick={handleWishlist}
              className="bg-background/90 backdrop-blur-sm p-2 hover:bg-background transition-colors"
              aria-label="Toggle wishlist"
            >
              <Heart
                className={cn('h-3.5 w-3.5', inWishlist && 'fill-current')}
                strokeWidth={1.5}
              />
            </button>
            <button
              onClick={handleQuickView}
              className="bg-background/90 backdrop-blur-sm p-2 hover:bg-background transition-colors"
              aria-label="Quick view"
            >
              <Eye className="h-3.5 w-3.5" strokeWidth={1.5} />
            </button>
          </div>

          {/* Quick add (desktop) */}
          {showQuickAdd && inStock && (
            <button
              onClick={handleQuickAdd}
              className="absolute bottom-0 left-0 right-0 bg-foreground text-background py-3 text-[10px] uppercase tracking-[0.2em] translate-y-full group-hover:translate-y-0 transition-transform duration-300 hidden md:flex items-center justify-center gap-2"
            >
              <ShoppingBag className="h-3.5 w-3.5" strokeWidth={1.5} />
              Quick Add
            </button>
          )}
        </div>

        <div className="pt-3 pb-1">
          {product.category && (
            <p className="text-[10px] uppercase tracking-[0.2em] text-muted-foreground mb-1">
              {product.category.name}
            </p>
          )}
          <h3 className={cn('text-sm font-medium leading-snug line-clamp-2 group-hover:underline underline-offset-2', !inStock && 'text-muted-foreground')}>
            {product.name}
          </h3>
          <div className="flex items-baseline gap-2 mt-1.5">
            <span className={cn('text-sm tabular-nums', !inStock && 'text-muted-foreground')}>{formatNGN(price)}</span>
            {product.salePrice && product.salePrice < product.price && (
              <span className="text-xs text-muted-foreground line-through tabular-nums">
                {formatNGN(product.price)}
              </span>
            )}
          </div>
          {/* Deal reason on the card (client video 2026-12-30: "state the
              reason on the products") — e.g. "Final Clearance" under the price */}
          {product.salePrice && product.salePrice < product.price && product.campaignReason && (
            <p className="text-[10px] uppercase tracking-[0.15em] text-rust mt-1">
              {product.campaignReason}
            </p>
          )}

          {/* Size chips — visible on the card so users can see availability before clicking in */}
          {(() => {
            // Filter to non-empty sizes only (some variants may have no size)
            const realSizes = (product.variants ?? [])
              .map((v) => ({ size: v.size?.trim(), stock: v.stock }))
              .filter((v) => v.size && v.size.length > 0)

            if (realSizes.length === 0) return null

            // Special case: single "ONE SIZE" — render as plain text
            if (realSizes.length === 1 && realSizes[0].size?.toUpperCase() === 'ONE SIZE') {
              return (
                <p className="text-[10px] text-muted-foreground mt-2">
                  One Size
                </p>
              )
            }

            // If 6 or fewer sizes, show as chips with stock state
            if (realSizes.length <= 6) {
              return (
                <div className="flex flex-wrap gap-1 mt-2">
                  {realSizes.map((v, i) => {
                    const variantOos = v.stock <= 0
                    return (
                      <span
                        key={`${v.size}-${i}`}
                        className={cn(
                          'inline-flex items-center justify-center min-w-[28px] px-1.5 py-0.5',
                          'border text-[10px] tabular-nums font-mono uppercase tracking-tight',
                          variantOos
                            ? 'border-border text-muted-foreground/40 line-through'
                            : 'border-border text-foreground',
                        )}
                        title={variantOos ? `${v.size} — out of stock` : `${v.size} — in stock`}
                      >
                        {v.size}
                      </span>
                    )
                  })}
                </div>
              )
            }

            // More than 6 — show count to avoid overflow on small cards
            return (
              <p className="text-[10px] text-muted-foreground mt-2">
                {realSizes.length} sizes available
              </p>
            )
          })()}
        </div>
      </Link>
    </article>
  )
}
