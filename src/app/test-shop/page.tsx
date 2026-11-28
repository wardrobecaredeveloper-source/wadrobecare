import { getProducts, getCategories } from '@/lib/queries'

export const dynamic = 'force-dynamic'

export default async function TestShopPage() {
  const [products, categories] = await Promise.all([
    getProducts({ limit: 24 }),
    getCategories(),
  ])
  return (
    <div>
      <h1>Test Shop</h1>
      <p>Products: {products.length}</p>
      <p>Categories: {categories.length}</p>
      <ul>
        {products.slice(0, 5).map(p => (
          <li key={p.id}>{p.name} — {p.price}</li>
        ))}
      </ul>
    </div>
  )
}
