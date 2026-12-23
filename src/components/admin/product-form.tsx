'use client'

import { useState, useMemo } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { toast } from 'sonner'
import { Plus, Trash2, Save, Loader2, ArrowLeft, AlertTriangle, UploadCloud, RotateCcw, Archive, ArchiveRestore } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Switch } from '@/components/ui/switch'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from '@/components/ui/card'
import { Separator } from '@/components/ui/separator'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import {
  adminCreateProduct,
  adminUpdateProduct,
  adminDeleteProduct,
} from '@/actions/store'
import { adminUploadProductImage, adminRestoreProduct } from '@/actions/supabase'
import { slugify } from '@/lib/format'

type CategoryChild = { id: string; name: string; slug: string }

/**
 * ---------- Client-side image compression before upload ----------
 *
 * WHY THIS EXISTS: production runs without external image storage
 * (no Supabase/R2 configured), so `adminUploadProductImage` stores image
 * bytes inline in the database and caps them at 200 KB to protect the
 * Neon 5 GB/month egress budget. Real phone photos are 1–5 MB, so every
 * normal photo used to fail with "too large to store inline" — products
 * ended up with no images at all. Compressing here (resize + JPEG
 * re-encode) in the admin's browser means virtually every real photo
 * lands safely under the cap.
 */

/** Stay just under the server's 200 KB inline-storage cap. */
const INLINE_MAX_BYTES = 190 * 1024

/** Don't even attempt to decode absurdly large files in the browser. */
const INPUT_HARD_LIMIT = 25 * 1024 * 1024

const COMPRESSION_TIERS = [
  { maxEdge: 1400, quality: 0.82 },
  { maxEdge: 1000, quality: 0.75 },
  { maxEdge: 800, quality: 0.68 },
] as const

function decodeViaImgElement(objectUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('Could not read the image file — it may be corrupted'))
    img.src = objectUrl
  })
}

/**
 * Compress an image File in the browser before upload.
 *
 * - Files already under the cap pass through untouched (no quality loss).
 * - Animated GIFs pass through untouched (canvas re-encode kills animation).
 * - Everything else: scale to ≤1400px long edge, JPEG q0.82; if still over
 *   the cap, retry at 1000px/0.75, then 800px/0.68. If no tier fits, the
 *   smallest attempt is returned and the server's own cap message shows.
 * - PNG transparency is flattened onto white (product-photo norm).
 */
async function compressImageForUpload(file: File): Promise<File> {
  if (file.size <= INLINE_MAX_BYTES) return file
  if (file.type === 'image/gif') return file
  if (file.size > INPUT_HARD_LIMIT) {
    throw new Error(
      `Image is ${(file.size / (1024 * 1024)).toFixed(0)} MB — please pick a photo under 25 MB`,
    )
  }

  const objectUrl = URL.createObjectURL(file)
  try {
    // Decode. createImageBitmap is fastest and applies EXIF orientation;
    // fall back to an <img> element for older browsers.
    let source: CanvasImageSource | null = null
    let width = 0
    let height = 0
    if (typeof createImageBitmap === 'function') {
      try {
        const bmp = await createImageBitmap(file)
        source = bmp
        width = bmp.width
        height = bmp.height
      } catch {
        source = null
      }
    }
    if (!source) {
      const img = await decodeViaImgElement(objectUrl)
      source = img
      width = img.naturalWidth
      height = img.naturalHeight
    }

    if (!width || !height) throw new Error('Could not read the image dimensions')

    const baseName = file.name.replace(/\.[^.]+$/, '') || 'image'
    let smallest: Blob | null = null
    for (const tier of COMPRESSION_TIERS) {
      const scale = Math.min(1, tier.maxEdge / Math.max(width, height))
      const cw = Math.max(1, Math.round(width * scale))
      const ch = Math.max(1, Math.round(height * scale))
      const canvas = document.createElement('canvas')
      canvas.width = cw
      canvas.height = ch
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('Could not process the image (canvas unavailable)')
      ctx.imageSmoothingQuality = 'high'
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, cw, ch)
      ctx.drawImage(source, 0, 0, cw, ch)
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, 'image/jpeg', tier.quality),
      )
      if (!blob) continue
      if (blob.size <= INLINE_MAX_BYTES) {
        return new File([blob], `${baseName}.jpg`, {
          type: 'image/jpeg',
          lastModified: Date.now(),
        })
      }
      if (!smallest || blob.size < smallest.size) smallest = blob
    }
    // No tier fit (extremely rare — huge noisy photos). Return the smallest
    // attempt; the server still enforces its cap with a clear message.
    if (smallest) {
      return new File([smallest], `${baseName}.jpg`, {
        type: 'image/jpeg',
        lastModified: Date.now(),
      })
    }
    throw new Error('Could not compress the image')
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}

