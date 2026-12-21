import Link from 'next/link'
import { requireSuperAdmin } from '@/lib/permissions'
import { getMyPermissionCodes } from '@/lib/permissions'
import { AdminLayout } from '@/components/admin/admin-layout'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { getAllTemplates } from '@/lib/seo'
import { query, queryOne, num } from '@/lib/db-pg'
import { SERVICES } from '@/lib/services-data'
import { TemplatesManager } from './templates-manager'

export const dynamic = 'force-dynamic'

export const metadata = {
  title: 'Auto Templates · SEO Manager',
  robots: { index: false, follow: false },
}

export default async function SeoTemplatesPage() {
  await requireSuperAdmin()
  const perms = await getMyPermissionCodes()
  const templates = await getAllTemplates()

  // Count empty fields across the catalogue — for the "Apply to all empty fields" pre-count.
  // Done with SQL COUNT(FILTER …) aggregates: one tiny result row instead of
  // pulling every product/category row in full (the old SELECT * here was one
  // of the biggest DB-egress hits on the admin side). Wrapped in try/catch
  // because the new SEO columns may not exist yet if the migration hasn't
  // been applied — the fallback counts only the pre-existing fields.
  let emptyCount = 0

  // Categories — count empty fields in SQL
  try {
    const c = await queryOne<any>(`
      SELECT
        COUNT(*) FILTER (WHERE "seoTitle" IS NULL OR "seoTitle" = '') AS "titleEmpty",
        COUNT(*) FILTER (WHERE "seoDescription" IS NULL OR "seoDescription" = '') AS "descEmpty",
        COUNT(*) FILTER (WHERE "seoH1" IS NULL OR "seoH1" = '') AS "h1Empty",
        COUNT(*) FILTER (WHERE "seoIntroText" IS NULL OR "seoIntroText" = '') AS "introEmpty"
      FROM "Category"`)
    emptyCount += num(c?.titleEmpty) + num(c?.descEmpty) + num(c?.h1Empty) + num(c?.introEmpty)
  } catch {
    // Migration not applied — count only pre-existing fields
    const c = await queryOne<any>(`
      SELECT
        COUNT(*) FILTER (WHERE "seoTitle" IS NULL OR "seoTitle" = '') AS "titleEmpty",
        COUNT(*) FILTER (WHERE "seoDescription" IS NULL OR "seoDescription" = '') AS "descEmpty"
      FROM "Category"`)
    emptyCount += num(c?.titleEmpty) + num(c?.descEmpty)
  }

  // Products — count empty fields in SQL. The "first image alt text" check
  // uses a LATERAL join so no image rows travel back to the Worker either.
  try {
    const p = await queryOne<any>(`
      SELECT
        COUNT(*) FILTER (WHERE "seoTitle" IS NULL OR "seoTitle" = '') AS "titleEmpty",
        COUNT(*) FILTER (WHERE "seoDescription" IS NULL OR "seoDescription" = '') AS "descEmpty",
        COUNT(*) FILTER (WHERE "seoH1" IS NULL OR "seoH1" = '') AS "h1Empty",
        COUNT(*) FILTER (WHERE img."altText" IS NULL OR img."altText" = '') AS "altEmpty"
      FROM "Product" pr
      LEFT JOIN LATERAL (
        SELECT "altText" FROM "ProductImage" pi
        WHERE pi."productId" = pr.id
        ORDER BY pi.position ASC LIMIT 1
      ) img ON true`)
    emptyCount += num(p?.titleEmpty) + num(p?.descEmpty) + num(p?.h1Empty) + num(p?.altEmpty)
  } catch {
    // Migration not applied — count only pre-existing fields
    const p = await queryOne<any>(`
      SELECT
        COUNT(*) FILTER (WHERE "seoTitle" IS NULL OR "seoTitle" = '') AS "titleEmpty",
        COUNT(*) FILTER (WHERE "seoDescription" IS NULL OR "seoDescription" = '') AS "descEmpty",
        COUNT(*) FILTER (WHERE img."altText" IS NULL OR img."altText" = '') AS "altEmpty"
      FROM "Product" pr
      LEFT JOIN LATERAL (
        SELECT "altText" FROM "ProductImage" pi
        WHERE pi."productId" = pr.id
        ORDER BY pi.position ASC LIMIT 1
      ) img ON true`)
    emptyCount += num(p?.titleEmpty) + num(p?.descEmpty) + num(p?.altEmpty)
  }

  // Overrides — try, fall back to empty list if table doesn't exist
  let overrides: any[] = []
  try {
    overrides = await query('SELECT * FROM "SeoOverride"')
  } catch {
    overrides = []
  }

  // Services and pages — count missing fields across all known routes
  const serviceRoutes = SERVICES.map((s) => `/services/${s.slug}`)
  const { STATIC_PAGES } = await import('@/lib/seo')
  const pageRoutes = STATIC_PAGES.map((p) => p.route)
  for (const route of [...serviceRoutes, ...pageRoutes]) {
    const ov = overrides.find((o) => o.route === route)
    if (!ov?.seoTitle) emptyCount++
    if (!ov?.seoDescription) emptyCount++
    if (!ov?.h1) emptyCount++
    if (!ov?.introText) emptyCount++
  }

  return (
    <AdminLayout
      title="Auto Templates"
      description="Patterns used to fill empty SEO fields so no page is left blank"
      permissions={perms}
    >
      <div className="flex flex-col gap-4">
        <nav className="flex flex-wrap gap-2 text-sm">
          <Link href="/admin/seo"><Button variant="ghost" size="sm">Overview</Button></Link>
          <Link href="/admin/seo/pages"><Button variant="ghost" size="sm">All pages</Button></Link>
          <Link href="/admin/seo/templates"><Button variant="secondary" size="sm">Auto templates</Button></Link>
          <Link href="/admin/seo/redirects"><Button variant="ghost" size="sm">Redirects</Button></Link>
          <Link href="/admin/seo/sitemap"><Button variant="ghost" size="sm">Sitemap &amp; robots</Button></Link>
          <Link href="/admin/seo/notes"><Button variant="ghost" size="sm">Developer notes</Button></Link>
        </nav>

        <Card>
          <CardContent className="p-4">
            <p className="text-sm text-muted-foreground">
              Templates are stored in the database and persist across deployments. They are applied as defaults — never overwriting existing SEO content.
            </p>
          </CardContent>
        </Card>

        <TemplatesManager initialTemplates={templates} emptyCount={emptyCount} />
      </div>
    </AdminLayout>
  )
}
