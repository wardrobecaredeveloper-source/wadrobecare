import { verifyEmailAction } from '@/actions/store'
import { Navbar } from '@/components/layout/navbar'
import { Footer } from '@/components/layout/footer'
import Link from 'next/link'
import { Suspense } from 'react'
import { ResendFormClient } from './resend-form-client'

export const dynamic = 'force-dynamic'

type SearchParams = Promise<{ token?: string }>

export default async function VerifyPage({ searchParams }: { searchParams: SearchParams }) {
  const sp = await searchParams
  const token = typeof sp.token === 'string' ? sp.token : ''

  // If a token is present, try to verify immediately.
  // If no token: show the "request a new verification email" form.
  let verifyResult: { ok: boolean; error?: string } | null = null
  if (token) {
    verifyResult = await verifyEmailAction(token)
  }

  return (
    <>
      <Navbar />
      <main className="mx-auto max-w-md px-6 py-16 md:py-24">
        {verifyResult ? (
          // Verification result (token was in URL)
          verifyResult.ok ? (
            <div className="text-center">
              <div className="mx-auto mb-6 flex h-12 w-12 items-center justify-center rounded-full bg-emerald-100 text-emerald-700">
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="20 6 9 17 4 12" />
                </svg>
              </div>
              <h1 className="font-display text-3xl tracking-tight mb-3">Email verified</h1>
              <p className="text-sm text-muted-foreground mb-8 max-w-sm mx-auto">
                Your email address has been confirmed and your Wardrobecare account is fully active.
                You can now sign in and start shopping.
              </p>
              <Link
                href="/account/login"
                className="inline-flex items-center justify-center rounded-md bg-foreground text-background px-8 py-3 text-sm font-medium hover:opacity-90"
              >
                Sign in
              </Link>
            </div>
          ) : (
            <div className="text-center">
              <div className="mx-auto mb-6 flex h-12 w-12 items-center justify-center rounded-full bg-red-100 text-red-700">
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </div>
              <h1 className="font-display text-3xl tracking-tight mb-3">Verification failed</h1>
              <p className="text-sm text-muted-foreground mb-8 max-w-sm mx-auto">
                {verifyResult.error || 'This verification link is invalid.'}
              </p>
              <Suspense fallback={<div className="text-sm text-muted-foreground">Loading…</div>}>
                <ResendFormClient />
              </Suspense>
            </div>
          )
        ) : (
          // No token — show the "verify your email" landing + resend form
          <div className="text-center">
            <div className="mx-auto mb-6 flex h-12 w-12 items-center justify-center rounded-full bg-secondary text-foreground">
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z" />
                <polyline points="22,6 12,13 2,6" />
              </svg>
            </div>
            <h1 className="font-display text-3xl tracking-tight mb-3">Verify your email</h1>
            <p className="text-sm text-muted-foreground mb-8 max-w-sm mx-auto">
              We sent a verification link to your email when you registered. Click the link in that email to confirm your address.
              Didn&apos;t receive it? Enter your email below and we&apos;ll send another.
            </p>
            <Suspense fallback={<div className="text-sm text-muted-foreground">Loading…</div>}>
              <ResendFormClient />
            </Suspense>
            <p className="mt-8 text-xs text-muted-foreground">
              Already verified?{' '}
              <Link href="/account/login" className="text-foreground hover:underline font-medium">
                Sign in
              </Link>
            </p>
          </div>
        )}
      </main>
      <Footer />
    </>
  )
}
