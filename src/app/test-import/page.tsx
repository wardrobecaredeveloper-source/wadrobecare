import { getProducts } from '@/lib/queries'
export const dynamic = 'force-dynamic'
export default function TestImportPage() {
  return <div><h1>Import Test</h1><p>getProducts type: {typeof getProducts}</p></div>
}