type Category = {
  id: string
  name: string
  slug: string
  parentId?: string | null
  parent?: { name: string } | null
  children?: CategoryChild[]
}

type VariantInput = {
  id?: string
  size: string
  sku: string
  price: string
  stock: string
  lowStockThreshold: string
  imageUrl: string
}

type ExistingProduct = {
  id: string
  name: string
  slug: string
  description: string
  features?: string | null
  material?: string | null
  fit?: string | null
  care?: string | null
  sku: string
  price: number
  salePrice?: number | null
  weightKg?: number | null
  categoryId: string
  tags?: string | null
  featured: boolean
  published: boolean
  status: string  // ACTIVE | DRAFT | ARCHIVED | DISCONTINUED
  outOfStock?: boolean
  images: { id: string; url: string; altText?: string | null; position: number }[]
  variants: {
    id: string
    size?: string | null
    sku?: string | null
    price?: number | null
    stock: number
    lowStockThreshold: number
    imageUrl?: string | null
  }[]
}

/**
 * Generate a unique SKU from a product name.
 * Format: WC-<NAME-SLUG>-<XXXX>  (4 random uppercase alphanumerics)
 * Example: "Cotton Twill Overshirt" → "WC-COTTON-TWILL-OVERSHIRT-7Q9K"
 */
function generateSkuFromName(name: string): string {
  const slug = slugify(name).toUpperCase().replace(/[^A-Z0-9-]/g, '')
  // Take first 3 words to keep SKUs short
  const short = slug.split('-').slice(0, 3).join('-')
  // 4-char random suffix for uniqueness
  const suffix = Math.random().toString(36).slice(2, 6).toUpperCase()
  return `WC-${short || 'PRODUCT'}-${suffix}`
}

function slugifyValue(s: string) {
  return slugify(s)
}

