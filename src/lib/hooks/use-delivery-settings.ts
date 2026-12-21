'use client'

import { useEffect, useState } from 'react'

/**
 * Delivery settings shared by cart drawer / cart page / checkout so the fee
 * the customer SEES matches the fee the server CHARGES.
 *
 * Before this, all three used calculateDeliveryFee()'s hardcoded fallback
 * (₦2,500) while createOrder billed the AdminSettings value (₦5,000) —
 * the customer saw one total and the order said another.
 *
 * Module-level cache: one fetch per browser session, not per component
 * (keeps the Neon egress budget happy).
 */

export type DeliverySettings = {
  fee: number
  threshold: number
}

const FALLBACK: DeliverySettings = { fee: 2500, threshold: 500000 }

let cache: DeliverySettings | null = null
let inflight: Promise<DeliverySettings> | null = null

function load(): Promise<DeliverySettings> {
  if (cache) return Promise.resolve(cache)
  if (!inflight) {
    inflight = fetch('/api/settings')
      .then((r) => r.json())
      .then((d: any) => {
        cache = {
          fee: Number(d?.defaultDeliveryFee) || FALLBACK.fee,
          threshold: Number(d?.freeDeliveryThreshold) || FALLBACK.threshold,
        }
        return cache
      })
      .catch(() => {
        cache = FALLBACK
        return cache
      })
  }
  return inflight
}

export function useDeliverySettings(): DeliverySettings {
  const [s, setS] = useState<DeliverySettings | null>(cache)
  useEffect(() => {
    let alive = true
    load().then((v) => alive && setS(v))
    return () => {
      alive = false
    }
  }, [])
  return s ?? FALLBACK
}
