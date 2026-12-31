'use client'

import { Fragment, useEffect, useMemo, useRef, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { Loader2, Save, Send, Check, X, Trash2, Plus, Search, Pin, Camera, Clock, CalendarClock, AlertTriangle, Ban, ListPlus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  saveSaleDraftAction,
  saveSaleItemsAction,
  submitSaleAction,
  publishSaleAction,
  sendBackSaleAction,
  endSaleAction,
  extendSaleAction,
  removeSaleItemAction,
  addItemsToSaleAction,
  deleteSaleAction,
  uploadSaleFlawPhotoAction,
} from '@/actions/sales'
import { formatNGN } from '@/lib/format'
import { checkSale, blockers } from '@/lib/deals/checks'
import { effectiveStatus } from '@/lib/deals/status'
import type { Sale, SaleProduct, Reason, DealSettings, Issue } from '@/lib/deals/types'

// ─── Types (serialised by the [id] page) ────────────────────────────────────

type ProductLite = {
  id: string
  name: string
  price: number
  priceLow: number
  priceHigh: number
  stock: number
  weightG: number | null
  imageUrl: string | null
  categoryName: string | null
}

type SaleItemView = {
  id: string
  productId: string
  pct: number | null
  reasonId: string | null
  note: string
  flawPhotoUrl: string | null
  isNew?: boolean
  product: ProductLite
}

type CatalogueProduct = ProductLite & { published: boolean }

type SaleEventView = {
  id: string
  text: string
  actor: { name: string | null; email: string } | null
  createdAt: string
}

type SaleView = {
  id: string
  name: string
  kind: 'CAMPAIGN' | 'CLEARANCE'
  status: string
  startsAt: string
  endsAt: string | null
  endedAt: string | null
  defaultPct: number
  home: boolean
  countdown: boolean
  allowFlawOnHome: boolean
  bundleSavingOnSale: boolean
  blockPromoCodes: boolean
  headline: string | null
  subheadline: string | null
  announcement: string | null
  sentBackNote: string | null
  revision: number
  pins: string[]
  items: SaleItemView[]
  events: SaleEventView[]
}

type DealReasonView = {
  id: string
  label: string
  type: 'INFO' | 'MINOR_FLAW' | 'FINAL_CLEARANCE'
  returnRule: string
}

type OtherSaleView = {
  id: string
  name: string
  kind: 'CAMPAIGN' | 'CLEARANCE'
  status: string
  startsAt: string | null
  endsAt: string | null
  endedAt: string | null
  productIds: string[]
}

type MyRole = 'OWNER' | 'MERCHANDISER' | 'FRONTDESK'

// ─── Flaw-photo compression (same tiers as the product form) ────────────────

const FLAW_INLINE_MAX = 200 * 1024
const FLAW_HARD_LIMIT = 25 * 1024 * 1024
const FLAW_TIERS = [
  { maxEdge: 1400, quality: 0.82 },
  { maxEdge: 1100, quality: 0.75 },
  { maxEdge: 900, quality: 0.68 },
]

async function compressFlawPhoto(file: File): Promise<File> {
  if (file.size <= FLAW_INLINE_MAX) return file
  if (file.type === 'image/gif') return file
  if (file.size > FLAW_HARD_LIMIT) {
    throw new Error(`Image is ${(file.size / (1024 * 1024)).toFixed(0)} MB — please pick a photo under 25 MB`)
  }
  const bitmap = typeof createImageBitmap === 'function'
    ? await createImageBitmap(file).catch(() => null)
    : null
  if (!bitmap) throw new Error('Could not process this photo in your browser.')
  const { width, height } = bitmap
  let smallest: Blob | null = null
  for (const tier of FLAW_TIERS) {
    const scale = Math.min(1, tier.maxEdge / Math.max(width, height))
    const cw = Math.max(1, Math.round(width * scale))
    const ch = Math.max(1, Math.round(height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = cw
    canvas.height = ch
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Could not process this photo (canvas unavailable)')
    ctx.drawImage(bitmap, 0, 0, cw, ch)
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', tier.quality))
    if (blob && (!smallest || blob.size < smallest.size)) smallest = blob
    if (smallest && smallest.size <= FLAW_INLINE_MAX * 0.95) break
  }
  bitmap.close?.()
  if (!smallest) throw new Error('Could not compress this photo.')
  return new File([smallest], file.name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' })
}

// ─── The editor ─────────────────────────────────────────────────────────────

export function SaleEditor({
  sale,
  catalogue,
  dealReasons,
  dealSettings,
  others,
  myRole,
}: {
  sale: SaleView
  catalogue: CatalogueProduct[]
  dealReasons: DealReasonView[]
  dealSettings: DealSettings
  others: OtherSaleView[]
  myRole: MyRole
}) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [tab, setTab] = useState<'details' | 'products' | 'review' | 'activity' | 'results'>('details')
  const [serverIssues, setServerIssues] = useState<Issue[] | null>(null)

  // Details fields
  const [name, setName] = useState(sale.name)
  const [kind, setKind] = useState(sale.kind)
  const [startsAt, setStartsAt] = useState(sale.startsAt.slice(0, 16))
  const [endsAt, setEndsAt] = useState(sale.endsAt?.slice(0, 16) ?? '')
  const [headline, setHeadline] = useState(sale.headline ?? '')
  const [subheadline, setSubheadline] = useState(sale.subheadline ?? '')
  const [announcement, setAnnouncement] = useState(sale.announcement ?? '')

  // Products
  const [items, setItems] = useState<SaleItemView[]>(sale.items)
  const [defaultPct, setDefaultPct] = useState(sale.defaultPct)
  const [pins, setPins] = useState<string[]>(sale.pins)
  const [pickerQuery, setPickerQuery] = useState('')
  const [pickerCategory, setPickerCategory] = useState('all')
  // How many picker rows are rendered. Starts at 40 (fast first paint of the
  // scroll box); "Show more" grows it by 40 and "Show all" uncaps it —
  // the client's staff need to SEE every matching product (e.g. all 99
  // polo shirts), not just the first 40. Reset when the filters change so a
  // fresh search starts snappy again.
  const [pickerLimit, setPickerLimit] = useState(40)
  useEffect(() => {
    setPickerLimit(40)
  }, [pickerQuery, pickerCategory])

  // Homepage & rules
  const [home, setHome] = useState(sale.home)
  const [countdown, setCountdown] = useState(sale.countdown)
  const [allowFlawOnHome, setAllowFlawOnHome] = useState(sale.allowFlawOnHome)
  const [bundleSavingOnSale, setBundleSavingOnSale] = useState(sale.bundleSavingOnSale)
  const [blockPromoCodes, setBlockPromoCodes] = useState(sale.blockPromoCodes)

  // Owner dialogs (send back / extend)
  const [sendBackNote, setSendBackNote] = useState('')
  const [extendTo, setExtendTo] = useState('')

  // Staged "add to live sale" items
  const [staged, setStaged] = useState<SaleItemView[]>([])
  const [flawBusyId, setFlawBusyId] = useState<string | null>(null)

  const isOwner = myRole === 'OWNER'
  const canEdit = (sale.status === 'DRAFT' || sale.status === 'PENDING') && myRole !== 'FRONTDESK'
  const eff = effectiveStatus(
    {
      ...sale,
      items: items.map((i) => ({ productId: i.productId, pct: i.pct, reasonId: i.reasonId, note: i.note, flawPhotoUrl: i.flawPhotoUrl })),
      pct: defaultPct,
      pins,
    } as unknown as Sale,
    new Date(),
  )
  const liveOrScheduled = eff === 'LIVE' || eff === 'SCHEDULED'

  const addedIds = useMemo(() => new Set([...items.map((i) => i.productId), ...staged.map((i) => i.productId)]), [items, staged])
  const pickerCategories = useMemo(() => {
    const names = new Set<string>()
    for (const p of catalogue) {
      if (p.categoryName) names.add(p.categoryName)
    }
    return [...names].sort((a, b) => a.localeCompare(b))
  }, [catalogue])
  /** Full match set behind the current filters — the Add-all action uses this
   * (the visible list below grows with Show more / Show all, the bulk add is
   * never capped). */
  const pickerMatches = useMemo(() => {
    const needle = pickerQuery.trim().toLowerCase()
    return catalogue
      .filter((p) => !addedIds.has(p.id))
      .filter((p) => pickerCategory === 'all' || p.categoryName === pickerCategory)
      .filter((p) => needle === '' || p.name.toLowerCase().includes(needle))
  }, [catalogue, pickerQuery, pickerCategory, addedIds])
  /** Same filters but IGNORING what's already in the sale — used by the
   * empty state so searching for a product you already added says
   * "already in this sale" instead of a bare "no match" (the client read
   * that as "new products can't be found"). */
  const pickerMatchesIncludingAdded = useMemo(() => {
    const needle = pickerQuery.trim().toLowerCase()
    return catalogue
      .filter((p) => pickerCategory === 'all' || p.categoryName === pickerCategory)
      .filter((p) => needle === '' || p.name.toLowerCase().includes(needle))
  }, [catalogue, pickerQuery, pickerCategory])
  const pickerResults = useMemo(() => pickerMatches.slice(0, pickerLimit), [pickerMatches, pickerLimit])

  /** Bulk add every product currently matching the picker filters — e.g.
   * category "Jeans" + empty search = all jeans in two clicks. */
  function addAllPickerResults() {
    if (pickerMatches.length === 0) return
    const target = canEdit ? 'draft' : 'staged'
    let added = 0
    for (const p of pickerMatches) {
      if (!addedIds.has(p.id)) {
        addFromCatalogue(p, target)
        added++
      }
    }
    if (added > 0) {
      toast.success(
        `Added ${added} product${added === 1 ? '' : 's'} to the ${target === 'draft' ? 'draft' : 'staging list'} — set their discounts below.`,
      )
      setPickerQuery('')
    }
  }

  // ── Live review (the client's mockup step 5): same pure logic the server runs ──
  const review = useMemo(() => {
    const saleLike: Sale = {
      id: sale.id,
      name,
      kind,
      status: sale.status as Sale['status'],
      startsAt: startsAt || null,
      endsAt: kind === 'CLEARANCE' ? null : endsAt || null,
      endedAt: sale.endedAt,
      pct: defaultPct,
      items: items.map((i) => ({
        productId: i.productId,
        pct: i.pct,
        reasonId: i.reasonId,
        note: i.note ?? '',
        flawPhotoUrl: i.flawPhotoUrl,
      })),
      home,
      pins,
      allowFlawOnHome,
      countdown,
      bundleSavingOnSale,
      blockPromoCodes,
      headline,
      strip: subheadline,
      announcement,
      createdBy: '',
      revision: sale.revision,
    }
    const productMap = new Map<string, SaleProduct>()
    for (const it of items) {
      const p = it.product
      if (!p) continue
      const prices = [p.priceLow || p.price, p.priceHigh || p.price]
      productMap.set(it.productId, {
        id: p.id,
        name: p.name,
        category: p.categoryName ?? '',
        sizes: ['One Size'],
        priceLow: Math.min(...prices),
        priceHigh: Math.max(...prices),
        ranges: [{ fromSize: 'One Size', toSize: 'One Size', price: p.price }],
        stock: p.stock,
        weightG: p.weightG,
      })
    }
    const reasons: Reason[] = dealReasons.map((r) => ({
      id: r.id,
      label: r.label,
      type: r.type === 'MINOR_FLAW' ? 'FLAW' : r.type === 'FINAL_CLEARANCE' ? 'FINAL' : 'INFO',
      active: true,
    }))
    const othersLike: Sale[] = others.map((o) => ({
      id: o.id,
      name: o.name,
      kind: o.kind,
      status: o.status as Sale['status'],
      startsAt: o.startsAt,
      endsAt: o.endsAt,
      endedAt: o.endedAt,
      pct: 0,
      items: o.productIds.map((productId) => ({ productId, pct: null, reasonId: null, note: '', flawPhotoUrl: null })),
      home: false,
      pins: [],
      allowFlawOnHome: false,
      countdown: false,
      bundleSavingOnSale: false,
      blockPromoCodes: false,
      headline: '',
      strip: '',
      announcement: '',
      createdBy: '',
      revision: 1,
    }))
    const issues = checkSale(saleLike, [...productMap.values()], reasons, othersLike, dealSettings, new Date())
    return { issues, bad: blockers(issues) }
  }, [sale, name, kind, startsAt, endsAt, defaultPct, items, home, pins, allowFlawOnHome, countdown, bundleSavingOnSale, blockPromoCodes, headline, subheadline, announcement, dealReasons, dealSettings, others])

  const allIssues = serverIssues ?? review.issues

  function runAction(fn: () => Promise<any>, successMsg: string, refresh = true) {
    startTransition(async () => {
      const r = await fn()
      if (r.ok) {
        toast.success(successMsg)
        setServerIssues(null)
        if (refresh) router.refresh()
      } else {
        toast.error(r.error)
        if (r.issues?.length) setServerIssues(r.issues as Issue[])
        else setServerIssues(null)
      }
    })
  }

  function saveDraft() {
    runAction(
      () =>
        saveSaleDraftAction({
          saleId: sale.id,
          revision: sale.revision,
          name,
          kind,
          startsAt,
          endsAt: kind === 'CLEARANCE' ? null : endsAt,
          headline,
          subheadline,
          announcement,
          home,
          countdown,
          allowFlawOnHome,
          bundleSavingOnSale,
          blockPromoCodes,
          pins,
          defaultPct,
        }),
      'Draft saved.',
      true,
    )
  }

  function saveItems() {
    runAction(
      () =>
        saveSaleItemsAction({
          saleId: sale.id,
          items: items.map((i) => ({
            productId: i.productId,
            pct: i.pct ?? undefined,
            reasonId: i.reasonId ?? undefined,
            reasonLabel: dealReasons.find((r) => r.id === i.reasonId)?.label ?? undefined,
            note: i.note ?? undefined,
            flawPhotoUrl: i.flawPhotoUrl ?? undefined,
          })),
        }),
      `${items.length} products saved.`,
      true,
    )
  }

  function submit() {
    runAction(() => submitSaleAction(sale.id), 'Sent for approval.')
  }

  function publish() {
    runAction(() => publishSaleAction(sale.id), 'Published.')
  }

  function sendBack() {
    runAction(() => sendBackSaleAction(sale.id, sendBackNote), 'Sent back to draft.', true)
    setSendBackNote('')
  }

  function endNow() {
    if (!confirm('End this sale now? Prices go back to normal immediately.')) return
    runAction(() => endSaleAction(sale.id), 'Sale ended.')
  }

  function extend() {
    runAction(() => extendSaleAction(sale.id, extendTo), 'End date extended.')
  }

  function removeItem(productId: string) {
    const it = items.find((i) => i.productId === productId)
    if (!confirm(`Remove ${it?.product.name ?? 'this product'} from the sale? Its price goes back to normal.`)) return
    runAction(() => removeSaleItemAction(sale.id, productId), 'Product removed — price back to normal.')
  }

  function addStaged() {
    if (!staged.length) return
    runAction(
      () =>
        addItemsToSaleAction({
          saleId: sale.id,
          newItems: staged.map((s) => ({
            productId: s.productId,
            pct: s.pct,
            reasonId: s.reasonId,
            note: s.note,
            flawPhotoUrl: s.flawPhotoUrl,
          })),
        }),
      `${staged.length} product${staged.length === 1 ? '' : 's'} added to the sale.`,
    )
    setStaged([])
  }

  function deleteCampaign() {
    if (!confirm('Delete this campaign? This cannot be undone.')) return
    startTransition(async () => {
      const r = await deleteSaleAction(sale.id)
      if (r.ok) {
        toast.success('Campaign deleted.')
        router.push('/admin/sales')
      } else toast.error(r.error)
    })
  }

  // ── Item helpers ──

  function updateItem(index: number, patch: Partial<SaleItemView>) {
    setItems((prev) => prev.map((it, i) => (i === index ? { ...it, ...patch } : it)))
  }

  function updateStaged(index: number, patch: Partial<SaleItemView>) {
    setStaged((prev) => prev.map((it, i) => (i === index ? { ...it, ...patch } : it)))
  }

  function togglePin(productId: string) {
    setPins((prev) => {
      if (prev.includes(productId)) return prev.filter((p) => p !== productId)
      if (prev.length >= 2) {
        toast.error('Pin at most 2 products — unpin one first.')
        return prev
      }
      return [...prev, productId]
    })
  }

  function addFromCatalogue(p: CatalogueProduct, target: 'draft' | 'staged') {
    const view: SaleItemView = {
      id: `new-${p.id}`,
      productId: p.id,
      pct: null,
      reasonId: null,
      note: '',
      flawPhotoUrl: null,
      isNew: true,
      product: {
        id: p.id, name: p.name, price: p.price, priceLow: p.priceLow, priceHigh: p.priceHigh,
        stock: p.stock, weightG: p.weightG, imageUrl: p.imageUrl, categoryName: p.categoryName,
      },
    }
    if (target === 'draft') setItems((prev) => [...prev, view])
    else setStaged((prev) => [...prev, view])
  }

  function calcSalePrice(price: number, pct: number | null): number {
    const p = pct ?? defaultPct
    const raw = price * (1 - p / 100)
    return Math.round(raw / dealSettings.roundTo) * dealSettings.roundTo
  }

  async function uploadFlawPhoto(index: number, file: File, target: 'draft' | 'staged') {
    try {
      setFlawBusyId(`${target}-${index}`)
      const compressed = await compressFlawPhoto(file)
      const r = await uploadSaleFlawPhotoAction(compressed)
      if (!r.ok) {
        toast.error(r.error)
        return
      }
      if (target === 'draft') updateItem(index, { flawPhotoUrl: r.url })
      else updateStaged(index, { flawPhotoUrl: r.url })
      toast.success('Flaw photo attached.')
    } catch (e: any) {
      toast.error(e?.message ?? 'Could not attach the photo.')
    } finally {
      setFlawBusyId(null)
    }
  }

  const reasonTypeOf = (reasonId: string | null) =>
    dealReasons.find((r) => r.id === reasonId)?.type

  // ── Render ──

  const STEP_LABELS: Record<number, string> = {
    1: 'Basics (name, dates, headline)',
    2: 'Products',
    3: 'Discounts & reasons',
    4: 'Homepage',
  }

  return (
    <div className="p-6 space-y-6">
      {/* Status header */}
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge className={STATUS_STYLES[eff] || 'bg-gray-100'}>{eff}</Badge>
        <Badge variant="outline">{sale.kind === 'CLEARANCE' ? 'Clearance' : 'Timed sale'}</Badge>
        {eff !== sale.status && (
          <span className="text-xs text-muted-foreground">
            (stored {sale.status.toLowerCase()} — the clock decides what is live)
          </span>
        )}
        <span className="text-xs text-muted-foreground">
          · revision {sale.revision}
          {myRole !== 'OWNER' && ` · you are ${myRole.toLowerCase()}`}
        </span>
      </div>

      {/* Tabs */}
      <div className="flex gap-2 border-b border-border overflow-x-auto">
        {[
          { key: 'details', label: 'Details & Settings' },
          { key: 'products', label: `Products (${items.length})` },
          { key: 'review', label: review.bad.length ? `Review (${review.bad.length}!)` : 'Review' },
          { key: 'activity', label: 'Activity Log' },
          { key: 'results', label: 'Results & Analytics' },
        ].map((t) => (
          <button
            key={t.key}
            onClick={() => setTab(t.key as any)}
            className={`px-4 py-2 text-sm whitespace-nowrap border-b-2 ${tab === t.key ? 'border-foreground font-medium' : 'border-transparent text-muted-foreground'}`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* Details tab */}
      {tab === 'details' && (
        <div className="space-y-4 max-w-2xl">
          <Card>
            <CardContent className="p-4 space-y-4">
              <div>
                <Label htmlFor="name">Campaign name</Label>
                <Input id="name" value={name} onChange={(e) => setName(e.target.value)} disabled={!canEdit} className="mt-1" />
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <Label htmlFor="start">Start date &amp; time</Label>
                  <Input id="start" type="datetime-local" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} disabled={!canEdit} className="mt-1" />
                </div>
                {kind === 'CAMPAIGN' && (
                  <div>
                    <Label htmlFor="end">End date &amp; time</Label>
                    <Input id="end" type="datetime-local" value={endsAt} onChange={(e) => setEndsAt(e.target.value)} disabled={!canEdit} className="mt-1" />
                  </div>
                )}
              </div>

              <div>
                <Label htmlFor="headline">Homepage headline (max 60)</Label>
                <Input id="headline" maxLength={60} value={headline} onChange={(e) => setHeadline(e.target.value)} disabled={!canEdit} className="mt-1" />
              </div>

              <div>
                <Label htmlFor="sub">Supporting headline (max 140)</Label>
                <Textarea id="sub" maxLength={140} value={subheadline} onChange={(e) => setSubheadline(e.target.value)} disabled={!canEdit} className="mt-1" rows={2} />
              </div>

              <div>
                <Label htmlFor="announce">Announcement bar (max 80)</Label>
                <Input id="announce" maxLength={80} value={announcement} onChange={(e) => setAnnouncement(e.target.value)} disabled={!canEdit} className="mt-1" />
              </div>

              <div>
                <Label htmlFor="pct">Default discount % ({dealSettings.minPercent}–{dealSettings.maxPercent}, above {dealSettings.ownerOnlyAbove}% owner-only)</Label>
                <Input id="pct" type="number" min={dealSettings.minPercent} max={dealSettings.maxPercent} value={defaultPct} onChange={(e) => setDefaultPct(Number(e.target.value))} disabled={!canEdit} className="mt-1" />
              </div>

              <div className="space-y-2 pt-2 border-t">
                <ToggleRow label="Show on homepage" checked={home} onChange={setHome} disabled={!canEdit} />
                <ToggleRow label="Enable countdown" checked={countdown} onChange={setCountdown} disabled={!canEdit} />
                <ToggleRow label="Allow flawed products on homepage" checked={allowFlawOnHome} onChange={setAllowFlawOnHome} disabled={!canEdit} />
                <ToggleRow label="Keep sale items in the bundle saving" checked={bundleSavingOnSale} onChange={setBundleSavingOnSale} disabled={!canEdit} />
                <ToggleRow label="Block promo codes on sale items" checked={blockPromoCodes} onChange={setBlockPromoCodes} disabled={!canEdit} />
              </div>

              {sale.sentBackNote && (
                <div className="rounded-md border-l-4 border-red-400 bg-red-50 p-3 text-sm">
                  <strong>Sent back by the owner:</strong> {sale.sentBackNote}
                </div>
              )}
            </CardContent>
          </Card>

          {canEdit && (
            <Button onClick={saveDraft} disabled={pending} variant="outline">
              {pending ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Save className="h-4 w-4 mr-2" />}
              Save Draft
            </Button>
          )}
        </div>
      )}

      {/* Products tab */}
      {tab === 'products' && (
        <div className="space-y-4">
          {/* Picker: draft/pending editing, or owner adding to a live/scheduled sale */}
          {(canEdit || (isOwner && liveOrScheduled)) && (
            <Card>
              <CardHeader className="border-b border-border">
                <CardTitle className="font-display text-lg">
                  {canEdit ? 'Add products' : 'Add products to the live sale'}
                </CardTitle>
              </CardHeader>
              <CardContent className="p-4 space-y-3">
                <div className="flex flex-col sm:flex-row gap-2">
                  <div className="relative flex-1">
                    <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 size-4 text-muted-foreground" />
                    <Input
                      value={pickerQuery}
                      onChange={(e) => setPickerQuery(e.target.value)}
                      placeholder="Search products by name…"
                      className="pl-8"
                    />
                  </div>
                  <Select value={pickerCategory} onValueChange={setPickerCategory}>
                    <SelectTrigger className="sm:w-52">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All categories</SelectItem>
                      {pickerCategories.map((c) => (
                        <SelectItem key={c} value={c}>{c}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={addAllPickerResults}
                    disabled={pickerMatches.length === 0}
                    className="shrink-0 self-start sm:self-auto"
                  >
                    <ListPlus className="size-4" />
                    Add all {pickerMatches.length} matching{pickerMatches.length > pickerResults.length ? ` (showing ${pickerResults.length})` : ''}
                  </Button>
                </div>
                <div className="max-h-72 overflow-y-auto rounded-md border divide-y">
                  {pickerResults.length === 0 ? (
                    <p className="text-sm text-muted-foreground p-4 text-center">
                      {pickerQuery.trim() === '' && pickerCategory === 'all'
                        ? 'No more products to add.'
                        : pickerMatchesIncludingAdded.length > 0
                          ? `All ${pickerMatchesIncludingAdded.length} matching product${pickerMatchesIncludingAdded.length === 1 ? '' : 's'} ${pickerMatchesIncludingAdded.length === 1 ? 'is' : 'are'} already in this sale — look for them in the list below.`
                          : 'No products match your filters.'}
                    </p>
                  ) : (
                    pickerResults.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => addFromCatalogue(p, canEdit ? 'draft' : 'staged')}
                        className="flex w-full items-center gap-3 p-2 text-left hover:bg-muted/50"
                      >
                        {p.imageUrl ? (
                          <img src={p.imageUrl} alt="" className="h-10 w-10 shrink-0 rounded object-cover" />
                        ) : (
                          <div className="h-10 w-10 shrink-0 rounded bg-muted" />
                        )}
                        <div className="flex-1 min-w-0">
                          <div className="text-sm font-medium truncate">{p.name}</div>
                          <div className="text-xs text-muted-foreground truncate">
                            {p.categoryName ?? 'Uncategorised'}
                            {p.stock > 0 ? ` · ${p.stock} in stock` : ' · sold out'}
                            {!p.weightG && ' · no delivery weight'}
                            {!p.published && ' · Draft'}
                          </div>
                        </div>
                        <div className="text-sm tabular-nums text-muted-foreground">{formatNGN(p.price)}</div>
                        <Plus className="size-4 shrink-0 text-muted-foreground" />
                      </button>
                    ))
                  )}
                  {pickerMatches.length > pickerResults.length && (
                    <div className="flex flex-wrap items-center justify-center gap-2 p-2.5 border-t bg-muted/30 text-xs text-muted-foreground">
                      <span className="tabular-nums">
                        Showing {pickerResults.length} of {pickerMatches.length}
                      </span>
                      <Button type="button" variant="outline" size="sm" onClick={() => setPickerLimit((n) => n + 40)}>
                        Show 40 more
                      </Button>
                      <Button type="button" variant="outline" size="sm" onClick={() => setPickerLimit(pickerMatches.length)}>
                        Show all {pickerMatches.length}
                      </Button>
                    </div>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">
                  {canEdit
                    ? 'Click a product to add it to the sale, then set its discount % and reason in the list below.'
                    : 'Staged products are checked (weight, reason, conflicts) and added all at once — only the owner can add to a live sale.'}
                </p>
              </CardContent>
            </Card>
          )}

          {/* Staged additions for live sales */}
          {isOwner && liveOrScheduled && staged.length > 0 && (
            <Card>
              <CardHeader className="border-b border-border">
                <CardTitle className="font-display text-lg">Staged for this live sale ({staged.length})</CardTitle>
              </CardHeader>
              <CardContent className="p-4">
                <ItemTable
                  items={staged}
                  dealReasons={dealReasons}
                  dealSettings={dealSettings}
                  defaultPct={defaultPct}
                  pins={[]}
                  pinsDisabled
                  editable
                  flawBusyId={flawBusyId}
                  reasonTypeOf={reasonTypeOf}
                  onPct={(i, pct) => updateStaged(i, { pct })}
                  onReason={(i, reasonId) => updateStaged(i, { reasonId })}
                  onNote={(i, note) => updateStaged(i, { note })}
                  onFlawPhoto={async (i, file) => uploadFlawPhoto(i, file, 'staged')}
                  onRemove={(i) => setStaged((prev) => prev.filter((_, x) => x !== i))}
                />
                <div className="mt-3 flex items-center gap-3">
                  <Button onClick={addStaged} disabled={pending}>
                    {pending ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Plus className="h-4 w-4 mr-2" />}
                    Add {staged.length} product{staged.length === 1 ? '' : 's'} to the live sale
                  </Button>
                  <Button variant="ghost" onClick={() => setStaged([])}>Clear</Button>
                </div>
              </CardContent>
            </Card>
          )}

          {/* Items table */}
          {items.length === 0 ? (
            <p className="text-sm text-muted-foreground py-8 text-center">
              No products in this sale yet{canEdit ? ' — search above and click a product to add it.' : '.'}
            </p>
          ) : (
            <ItemTable
              items={items}
              dealReasons={dealReasons}
              dealSettings={dealSettings}
              defaultPct={defaultPct}
              pins={pins}
              pinsDisabled={!canEdit}
              editable={canEdit}
              flawBusyId={flawBusyId}
              reasonTypeOf={reasonTypeOf}
              onPct={(i, pct) => updateItem(i, { pct })}
              onReason={(i, reasonId) => updateItem(i, { reasonId })}
              onNote={(i, note) => updateItem(i, { note })}
              onFlawPhoto={async (i, file) => uploadFlawPhoto(i, file, 'draft')}
              onRemove={canEdit ? (i) => setItems((prev) => prev.filter((_, x) => x !== i)) : undefined}
              onPin={canEdit ? (productId) => togglePin(productId) : undefined}
              removeButton={
                isOwner && liveOrScheduled
                  ? (i) => removeItem(items[i].productId)
                  : undefined
              }
            />
          )}

          {canEdit && items.length > 0 && (
            <div className="flex items-center gap-3">
              <Button onClick={saveItems} disabled={pending} variant="outline">
                {pending ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Save className="h-4 w-4 mr-2" />}
                Save Products
              </Button>
              {items.some((it) => it.isNew) && (
                <span className="text-xs text-amber-700">You have unsaved new products — press Save Products.</span>
              )}
            </div>
          )}
        </div>
      )}

      {/* Review tab — the client's mockup step 5 */}
      {tab === 'review' && (
        <div className="max-w-2xl space-y-4">
          <Card>
            <CardHeader className="border-b border-border">
              <CardTitle className="font-display text-lg">Review</CardTitle>
            </CardHeader>
            <CardContent className="p-4 space-y-4">
              {allIssues.length === 0 ? (
                <div className="flex items-start gap-2 rounded-md border border-green-200 bg-green-50 p-3 text-sm text-green-900">
                  <Check className="h-4 w-4 mt-0.5" />
                  <div>
                    All checks pass. {canEdit || (isOwner && (sale.status === 'DRAFT' || sale.status === 'PENDING'))
                      ? 'This sale can be sent for approval or published.'
                      : ''}
                  </div>
                </div>
              ) : (
                <>
                  {review.bad.length > 0 && (
                    <div className="rounded-md border-l-4 border-red-400 bg-red-50 p-3 text-sm text-red-900">
                      <strong>{review.bad.length} blocking problem{review.bad.length === 1 ? '' : 's'}</strong> must be fixed before this sale can be sent or published.
                    </div>
                  )}
                  {[1, 2, 3, 4].map((step) => {
                    const stepIssues = allIssues.filter((i) => i.step === step)
                    if (!stepIssues.length) return null
                    return (
                      <div key={step} className="space-y-2">
                        <h4 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{STEP_LABELS[step]}</h4>
                        {stepIssues.map((issue, i) => (
                          <div
                            key={i}
                            className={`flex items-start gap-2 rounded-md border p-2 text-sm ${
                              issue.level === 'BAD'
                                ? 'border-red-200 bg-red-50 text-red-900'
                                : 'border-amber-200 bg-amber-50 text-amber-900'
                            }`}
                          >
                            {issue.level === 'BAD' ? <Ban className="h-4 w-4 mt-0.5 shrink-0" /> : <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />}
                            <span>{issue.message}</span>
                          </div>
                        ))}
                      </div>
                    )
                  })}
                  {serverIssues && (
                    <p className="text-xs text-muted-foreground">
                      Showing the problems the server reported on your last action. They update as you edit.
                    </p>
                  )}
                </>
              )}
            </CardContent>
          </Card>
        </div>
      )}

      {/* Activity tab */}
      {tab === 'activity' && (
        <div className="space-y-2 max-w-2xl">
          {sale.events.length === 0 ? (
            <p className="text-sm text-muted-foreground py-8 text-center">No activity yet.</p>
          ) : (
            sale.events.map((e) => (
              <div key={e.id} className="flex gap-3 border-b last:border-0 py-2">
                <div className="text-xs text-muted-foreground whitespace-nowrap">
                  {new Date(e.createdAt).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' })}
                </div>
                <div className="text-sm flex-1">
                  {e.text}
                  {e.actor && <span className="text-xs text-muted-foreground"> — {e.actor.name || e.actor.email}</span>}
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* Results tab */}
      {tab === 'results' && (
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            View detailed campaign performance — units sold, revenue, per-product breakdown, stock levels, and the full activity log.
          </p>
          <a href={`/admin/sales/${sale.id}/results`}>
            <Button>Open Results Page →</Button>
          </a>
        </div>
      )}

      {/* ── Action bar (roles + status from the client's mockup) ── */}
      <div className="flex flex-col gap-3 pt-4 border-t">
        {/* Send back (owner, on PENDING) */}
        {sale.status === 'PENDING' && isOwner && (
          <div className="flex flex-col sm:flex-row sm:items-center gap-2">
            <Input
              value={sendBackNote}
              onChange={(e) => setSendBackNote(e.target.value)}
              placeholder="Note for the merchandiser — what to fix…"
              className="sm:max-w-md"
            />
            <Button onClick={sendBack} disabled={pending || sendBackNote.trim().length < 5} variant="outline">
              <Send className="h-4 w-4 mr-2 rotate-180" />
              Send back
            </Button>
          </div>
        )}

        {/* Extend (owner, on LIVE timed sale) */}
        {eff === 'LIVE' && kind === 'CAMPAIGN' && isOwner && sale.endsAt && (
          <div className="flex flex-col sm:flex-row sm:items-center gap-2">
            <Input
              type="datetime-local"
              value={extendTo}
              onChange={(e) => setExtendTo(e.target.value)}
              className="sm:max-xs"
            />
            <Button onClick={extend} disabled={pending || !extendTo} variant="outline">
              <CalendarClock className="h-4 w-4 mr-2" />
              Extend end date
            </Button>
            <span className="text-xs text-muted-foreground flex items-center gap-1">
              <Clock className="h-3 w-3" /> ends {new Date(sale.endsAt).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' })}
            </span>
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          {canEdit && (
            <Button onClick={submit} disabled={pending || review.bad.length > 0}>
              {pending ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Send className="h-4 w-4 mr-2" />}
              Submit for Approval
            </Button>
          )}
          {isOwner && (sale.status === 'DRAFT' || sale.status === 'PENDING') && (
            <Button onClick={publish} disabled={pending || review.bad.length > 0}>
              {pending ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Check className="h-4 w-4 mr-2" />}
              {sale.status === 'PENDING' ? 'Approve & Publish' : 'Publish'}
            </Button>
          )}
          {(eff === 'LIVE' || eff === 'SCHEDULED') && isOwner && (
            <Button onClick={endNow} disabled={pending} variant="destructive">
              <X className="h-4 w-4 mr-2" />
              {eff === 'SCHEDULED' ? 'Cancel Scheduled Sale' : 'End Sale Now'}
            </Button>
          )}
          {(sale.status === 'DRAFT' || sale.status === 'ENDED') && myRole !== 'FRONTDESK' && (
            <Button onClick={deleteCampaign} disabled={pending} variant="ghost" className="text-red-600">
              <Trash2 className="h-4 w-4 mr-2" />
              {sale.status === 'ENDED' ? 'Delete Ended Sale' : 'Delete Draft'}
            </Button>
          )}
        </div>

        {review.bad.length > 0 && (canEdit || (isOwner && (sale.status === 'DRAFT' || sale.status === 'PENDING'))) && (
          <div className="rounded-md border-l-4 border-red-400 bg-red-50 p-3 text-sm">
            <strong>Cannot send or publish yet:</strong>
            <ul className="mt-1 list-disc list-inside">
              {review.bad.map((b, i) => <li key={i}>{b.message}</li>)}
            </ul>
          </div>
        )}
      </div>
    </div>
  )
}

// ─── Sub-components ──────────────────────────────────────────────────────────

const STATUS_STYLES: Record<string, string> = {
  DRAFT: 'bg-gray-100 text-gray-700',
  PENDING: 'bg-amber-100 text-amber-800',
  SCHEDULED: 'bg-blue-100 text-blue-800',
  LIVE: 'bg-green-100 text-green-800',
  ENDED: 'bg-stone-200 text-stone-600',
}

function ToggleRow({ label, checked, onChange, disabled }: { label: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <div className="flex items-center justify-between">
      <Label>{label}</Label>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} disabled={disabled} />
    </div>
  )
}

function ItemTable({
  items,
  dealReasons,
  dealSettings,
  defaultPct,
  pins,
  pinsDisabled,
  editable,
  flawBusyId,
  reasonTypeOf,
  onPct,
  onReason,
  onNote,
  onFlawPhoto,
  onRemove,
  onPin,
  removeButton,
}: {
  items: SaleItemView[]
  dealReasons: DealReasonView[]
  dealSettings: DealSettings
  defaultPct: number
  pins: string[]
  pinsDisabled: boolean
  editable: boolean
  flawBusyId: string | null
  reasonTypeOf: (reasonId: string | null) => string | undefined
  onPct: (index: number, pct: number) => void
  onReason: (index: number, reasonId: string) => void
  onNote: (index: number, note: string) => void
  onFlawPhoto: (index: number, file: File) => void
  onRemove?: (index: number) => void
  onPin?: (productId: string) => void
  removeButton?: (index: number) => void
}) {
  return (
    <div className="rounded-md border overflow-x-auto">
      <table className="w-full text-sm min-w-[720px]">
        <thead className="text-xs uppercase text-muted-foreground border-b bg-muted/30">
          <tr>
            <th className="text-left p-3">Product</th>
            <th className="text-right p-3">Normal</th>
            <th className="text-right p-3">Disc %</th>
            <th className="text-right p-3">Sale Price</th>
            <th className="text-left p-3">Reason</th>
            <th className="text-center p-3">Pin</th>
            <th className="p-3"></th>
          </tr>
        </thead>
        <tbody>
          {items.map((it, i) => {
            const sp = calcPct(it.product.price, it.pct ?? defaultPct, dealSettings.roundTo)
            const isFlaw = reasonTypeOf(it.reasonId) === 'MINOR_FLAW'
            return (
              <Fragment key={it.productId}>
                <tr className="border-b last:border-0">
                  <td className="p-3">
                    <div className="flex items-center gap-2">
                      {it.product.imageUrl ? (
                        <img src={it.product.imageUrl} alt={it.product.name} className="h-10 w-10 rounded object-cover" />
                      ) : (
                        <div className="h-10 w-10 rounded bg-muted" />
                      )}
                      <span className="font-medium">{it.product.name}</span>
                      {it.isNew && (
                        <Badge variant="outline" className="bg-amber-50 text-amber-800 border-amber-200 text-[10px]">
                          unsaved
                        </Badge>
                      )}
                      {it.product.stock <= 0 && (
                        <Badge variant="outline" className="bg-stone-100 text-stone-600 text-[10px]">sold out</Badge>
                      )}
                      {!it.product.weightG && (
                        <Badge variant="outline" className="bg-red-50 text-red-700 border-red-200 text-[10px]">no weight</Badge>
                      )}
                    </div>
                  </td>
                  <td className="p-3 text-right tabular-nums">{formatNGN(it.product.price)}</td>
                  <td className="p-3 text-right">
                    <input
                      type="number"
                      min={dealSettings.minPercent}
                      max={dealSettings.maxPercent}
                      value={it.pct ?? defaultPct}
                      onChange={(e) => onPct(i, Number(e.target.value))}
                      disabled={!editable}
                      className="w-16 rounded border px-2 py-1 text-right"
                    />
                  </td>
                  <td className="p-3 text-right tabular-nums font-medium">{formatNGN(sp)}</td>
                  <td className="p-3">
                    <select
                      value={it.reasonId ?? ''}
                      onChange={(e) => onReason(i, e.target.value)}
                      disabled={!editable}
                      className="rounded border px-2 py-1 text-xs"
                    >
                      <option value="">Select reason</option>
                      {dealReasons.map((r) => (
                        <option key={r.id} value={r.id}>{r.label}</option>
                      ))}
                    </select>
                  </td>
                  <td className="p-3 text-center">
                    <button
                      type="button"
                      onClick={() => onPin?.(it.productId)}
                      disabled={pinsDisabled || !onPin}
                      title={pins.includes(it.productId) ? 'Pinned to the homepage band' : 'Pin to the homepage band'}
                      className={`inline-flex rounded p-1.5 ${pins.includes(it.productId) ? 'text-amber-600 bg-amber-50' : 'text-muted-foreground hover:bg-muted'} disabled:opacity-40`}
                    >
                      <Pin className={`h-4 w-4 ${pins.includes(it.productId) ? 'fill-amber-400' : ''}`} />
                    </button>
                  </td>
                  <td className="p-3">
                    <div className="flex items-center gap-1 justify-end">
                      {removeButton && (
                        <Button size="sm" variant="destructive" onClick={() => removeButton(i)} title="Remove from live sale">
                          <X className="h-4 w-4" />
                        </Button>
                      )}
                      {onRemove && editable && (
                        <Button size="sm" variant="ghost" onClick={() => onRemove(i)} title="Remove from list">
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      )}
                    </div>
                  </td>
                </tr>
                {isFlaw && (
                  <tr className="border-b last:border-0 bg-amber-50/40">
                    <td colSpan={7} className="p-3">
                      <div className="grid gap-2 sm:grid-cols-2">
                        <div>
                          <Label className="text-xs">Flaw note (at least a short sentence)</Label>
                          <Textarea
                            value={it.note ?? ''}
                            onChange={(e) => onNote(i, e.target.value)}
                            disabled={!editable}
                            rows={2}
                            className="mt-1 text-sm"
                            placeholder="Describe the flaw, e.g. 'Small mark near the left hem…'"
                          />
                          {(it.note ?? '').trim().length > 0 && (it.note ?? '').trim().length < 15 && (
                            <p className="text-xs text-red-600 mt-1">Note is too short — at least 15 characters.</p>
                          )}
                        </div>
                        <div>
                          <Label className="text-xs">Flaw photo (required)</Label>
                          <div className="mt-1 flex items-center gap-3">
                            {it.flawPhotoUrl ? (
                              <img src={it.flawPhotoUrl} alt="Flaw" className="h-14 w-14 rounded border object-cover" />
                            ) : (
                              <div className="h-14 w-14 rounded border border-dashed flex items-center justify-center text-muted-foreground">
                                <Camera className="h-5 w-5" />
                              </div>
                            )}
                            <label className="cursor-pointer">
                              <input
                                type="file"
                                accept="image/jpeg,image/png,image/webp,image/gif"
                                className="hidden"
                                onChange={(e) => {
                                  const f = e.target.files?.[0]
                                  if (f) onFlawPhoto(i, f)
                                  e.currentTarget.value = ''
                                }}
                              />
                              <span className="inline-flex items-center rounded-md border px-3 py-1.5 text-xs hover:bg-muted">
                                {flawBusyId === `draft-${i}` || flawBusyId === `staged-${i}` ? (
                                  <Loader2 className="h-3 w-3 mr-1.5 animate-spin" />
                                ) : (
                                  <Camera className="h-3 w-3 mr-1.5" />
                                )}
                                {it.flawPhotoUrl ? 'Replace photo' : 'Attach photo'}
                              </span>
                            </label>
                            {!it.flawPhotoUrl && <span className="text-xs text-red-600">A photo of the flaw is required.</span>}
                          </div>
                        </div>
                      </div>
                    </td>
                  </tr>
                )}
              </Fragment>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function calcPct(price: number, pct: number, roundTo: number): number {
  const raw = price * (1 - pct / 100)
  return Math.round(raw / roundTo) * roundTo
}