export function ProductForm({
  categories,
  product,
}: {
  categories: Category[]
  product?: ExistingProduct | null
}) {
  const router = useRouter()
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [name, setName] = useState(product?.name ?? '')
  const [slug, setSlug] = useState(product?.slug ?? '')
  const [slugTouched, setSlugTouched] = useState(!!product)
  const [description, setDescription] = useState(product?.description ?? '')
  const [features, setFeatures] = useState(product?.features ?? '')
  const [material, setMaterial] = useState(product?.material ?? '')
  const [fit, setFit] = useState(product?.fit ?? '')
  const [care, setCare] = useState(product?.care ?? '')
  const [sku, setSku] = useState(product?.sku ?? '')
  const [skuTouched, setSkuTouched] = useState(!!product)
  const [price, setPrice] = useState(product ? String(product.price) : '')
  const [salePrice, setSalePrice] = useState(
    product?.salePrice ? String(product.salePrice) : '',
  )
  // Delivery weight in kg — sale items need it before they can be
  // published (the client's mockup blocks a sale item with no weight).
  const [weightKg, setWeightKg] = useState(
    product?.weightKg ? String(product.weightKg) : '',
  )
  const [categoryId, setCategoryId] = useState(product?.categoryId ?? categories[0]?.id ?? '')
  // Cascading category: when the admin picks a parent category (e.g.
  // Clothing), the second dropdown shows only its subcategories (e.g.
  // Dress Shirts, Casual Shirts, Formal Shirts). If the product already
  // has a category, we work backwards to find the parent.
  const [parentCategoryId, setParentCategoryId] = useState<string>(() => {
    if (product?.categoryId) {
      const cat = categories.find(c => c.id === product.categoryId)
      return cat?.parentId ?? ''
    }
    return ''
  })
  const [tags, setTags] = useState(product?.tags ?? '')
  const [featured, setFeatured] = useState(product?.featured ?? false)
  const [published, setPublished] = useState(product?.published ?? true)
  const [outOfStock, setOutOfStock] = useState(product?.outOfStock ?? false)
  const [restoring, setRestoring] = useState(false)
  const [archiving, setArchiving] = useState(false)
  const [imagesText, setImagesText] = useState(
    product?.images.map((i) => i.url).join('\n') ?? '',
  )
  const [uploading, setUploading] = useState(false)

  // Auto-generate SKU from name when user hasn't manually edited it (new products only)
  const effectiveSku = useMemo(() => {
    if (skuTouched) return sku
    if (product) return product.sku // Don't auto-change existing SKUs
    if (!name.trim()) return ''
    return generateSkuFromName(name)
  }, [skuTouched, sku, name, product])

  // Derived list of image URLs (split from the textarea) — used to render
  // the thumbnail previews.
  const imageUrls = useMemo(
    () =>
      imagesText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean),
    [imagesText],
  )

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? [])
    if (files.length === 0) return
    setUploading(true)
    try {
      // Compress each image in the browser first, then upload. A typical
      // 1–5 MB phone photo is resized/re-encoded to ~100–190 KB before it
      // ever reaches the server, so the inline-storage cap is respected
      // automatically — no manual compression needed.
      const results = await Promise.all(
        files.map(async (f): Promise<{ ok: boolean; url?: string; error?: string }> => {
          try {
            const compressed = await compressImageForUpload(f)
            return await adminUploadProductImage(compressed)
          } catch (err: any) {
            return { ok: false, error: err?.message ?? 'Could not process image' }
          }
        }),
      )
      const newUrls: string[] = []
      for (const r of results) {
        if (r.ok && r.url) {
          newUrls.push(r.url)
        } else {
          toast.error(r.error ?? 'Upload failed')
        }
      }
      if (newUrls.length > 0) {
        const combined = [...imageUrls, ...newUrls].join('\n')
        setImagesText(combined)
        toast.success(`${newUrls.length} image${newUrls.length === 1 ? '' : 's'} uploaded`)
      }
    } catch (err: any) {
      toast.error(err?.message ?? 'Upload failed')
    } finally {
      setUploading(false)
      // Reset input so the same file can be re-selected
      if (e.target) e.target.value = ''
    }
  }

  const moveImage = (from: number, to: number) => {
    if (to < 0 || to >= imageUrls.length) return
    const next = [...imageUrls]
    const [moved] = next.splice(from, 1)
    next.splice(to, 0, moved)
    setImagesText(next.join('\n'))
  }

  const removeImage = (index: number) => {
    const next = imageUrls.filter((_, i) => i !== index)
    setImagesText(next.join('\n'))
  }

  const [variants, setVariants] = useState<VariantInput[]>(
    product?.variants.length
      ? product.variants.map((v) => ({
          id: v.id,
          size: v.size ?? '',
          sku: v.sku ?? '',
          price: v.price != null ? String(v.price) : '',
          stock: String(v.stock),
          lowStockThreshold: String(v.lowStockThreshold),
          imageUrl: v.imageUrl ?? '',
        }))
      : [
          {
            size: 'S',
            sku: '',
            price: '',
            stock: '0',
            lowStockThreshold: '5',
            imageUrl: '',
          },
        ],
  )

  // Auto slug from name
  const effectiveSlug = useMemo(() => {
    if (slugTouched) return slug
    return slugifyValue(name)
  }, [slugTouched, slug, name])

  const addVariant = () => {
    setVariants((v) => [
      ...v,
      {
        size: '',
        sku: '',
        price: '',
        stock: '0',
        lowStockThreshold: '5',
        imageUrl: '',
      },
    ])
  }

  const updateVariant = (i: number, field: keyof VariantInput, value: string) => {
    setVariants((v) => v.map((variant, idx) => (idx === i ? { ...variant, [field]: value } : variant)))
  }

  const removeVariant = (i: number) => {
    setVariants((v) => v.filter((_, idx) => idx !== i))
  }

  const handleDelete = async () => {
    if (!product) return
    setDeleting(true)
    try {
      const result = await adminDeleteProduct(product.id)
      if (!result.ok) {
        toast.error(result.error ?? 'Could not delete product')
        setDeleting(false)
        setDeleteOpen(false)
        return
      }
      toast.success('Product deleted')
      router.push('/admin/products')
      router.refresh()
    } catch (err: any) {
      toast.error(err?.message ?? 'Could not delete product')
      setDeleting(false)
      setDeleteOpen(false)
    }
  }

  // Send to Trash = soft delete (set status to ARCHIVED + published false)
  const handleArchive = async () => {
    if (!product) return
    setArchiving(true)
    try {
      const result = await adminUpdateProduct(product.id, {
        name, slug: effectiveSlug, description, features, material, fit, care,
        sku: effectiveSku, price: Number(price) || 0,
        salePrice: salePrice ? Number(salePrice) : undefined,
        categoryId, tags, featured, published: false, outOfStock,
        images: imageUrls, variants,
        status: 'ARCHIVED',
      } as any)
      if (!result.ok) {
        toast.error(result.error ?? 'Could not move to trash')
        setArchiving(false)
        return
      }
      toast.success('Product moved to Trash. You can restore it from the products list.')
      router.push('/admin/products?status=archived')
      router.refresh()
    } catch (err: any) {
      toast.error(err?.message ?? 'Could not move to trash')
      setArchiving(false)
    }
  }

  // Restore from Trash = set status back to ACTIVE
  const handleRestore = async () => {
    if (!product) return
    setRestoring(true)
    try {
      const result = await adminRestoreProduct(product.id)
      if (!result.ok) {
        toast.error(result.error ?? 'Could not restore product')
        setRestoring(false)
        return
      }
      toast.success('Product restored from Trash')
      router.refresh()
    } catch (err: any) {
      toast.error(err?.message ?? 'Could not restore product')
      setRestoring(false)
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    // Use the auto-generated SKU if user hasn't typed one
    const finalSku = (skuTouched ? sku : effectiveSku).trim()
    if (!name.trim() || !description.trim() || !finalSku || !categoryId) {
      toast.error('Please fill in name, description, SKU and category.')
      return
    }
    const imageUrls = imagesText
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
    if (imageUrls.length === 0) {
      toast.error('Please add at least one product image.')
      return
    }
    if (variants.length === 0) {
      toast.error('Please add at least one variant.')
      return
    }

    setSaving(true)
    const payload = {
      name: name.trim(),
      slug: effectiveSlug.trim() || slugifyValue(name),
      description: description.trim(),
      features: features.trim() || undefined,
      material: material.trim() || undefined,
      fit: fit.trim() || undefined,
      care: care.trim() || undefined,
      sku: finalSku,
      price: Number(price) || 0,
      salePrice: salePrice ? Number(salePrice) : undefined,
      weightKg: weightKg ? Number(weightKg) : undefined,
      categoryId,
      tags: tags.trim() || undefined,
      featured,
      published,
      outOfStock,
      images: imageUrls,
      variants: variants.map((v) => ({
        size: v.size.trim() || 'ONE SIZE',
        sku: v.sku.trim() || undefined,
        price: v.price ? Number(v.price) : undefined,
        stock: Number(v.stock) || 0,
        lowStockThreshold: Number(v.lowStockThreshold) || 5,
        imageUrl: v.imageUrl.trim() || undefined,
      })),
    }

    try {
      const result = product
        ? await adminUpdateProduct(product.id, payload)
        : await adminCreateProduct(payload)
      if (!result.ok) {
        // Surface the actual server error message — never just "Could not save product"
        toast.error(result.error ?? 'Could not save product', { duration: 8000 })
        setSaving(false)
        return
      }
      toast.success(product ? 'Product updated' : 'Product created')
      router.push('/admin/products')
      router.refresh()
    } catch (err: any) {
      toast.error(err?.message ?? 'Something went wrong', { duration: 8000 })
      setSaving(false)
    }
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-6">
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Link href="/admin/products" className="hover:text-foreground inline-flex items-center gap-1.5">
          <ArrowLeft className="size-3.5" />
          Products
        </Link>
        <span>/</span>
        <span className="text-foreground">{product ? 'Edit' : 'New'}</span>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Main column */}
        <div className="lg:col-span-2 flex flex-col gap-6">
          <Card>
            <CardHeader className="border-b border-border">
              <CardTitle className="font-display text-lg">Basics</CardTitle>
              <CardDescription>Core product information shown to customers</CardDescription>
            </CardHeader>
            <CardContent className="p-6 flex flex-col gap-4">
              <div className="flex flex-col gap-2">
                <Label htmlFor="name">Product name *</Label>
                <Input
                  id="name"
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value)
                    if (!slugTouched) setSlug(slugifyValue(e.target.value))
                  }}
                  placeholder="e.g. Cotton Twill Overshirt"
                  required
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="slug">Slug</Label>
                <Input
                  id="slug"
                  value={effectiveSlug}
                  onChange={(e) => {
                    setSlug(e.target.value)
                    setSlugTouched(true)
                  }}
                  placeholder="auto-generated-from-name"
                />
                <p className="text-xs text-muted-foreground">
                  URL: /product/<span className="font-mono">{effectiveSlug || '…'}</span>
                </p>
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="description">Description *</Label>
                <Textarea
                  id="description"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  rows={5}
                  placeholder="Describe the product, its character and craftsmanship…"
                  required
                />
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="border-b border-border">
              <CardTitle className="font-display text-lg">Details</CardTitle>
              <CardDescription>Optional attributes that enrich the product page</CardDescription>
            </CardHeader>
            <CardContent className="p-6 flex flex-col gap-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="flex flex-col gap-2">
                  <Label htmlFor="material">Material</Label>
                  <Input
                    id="material"
                    value={material}
                    onChange={(e) => setMaterial(e.target.value)}
                    placeholder="e.g. 100% organic cotton"
                  />
                </div>
                <div className="flex flex-col gap-2">
                  <Label htmlFor="fit">Fit</Label>
                  <Input
                    id="fit"
                    value={fit}
                    onChange={(e) => setFit(e.target.value)}
                    placeholder="e.g. Regular fit"
                  />
                </div>
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="features">Features</Label>
                <Textarea
                  id="features"
                  value={features}
                  onChange={(e) => setFeatures(e.target.value)}
                  rows={3}
                  placeholder="One feature per line"
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="care">Care instructions</Label>
                <Textarea
                  id="care"
                  value={care}
                  onChange={(e) => setCare(e.target.value)}
                  rows={3}
                  placeholder="e.g. Machine wash cold, do not bleach, hang dry"
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="tags">Tags</Label>
                <Input
                  id="tags"
                  value={tags}
                  onChange={(e) => setTags(e.target.value)}
                  placeholder="comma, separated, tags"
                />
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="border-b border-border">
              <CardTitle className="font-display text-lg">Variants</CardTitle>
              <CardDescription>Size / stock combinations customers can pick</CardDescription>
            </CardHeader>
            <CardContent className="p-6 flex flex-col gap-4">
              <div className="flex flex-col gap-3">
                {variants.map((v, i) => (
                  <div
                    key={i}
                    className="grid grid-cols-2 md:grid-cols-12 gap-3 items-end p-3 border border-border rounded-md bg-secondary/30"
                  >
                    <div className="md:col-span-2 flex flex-col gap-1.5">
                      <Label className="text-xs text-muted-foreground">Size</Label>
                      <select
                        value={v.size}
                        onChange={(e) => updateVariant(i, 'size', e.target.value)}
                        className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                      >
                        <option value="">No size</option>
                        <optgroup label="Clothing">
                          <option value="XS">XS</option>
                          <option value="S">S</option>
                          <option value="M">M</option>
                          <option value="L">L</option>
                          <option value="XL">XL</option>
                          <option value="XXL">XXL</option>
                          <option value="3XL">3XL</option>
                        </optgroup>
                        <optgroup label="Shoes">
                          <option value="40">40</option>
                          <option value="41">41</option>
                          <option value="42">42</option>
                          <option value="43">43</option>
                          <option value="44">44</option>
                          <option value="45">45</option>
                          <option value="46">46</option>
                        </optgroup>
                        <optgroup label="Trousers">
                          <option value="30">30</option>
                          <option value="32">32</option>
                          <option value="34">34</option>
                          <option value="36">36</option>
                          <option value="38">38</option>
                          <option value="40">40</option>
                        </optgroup>
                        <optgroup label="Other">
                          <option value="One Size">One Size</option>
                          <option value="Free Size">Free Size</option>
                        </optgroup>
                      </select>
                    </div>
                    <div className="md:col-span-3 flex flex-col gap-1.5">
                      <Label className="text-xs text-muted-foreground">Variant SKU</Label>
                      <Input
                        value={v.sku}
                        onChange={(e) => updateVariant(i, 'sku', e.target.value)}
                        placeholder="auto"
                      />
                    </div>
                    <div className="md:col-span-2 flex flex-col gap-1.5">
                      <Label className="text-xs text-muted-foreground">Price</Label>
                      <Input
                        type="number"
                        value={v.price}
                        onChange={(e) => updateVariant(i, 'price', e.target.value)}
                        placeholder="base"
                      />
                    </div>
                    <div className="md:col-span-2 flex flex-col gap-1.5">
                      <Label className="text-xs text-muted-foreground">Stock</Label>
                      <Input
                        type="number"
                        value={v.stock}
                        onChange={(e) => updateVariant(i, 'stock', e.target.value)}
                      />
                    </div>
                    <div className="md:col-span-2 flex flex-col gap-1.5">
                      <Label className="text-xs text-muted-foreground">Low threshold</Label>
                      <Input
                        type="number"
                        value={v.lowStockThreshold}
                        onChange={(e) => updateVariant(i, 'lowStockThreshold', e.target.value)}
                      />
                    </div>
                    <div className="md:col-span-1 flex justify-end">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        onClick={() => removeVariant(i)}
                        aria-label="Remove variant"
                        disabled={variants.length === 1}
                      >
                        <Trash2 className="size-4" />
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
              <Button type="button" variant="outline" size="sm" onClick={addVariant} className="w-fit">
                <Plus className="size-4" />
                Add variant
              </Button>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="border-b border-border">
              <CardTitle className="font-display text-lg">Images</CardTitle>
              <CardDescription>Photos are compressed automatically in your browser — upload straight from your phone. First image is the cover.</CardDescription>
            </CardHeader>
            <CardContent className="p-6 flex flex-col gap-4">
              {/* Preview thumbnails */}
              {imageUrls.length > 0 && (
                <div className="grid grid-cols-3 md:grid-cols-4 gap-3">
                  {imageUrls.map((url, i) => (
                    <div key={url + i} className="relative aspect-square border border-border bg-muted overflow-hidden group">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={url} alt={`Image ${i + 1}`} className="w-full h-full object-cover" />
                      {i === 0 && (
                        <span className="absolute top-1 left-1 bg-foreground text-background text-[9px] uppercase tracking-wider px-1.5 py-0.5">
                          Cover
                        </span>
                      )}
                      <div className="absolute top-1 right-1 flex gap-1">
                        {i > 0 && (
                          <button
                            type="button"
                            onClick={() => moveImage(i, i - 1)}
                            className="bg-background/80 hover:bg-background p-1 text-[10px]"
                            aria-label="Move left"
                            title="Make cover"
                          >
                            ←
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => removeImage(i)}
                          className="bg-background/80 hover:bg-background p-1"
                          aria-label="Remove image"
                          title="Remove"
                        >
                          <Trash2 className="size-3" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Upload zone */}
              <label
                htmlFor="image-upload"
                className="flex flex-col items-center justify-center border-2 border-dashed border-border hover:border-foreground/50 transition-colors py-8 px-4 cursor-pointer text-center"
              >
                {uploading ? (
                  <>
                    <Loader2 className="size-6 animate-spin mb-2 text-muted-foreground" />
                    <span className="text-xs text-muted-foreground">Uploading…</span>
                  </>
                ) : (
                  <>
                    <UploadCloud className="size-6 mb-2 text-muted-foreground" strokeWidth={1.5} />
                    <span className="text-xs text-foreground">Click to upload or drag and drop</span>
                    <span className="text-[10px] text-muted-foreground mt-1">JPG, PNG, WebP, GIF — auto-compressed for fast page loads</span>
                  </>
                )}
                <input
                  id="image-upload"
                  type="file"
                  accept="image/jpeg,image/png,image/webp,image/gif"
                  multiple
                  className="hidden"
                  onChange={handleFileUpload}
                  disabled={uploading}
                />
              </label>

              {/* External URL fallback */}
              <div className="flex flex-col gap-2">
                <Label htmlFor="images" className="text-xs text-muted-foreground">
                  Or paste image URLs (one per line)
                </Label>
                <Textarea
                  id="images"
                  value={imagesText}
                  onChange={(e) => setImagesText(e.target.value)}
                  rows={3}
                  placeholder={'https://images.unsplash.com/photo-1\nhttps://images.unsplash.com/photo-2'}
                  className="font-mono text-xs"
                />
              </div>
              <p className="text-xs text-muted-foreground">
                Tip: the first image becomes the cover shown in product cards. Use the arrows on thumbnails to reorder.
              </p>
            </CardContent>
          </Card>
        </div>

        {/* Side column */}
        <div className="flex flex-col gap-6">
          <Card>
            <CardHeader className="border-b border-border">
              <CardTitle className="font-display text-lg">Pricing</CardTitle>
            </CardHeader>
            <CardContent className="p-6 flex flex-col gap-4">
              <div className="flex flex-col gap-2">
                <Label htmlFor="price">Base price (₦) *</Label>
                <Input
                  id="price"
                  type="number"
                  value={price}
                  onChange={(e) => setPrice(e.target.value)}
                  placeholder="18500"
                  required
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="salePrice">Sale price (₦)</Label>
                <Input
                  id="salePrice"
                  type="number"
                  value={salePrice}
                  onChange={(e) => setSalePrice(e.target.value)}
                  placeholder="leave blank for no sale"
                />
                {salePrice && price && Number(salePrice) >= Number(price) && (
                  <p className="text-xs text-destructive">
                    Sale price should be lower than base price.
                  </p>
                )}
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="weightKg">Delivery weight (kg)</Label>
                <Input
                  id="weightKg"
                  type="number"
                  step="0.1"
                  min="0"
                  value={weightKg}
                  onChange={(e) => setWeightKg(e.target.value)}
                  placeholder="e.g. 0.4"
                />
                <p className="text-xs text-muted-foreground">
                  Needed for delivery fees — a product without a weight cannot be added to a sale.
                </p>
              </div>
              <Separator />
              <div className="flex flex-col gap-2">
                <Label htmlFor="sku">SKU *</Label>
                <Input
                  id="sku"
                  value={effectiveSku}
                  onChange={(e) => {
                    setSku(e.target.value)
                    setSkuTouched(true)
                  }}
                  placeholder="Auto-generated from name (or type your own)"
                  className="font-mono"
                  required
                />
                <p className="text-xs text-muted-foreground">
                  {skuTouched
                    ? "Manual SKU — must be unique across all products"
                    : "Auto-generated — type to override"}
                </p>
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="parentCategory">Category *</Label>
                <p className="text-[11px] text-muted-foreground mb-1">
                  Select the main category first, then choose the subcategory.
                </p>
                {/* Step 1: Parent category (e.g. Clothing, Footwear, Accessories) */}
                <Select
                  value={parentCategoryId}
                  onValueChange={(val) => {
                    setParentCategoryId(val)
                    // Reset the subcategory when parent changes
                    const parent = categories.find(c => c.id === val)
                    setCategoryId(parent?.children?.[0]?.id ?? val)
                  }}
                >
                  <SelectTrigger id="parentCategory" className="w-full">
                    <SelectValue placeholder="Select main category" />
                  </SelectTrigger>
                  <SelectContent>
                    {/* Parent categories: those with children (hierarchical),
                        OR all categories if none have children (flat structure) */}
                    {categories
                      .filter(c => !c.parentId)
                      .map((c) => (
                        <SelectItem key={c.id} value={c.id}>
                          {c.name}
                          {c.children && c.children.length > 0 ? '' : ''}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>

                {/* Step 2: Subcategory (e.g. Dress Shirts, Casual Shirts) —
                    only shown when a parent is selected and has children.
                    If no children exist (flat structure), the parent IS the category. */}
                {parentCategoryId && (() => {
                  const parent = categories.find(c => c.id === parentCategoryId)
                  const subcats = parent?.children ?? []
                  if (subcats.length === 0) {
                    // Flat structure — the parent category is the product's category
                    // Set categoryId to parentCategoryId if not already set
                    if (categoryId !== parentCategoryId) setCategoryId(parentCategoryId)
                    return null
                  }
                  return (
                    <Select value={categoryId} onValueChange={setCategoryId}>
                      <SelectTrigger className="w-full">
                        <SelectValue placeholder="Select subcategory" />
                      </SelectTrigger>
                      <SelectContent>
                        {subcats.map((c) => (
                          <SelectItem key={c.id} value={c.id}>
                            {c.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )
                })()}

                {/* If no parent selected, show flat list of all categories
                    (fallback for categories without a parent) */}
                {!parentCategoryId && (
                  <Select value={categoryId} onValueChange={setCategoryId}>
                    <SelectTrigger className="w-full">
                      <SelectValue placeholder="Or select a category directly" />
                    </SelectTrigger>
                    <SelectContent>
                      {categories.map((c) => (
                        <SelectItem key={c.id} value={c.id}>
                          {c.parent ? `${c.parent.name} — ` : ''}
                          {c.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="border-b border-border">
              <CardTitle className="font-display text-lg">Visibility</CardTitle>
            </CardHeader>
            <CardContent className="p-6 flex flex-col gap-4">
              <div className="flex items-center justify-between">
                <div>
                  <Label htmlFor="published" className="text-sm">Published</Label>
                  <p className="text-xs text-muted-foreground mt-1">
                    Visible to customers in the store
                  </p>
                </div>
                <Switch
                  id="published"
                  checked={published}
                  onCheckedChange={setPublished}
                />
              </div>
              <Separator />
              <div className="flex items-center justify-between">
                <div>
                  <Label htmlFor="featured" className="text-sm">Featured</Label>
                  <p className="text-xs text-muted-foreground mt-1">
                    Shown on home & shop highlights
                  </p>
                </div>
                <Switch
                  id="featured"
                  checked={featured}
                  onCheckedChange={setFeatured}
                />
              </div>
              <Separator />
              <div className="flex items-center justify-between">
                <div>
                  <Label htmlFor="outOfStock" className="text-sm">Out of Stock</Label>
                  <p className="text-xs text-muted-foreground mt-1">
                    Mark as sold out — product stays visible, &ldquo;Add to cart&rdquo; is disabled
                  </p>
                </div>
                <Switch
                  id="outOfStock"
                  checked={outOfStock}
                  onCheckedChange={setOutOfStock}
                />
              </div>
            </CardContent>
          </Card>

          <div className="flex flex-col gap-2">
            <Button type="submit" size="lg" disabled={saving}>
              {saving ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  Saving…
                </>
              ) : (
                <>
                  <Save className="size-4" />
                  {product ? 'Save Changes' : 'Create Product'}
                </>
              )}
            </Button>
            <Button asChild variant="ghost" type="button">
              <Link href="/admin/products">Cancel</Link>
            </Button>
          </div>

          {product && (
            <Card className="border-amber-200 bg-amber-50/50 dark:border-amber-900 dark:bg-amber-950/20">
              <CardHeader className="border-b border-amber-200/60 dark:border-amber-900/60">
                <CardTitle className="font-display text-lg text-amber-800 dark:text-amber-400 flex items-center gap-2">
                  <Archive className="size-4" />
                  Trash & Restore
                </CardTitle>
                <CardDescription>
                  Move this product to Trash (hide from store) — you can restore it later.
                </CardDescription>
              </CardHeader>
              <CardContent className="p-6 flex flex-col gap-3">
                {product.status === 'ARCHIVED' ? (
                  <>
                    <p className="text-sm text-amber-800 mb-2">
                      This product is currently in the Trash.
                    </p>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={restoring}
                      onClick={handleRestore}
                      className="border-amber-400 text-amber-800 hover:bg-amber-100"
                    >
                      {restoring ? (
                        <>
                          <Loader2 className="size-4 animate-spin" />
                          Restoring…
                        </>
                      ) : (
                        <>
                          <ArchiveRestore className="size-4" />
                          Restore from Trash
                        </>
                      )}
                    </Button>
                  </>
                ) : (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={archiving}
                    onClick={handleArchive}
                    className="border-amber-400 text-amber-800 hover:bg-amber-100"
                  >
                    {archiving ? (
                      <>
                        <Loader2 className="size-4 animate-spin" />
                        Moving to trash…
                      </>
                    ) : (
                      <>
                        <Archive className="size-4" />
                        Send to Trash
                      </>
                    )}
                  </Button>
                )}
              </CardContent>
            </Card>
          )}

          {product && product.status === 'ARCHIVED' && (
            <Card className="border-red-200 bg-red-50/50 dark:border-red-900 dark:bg-red-950/20">
              <CardHeader className="border-b border-red-200/60 dark:border-red-900/60">
                <CardTitle className="font-display text-lg text-red-700 dark:text-red-400 flex items-center gap-2">
                  <AlertTriangle className="size-4" />
                  Danger Zone
                </CardTitle>
                <CardDescription>
                  Permanently delete this product from the database. This action cannot be undone.
                </CardDescription>
              </CardHeader>
              <CardContent className="p-6">
                <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
                  <AlertDialogTrigger asChild>
                    <Button variant="destructive" disabled={deleting}>
                      {deleting ? (
                        <>
                          <Loader2 className="size-4 animate-spin" />
                          Deleting…
                        </>
                      ) : (
                        <>
                          <Trash2 className="size-4" />
                          Delete Permanently
                        </>
                      )}
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>Delete &quot;{product.name}&quot; permanently?</AlertDialogTitle>
                      <AlertDialogDescription>
                        This will permanently remove the product, its variants, and any
                        order item references. Existing orders keep their line-item snapshots.
                        This action cannot be undone.
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
                      <AlertDialogAction
                        onClick={handleDelete}
                        disabled={deleting}
                        className="bg-red-600 hover:bg-red-700 text-white"
                      >
                        {deleting ? 'Deleting…' : 'Delete permanently'}
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              </CardContent>
            </Card>
          )}
        </div>
      </div>
    </form>
  )
}
