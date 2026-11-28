import type { Metadata } from 'next'
import { CategoryHubPage, hubMetadata } from '@/components/shop/category-hub'

export const metadata: Metadata = hubMetadata('fragrance-grooming')
export const revalidate = 60

export default function FragranceGroomingPage() {
  return <CategoryHubPage route="fragrance-grooming" />
}
