'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import { Search, Heart, User, ShoppingBag, Menu, ChevronDown } from 'lucide-react'
import { useUIStore } from '@/lib/stores/ui-store'
import { useCartStore } from '@/lib/stores/cart-store'
import { useWishlistStore } from '@/lib/stores/wishlist-store'
import { cn } from '@/lib/utils'
import { useSession } from 'next-auth/react'
import { SERVICE_GROUPS } from '@/lib/services-data'
import { NAV_ITEMS } from '@/lib/nav-data'

/**
 * Responsive structure (measured, not guessed):
 *  - ≥ 1280px (xl): full desktop row — Services pill + retail links + Sale.
 *    The row is tuned to fit at exactly 1280 (tightened padding/tracking);
 *    panels of right-edge items are right-aligned so they never clip.
 *  - 1024–1279px (lg): the row physically cannot fit without pushing the
 *    search/wishlist/cart icons off-screen, so the hamburger menu takes
 *    over — same as tablets. This fixes the "icons unreachable at ~1024-1365"
 *    overflow bug.
 *  - ≤ 400px: smaller logo + tighter icon padding so nothing overflows 320px.
 */

export function Navbar() {
  const pathname = usePathname()
  const [scrolled, setScrolled] = useState(false)
  const [openKey, setOpenKey] = useState<string | null>(null)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const setSearchOpen = useUIStore((s) => s.setSearchOpen)
  const setCartOpen = useUIStore((s) => s.setCartOpen)
  const setWishlistOpen = useUIStore((s) => s.setWishlistOpen)
  const setMobileMenuOpen = useUIStore((s) => s.setMobileMenuOpen)
  const cartCount = useCartStore((s) => s.lines.reduce((n, l) => n + l.quantity, 0))
  const wishlistCount = useWishlistStore((s) => s.lines.length)
  const { data: session } = useSession()

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 20)
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])

  // Close dropdown menus when the route changes — React 19 "adjust state
  // during render" pattern (avoids setState-in-effect lint error).
  const [prevPath, setPrevPath] = useState(pathname)
  if (pathname !== prevPath) {
    setPrevPath(pathname)
    if (openKey !== null) setOpenKey(null)
  }

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (closeTimer.current) clearTimeout(closeTimer.current)
        setOpenKey(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const openMenu = (key: string) => {
    if (closeTimer.current) clearTimeout(closeTimer.current)
    closeTimer.current = null
    setOpenKey(key)
  }

  const scheduleClose = () => {
    if (closeTimer.current) clearTimeout(closeTimer.current)
    closeTimer.current = setTimeout(() => setOpenKey(null), 160)
  }

  const closeNow = () => {
    if (closeTimer.current) clearTimeout(closeTimer.current)
    closeTimer.current = null
    setOpenKey(null)
  }

  if (pathname?.startsWith('/admin')) return null

  const onServicesPage = pathname === '/services' || pathname?.startsWith('/services/')

  return (
    <>
      <header
        className={cn(
          'fixed top-0 left-0 right-0 z-40 transition-all duration-500 bg-background',
          scrolled
            ? 'border-b border-foreground/10 shadow-[0_1px_0_rgba(18,17,16,0.02)]'
            : 'border-b border-transparent',
        )}
      >
        <div className="border-b border-foreground/10 overflow-hidden">
          <div className="container-editorial">
            <div className="flex items-center justify-center h-9 text-[9px] md:text-[10px] uppercase tracking-[0.06em] md:tracking-[0.22em] text-foreground/70 whitespace-nowrap overflow-hidden">
              <span className="truncate max-w-full min-w-0">
                <span className="sm:hidden">Book a consultation</span>
                <span className="hidden sm:inline">Book a wardrobe consultation this week</span>
                <span className="mx-2 md:mx-2.5 text-foreground/30" aria-hidden>·</span>
                Personal shopping via WhatsApp
                <span className="hidden xl:inline text-foreground/40">
                  <span className="mx-2.5 text-foreground/30" aria-hidden>·</span>
                  Complimentary delivery over ₦500,000
                </span>
              </span>
            </div>
          </div>
        </div>

        <div className="container-editorial">
          <div className={cn(
            'flex items-center justify-between gap-3 sm:gap-6 transition-all duration-300',
            scrolled ? 'h-14' : 'h-16 md:h-[72px]',
          )}>
            <button
              onClick={() => setMobileMenuOpen(true)}
              className="xl:hidden p-1.5 -ml-1.5 text-foreground"
              aria-label="Open menu"
            >
              <Menu className="h-5 w-5" strokeWidth={1.5} />
            </button>

            <Link
              href="/"
              className="flex-shrink-0 font-display text-[1.15rem] sm:text-[1.35rem] md:text-[1.5rem] xl:text-2xl leading-none tracking-[0.01em]"
              style={{ fontWeight: 500 }}
            >
              Wardrobecare
            </Link>

            <nav className="hidden xl:flex items-center gap-0.5 2xl:gap-1.5">
              <div
                className="relative"
                onMouseEnter={() => openMenu('services')}
                onMouseLeave={scheduleClose}
                onFocus={() => openMenu('services')}
                onBlur={scheduleClose}
              >
                <Link
                  href="/services"
                  aria-expanded={openKey === 'services'}
                  aria-haspopup="true"
                  className={cn(
                    'flex items-center gap-1.5 text-[11px] uppercase tracking-[0.14em] px-3 2xl:px-4 py-2 rounded-full transition-all duration-300',
                    'bg-foreground text-background hover:bg-foreground/85',
                    onServicesPage && 'ring-1 ring-foreground/30',
                  )}
                >
                  Services
                  <ChevronDown
                    className={cn('h-3 w-3 transition-transform duration-200', openKey === 'services' && 'rotate-180')}
                    strokeWidth={2}
                  />
                </Link>

                {openKey === 'services' && (
                  <div className="absolute top-full left-0 pt-3 z-50">
                    <div className="w-[640px] bg-background border border-foreground/12 shadow-[0_24px_60px_-24px_rgba(18,17,16,0.25)]">
                      <div className="p-7">
                        <div className="grid grid-cols-3 gap-7">
                          {SERVICE_GROUPS.map((group) => (
                            <div key={group.label}>
                              <p className="eyebrow text-foreground/50 mb-4 pb-2.5 border-b border-foreground/10">{group.label}</p>
                              <ul className="space-y-3.5">
                                {group.services.map((service) => (
                                  <li key={service.slug}>
                                    <Link href={`/services/${service.slug}`} className="group block" onClick={closeNow}>
                                      <div className="flex items-baseline gap-2">
                                        <span className="text-[10px] text-foreground/40 tabular-nums">{service.number}</span>
                                        <span className="text-sm text-foreground group-hover:text-foreground/60 transition-colors">{service.name}</span>
                                      </div>
                                      <p className="text-[11px] text-foreground/50 mt-0.5 pl-6">{service.priceLabel}</p>
                                    </Link>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          ))}
                        </div>
                        <div className="mt-7 pt-4 border-t border-foreground/10 flex items-center justify-between">
                          <p className="text-xs text-foreground/60">Not sure which service you need?</p>
                          <Link href="/services#book" className="text-[11px] uppercase tracking-[0.18em] text-foreground link-underline" onClick={closeNow}>
                            Book a Consultation →
                          </Link>
                        </div>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {NAV_ITEMS.map((item) => (
                <div
                  key={item.label}
                  className="relative"
                  onMouseEnter={() => item.mega && openMenu(item.label)}
                  onMouseLeave={() => item.mega && scheduleClose()}
                  onFocus={() => item.mega && openMenu(item.label)}
                  onBlur={() => item.mega && scheduleClose()}
                >
                  <Link
                    href={item.href}
                    aria-expanded={item.mega ? openKey === item.label : undefined}
                    aria-haspopup={item.mega ? 'true' : undefined}
                    className={cn(
                      // px-2 at plain xl (1280–1535) absorbs the wider
                      // "Sales/Deals" label; px-2.5 returns at 2xl where the
                      // row has measured slack (was px-2.5 / 2xl:px-3.5).
                      'flex items-center gap-1.5 px-2 2xl:px-2.5 py-2 text-[11px] uppercase tracking-[0.14em] 2xl:tracking-[0.16em] transition-colors whitespace-nowrap',
                      item.sale
                        ? 'text-red-600 hover:text-red-700 font-medium'
                        : 'text-foreground/70 hover:text-foreground',
                      item.mega && openKey === item.label && 'text-foreground',
                    )}
                  >
                    {item.label}
                    {item.mega && (
                      <ChevronDown
                        className={cn('h-3 w-3 transition-transform duration-200', openKey === item.label && 'rotate-180')}
                        strokeWidth={2}
                      />
                    )}
                  </Link>

                  {item.mega && openKey === item.label && (
                    <div
                      className={cn(
                        'absolute top-full pt-3 z-50',
                        item.panelAlign === 'right' ? 'right-0' : 'left-0',
                      )}
                    >
                      {item.mega.length > 1 ? (
                        /* Multi-group mega — grouped columns with sub-headings. */
                        <div className="w-[640px] bg-background border border-foreground/12 shadow-[0_24px_60px_-24px_rgba(18,17,16,0.25)]">
                          <div className="p-6 pb-4">
                            <div className="grid grid-cols-3 gap-x-7 gap-y-6">
                              {item.mega.map((group) => (
                                <div key={group.label}>
                                  <p className="text-[10px] uppercase tracking-[0.18em] text-foreground/50 mb-3 pb-2 border-b border-foreground/10">{group.label}</p>
                                  <ul className="space-y-2.5">
                                    {group.links.filter((l) => !l.emphasized).map((child) => (
                                      <li key={child.href}>
                                        <Link
                                          href={child.href}
                                          onClick={closeNow}
                                          className="group flex items-center justify-between gap-2 text-sm text-foreground/75 hover:text-foreground transition-colors"
                                        >
                                          <span className="group-hover:translate-x-0.5 transition-transform duration-300">{child.label}</span>
                                          <span className="text-foreground/30 group-hover:text-foreground transition-colors" aria-hidden>→</span>
                                        </Link>
                                      </li>
                                    ))}
                                  </ul>
                                </div>
                              ))}
                            </div>
                          </div>
                          <div className="px-6 py-3.5 border-t border-foreground/10 flex items-center justify-between">
                            <p className="text-xs text-foreground/60">{item.megaFooter?.text ?? `Everything in ${item.label.toLowerCase()}.`}</p>
                            <Link href={item.megaFooter?.href ?? item.href} onClick={closeNow} className="text-[11px] uppercase tracking-[0.18em] text-foreground link-underline">
                              {item.megaFooter?.cta ?? 'Shop All'} →
                            </Link>
                          </div>
                        </div>
                      ) : (
                        /* Single-group mega — flat 2-column grid. */
                        <div className="w-[460px] bg-background border border-foreground/12 shadow-[0_24px_60px_-24px_rgba(18,17,16,0.25)]">
                          <div className="p-6">
                            <p className="eyebrow text-foreground/50 mb-4 pb-2.5 border-b border-foreground/10">{item.label}</p>
                            <ul className="grid grid-cols-2 gap-x-6">
                              {item.mega[0].links.filter((l) => !l.emphasized).map((child) => (
                                <li key={child.href}>
                                  <Link
                                    href={child.href}
                                    onClick={closeNow}
                                    className="group flex items-center justify-between py-2 text-sm text-foreground/75 hover:text-foreground transition-colors"
                                  >
                                    <span className="group-hover:translate-x-0.5 transition-transform duration-300">{child.label}</span>
                                    <span className="text-foreground/30 group-hover:text-foreground transition-colors" aria-hidden>→</span>
                                  </Link>
                                </li>
                              ))}
                            </ul>
                          </div>
                          <div className="px-6 py-3.5 border-t border-foreground/10 flex items-center justify-between">
                            <p className="text-xs text-foreground/60">Everything in {item.label.toLowerCase()}.</p>
                            <Link href={item.href} onClick={closeNow} className="text-[11px] uppercase tracking-[0.18em] text-foreground link-underline">
                              Shop All →
                            </Link>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </nav>

            <div className="flex items-center gap-0.5 sm:gap-1.5">
              <button onClick={() => setSearchOpen(true)} aria-label="Search" className="p-1.5 sm:p-2 text-foreground/75 hover:text-foreground transition-colors">
                <Search className="h-[18px] w-[18px]" strokeWidth={1.5} />
              </button>
              <Link href={session ? '/account' : '/account/login'} aria-label="Account" className="hidden sm:block p-1.5 sm:p-2 text-foreground/75 hover:text-foreground transition-colors">
                <User className="h-[18px] w-[18px]" strokeWidth={1.5} />
              </Link>
              <button onClick={() => setWishlistOpen(true)} aria-label="Wishlist" className="relative p-1.5 sm:p-2 text-foreground/75 hover:text-foreground transition-colors">
                <Heart className="h-[18px] w-[18px]" strokeWidth={1.5} />
                {wishlistCount > 0 && (
                  <span className="absolute top-0 right-0 bg-foreground text-background text-[9px] font-medium rounded-full h-3.5 w-3.5 flex items-center justify-center tabular-nums">{wishlistCount}</span>
                )}
              </button>
              <button onClick={() => setCartOpen(true)} aria-label="Cart" className="relative p-1.5 sm:p-2 text-foreground/75 hover:text-foreground transition-colors">
                <ShoppingBag className="h-[18px] w-[18px]" strokeWidth={1.5} />
                {cartCount > 0 && (
                  <span className="absolute top-0 right-0 bg-foreground text-background text-[9px] font-medium rounded-full h-3.5 w-3.5 flex items-center justify-center tabular-nums">{cartCount}</span>
                )}
              </button>
            </div>
          </div>
        </div>
      </header>
      {/* Spacer — announcement (36px + 1px border) + main row (64/72px) + 1px */}
      <div className="h-[102px] md:h-[109px]" aria-hidden />
    </>
  )
}
