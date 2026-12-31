import Image from 'next/image'
import { ArrowRight } from 'lucide-react'
import { HomeDeals } from '@/lib/deals/home';
import { DEFAULT_SETTINGS } from '@/lib/deals/types';
import { Countdown } from './countdown';
const n = (x: number) => '₦' + x.toLocaleString('en-US');

/**
 * Server component. Renders nothing when the band is hidden (no sale, or
 * fewer than 3 items to show).
 *
 * Styled with the site's monochrome editorial system (same rhythm as
 * "The Edit"): eyebrow + serif display headline, 4-up card grid with
 * product photos, hairline rules, and an uppercase shop-all link.
 */
export function HomeDealsBand({ deals, serverNow, hrefFor }: { deals: HomeDeals; serverNow: string; hrefFor: (productId: string) => string }) {
  if (!deals.show) return null;
  return (
    <section className="bg-background border-y border-border" aria-labelledby="dl-h">
      <div className="container-editorial py-14 md:py-20">
        {/* Header — eyebrow, serif headline, countdown chip; strip text on the right */}
        <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 mb-10 md:mb-12">
          <div>
            <p className="eyebrow text-rust mb-4">{deals.kind === 'CLEARANCE' ? 'Sale & Clearance' : 'Sale'}</p>
            <h2 id="dl-h" className="font-display text-4xl md:text-5xl leading-[1.02] tracking-[-0.015em] text-balance">
              {deals.headline || 'On Sale Now'}
            </h2>
            {deals.showCountdown && deals.endsAt && (
              <Countdown endsAt={deals.endsAt} serverNow={serverNow} settings={DEFAULT_SETTINGS} />
            )}
          </div>
          {deals.strip && (
            <p className="text-sm text-foreground/55 max-w-xs leading-relaxed md:text-right">
              {deals.strip}
            </p>
          )}
        </div>

        {/* Cards — 4 up on desktop, 2 up on mobile, per reference rhythm */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-x-4 gap-y-10 md:gap-x-5">
          {deals.cards.map(c => (
            <article key={c.productId} className="group relative">
              <a href={hrefFor(c.productId)} className="block">
                <div className="relative aspect-[4/5] bg-muted overflow-hidden">
                  {c.image ? (
                    <Image
                      src={c.image}
                      alt={c.imageAlt ?? c.name}
                      fill
                      sizes="(max-width: 768px) 50vw, 25vw"
                      className="object-cover img-editorial transition-transform duration-[1.2s] ease-out group-hover:scale-[1.04]"
                    />
                  ) : (
                    <div className="absolute inset-0 flex items-center justify-center">
                      <span className="text-[10px] uppercase tracking-[0.2em] text-muted-foreground">
                        {c.category || 'Sale item'}
                      </span>
                    </div>
                  )}
                  {/* Sale badge + discount */}
                  <span className="absolute top-3 left-3 bg-foreground text-background text-[9px] uppercase tracking-[0.15em] px-2 py-1 font-medium">
                    Sale −{c.percent}%
                  </span>
                  {/* Low stock */}
                  {c.low !== null && (
                    <span className="absolute top-3 right-3 bg-rust text-rust-foreground text-[9px] uppercase tracking-[0.15em] px-2 py-1 font-medium">
                      Only {c.low} left
                    </span>
                  )}
                </div>
                <div className="pt-3 pb-1">
                  {c.reasonLabel && (
                    <p className={'text-[10px] uppercase tracking-[0.2em] mb-1 ' + (c.flaw ? 'text-muted-foreground' : 'text-rust')}>
                      {c.reasonLabel}
                    </p>
                  )}
                  <h3 className="text-sm font-medium leading-snug line-clamp-2 group-hover:underline underline-offset-2">
                    {c.name}
                  </h3>
                  <div className="flex items-baseline gap-2 mt-1.5">
                    <span className="text-sm tabular-nums">
                      {c.fromPrice && <small className="mr-1 text-[10px] uppercase tracking-[0.1em]">From </small>}
                      {n(c.now)}
                    </span>
                    <s className="text-xs text-muted-foreground tabular-nums">{n(c.was)}</s>
                  </div>
                </div>
              </a>
            </article>
          ))}
        </div>

        {/* Footer — shop-all link */}
        <div className="mt-12 md:mt-14 flex justify-center md:justify-end">
          <a
            href="/sale"
            className="group inline-flex items-center gap-2 text-[11px] uppercase tracking-[0.2em] link-underline whitespace-nowrap pb-1"
          >
            Shop all sale ({deals.totalItems} items)
            <ArrowRight className="h-3.5 w-3.5 group-hover:translate-x-1 transition-transform" />
          </a>
        </div>
      </div>
    </section>
  );
}
