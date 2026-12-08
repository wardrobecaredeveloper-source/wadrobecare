'use client'

import { useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { resendVerificationEmailAction } from '@/actions/store'
import { toast } from 'sonner'

export function ResendFormClient() {
  const sp = useSearchParams()
  const defaultEmail = sp.get('email') ?? ''
  const [email, setEmail] = useState(defaultEmail)
  const [loading, setLoading] = useState(false)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!email) {
      toast.error('Please enter your email.')
      return
    }
    setLoading(true)
    try {
      const r = await resendVerificationEmailAction(email)
      if (r.ok) {
        toast.success('Verification email sent — check your inbox.')
      } else {
        toast.error(r.error ?? 'Could not send email.')
      }
    } catch (e: any) {
      toast.error(e?.message ?? 'Something went wrong.')
    } finally {
      setLoading(false)
    }
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-3 text-left">
      <label htmlFor="email" className="text-xs uppercase tracking-[0.15em] text-muted-foreground">
        Email address
      </label>
      <input
        id="email"
        type="email"
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        placeholder="you@example.com"
        required
        disabled={loading}
        className="h-11 rounded-md border border-border bg-background px-3 text-sm"
      />
      <button
        type="submit"
        disabled={loading}
        className="h-11 rounded-md bg-foreground text-background text-sm font-medium hover:opacity-90 disabled:opacity-50"
      >
        {loading ? 'Sending…' : 'Send verification email'}
      </button>
    </form>
  )
}
