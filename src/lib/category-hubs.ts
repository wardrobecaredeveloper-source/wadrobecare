/**
 * Category hub pages — the dedicated landing pages behind the four main
 * retail nav items (Clothing / Footwear / Accessories / Fragrance & Grooming).
 *
 * Clicking a top-level nav label lands here instead of the all-products shop
 * grid: each hub organises its subcategories into their own editorial
 * sections (mirroring the mega-menu groups 1:1), with a product rail per
 * subcategory. Deep links still point at /shop?category=<slug> for the full
 * filtered grid, so the hub is a wayfinding + SEO layer, never a duplicate
 * of the shop page.
 *
 * `groups` intentionally mirror nav-data.ts mega groups. Sub slugs must match
 * the actual Category slugs in the production database; subs missing from
 * the DB are skipped gracefully.
 *
 * SLUG MAPPING (hub slug → actual DB slug):
 *   clothing      → mens-clothing-surulere-lagos
 *   footwear      → footwear
 *   accessories   → mens-fashion-accessories-in-nigeria
 *   fragrance-grooming → fragrance-grooming
 *
 *   blazers       → mens-blazers-in-nigeria
 *   casual-shirts → mens-casual-shirts-in-lagos
 *   formal-shirts → formal-office-shirts
 *   t-shirts      → t-shirt
 *   polo-shirts   → polo
 *   chinos        → mens-chinos-nigeria
 *   jeans         → jeans-clothing
 *   shorts        → shorts
 *   trousers      → pants-clothing
 *   joggers       → joggers-clothing
 *   loafers       → loafers
 *   casual-shoes  → mens-casual-shoes-nigeria
 *   sneakers      → sneakers
 *   shoes         → shoes
 *   belts         → belts-accessories
 *   wallets       → wallets-purse
 *   pocket-squares → pocket-squares
 *   ties          → mens-necktie-in-lagos-nigeria
 *   socks         → socks
 *   caps-hats     → mens-caps-and-hats-online
 *   cufflinks     → mens-cufflinks-lagos
 *   bracelets    → mens-bracelets-in-lagos-nigeria
 *   suspenders   → suspenders
 *   tag-clips    → tag-clips
 *   boxers       → mens-boxers-in-surulere-lagos-nigeria
 *   underwear    → boxers-underwear
 *   undershirts  → undershirts
 *   fragrance    → male-fragrance
 */

export type HubSub = {
  slug: string
  label: string
  /** One-line editorial description shown above the subcategory's rail. */
  description: string
}

export type HubGroup = {
  /** Group heading — mirrors the mega-menu group label. */
  label: string
  subs: HubSub[]
}

export type HubConfig = {
  /** Route slug — the page lives at /<route>. */
  route: string
  /** Prisma root Category slug the products are fetched from. */
  rootSlug: string
  navLabel: string
  h1: string
  eyebrow: string
  heroLede: string
  metaTitle: string
  metaDescription: string
  groups: HubGroup[]
}

export const HUBS: Record<string, HubConfig> = {
  clothing: {
    route: 'clothing',
    rootSlug: 'mens-clothing-surulere-lagos',
    navLabel: 'Clothing',
    h1: 'Clothing',
    eyebrow: 'Wardrobecare · Lagos',
    heroLede:
      'Every piece we stock, sorted the way a wardrobe is actually built. Shirting, tailoring, knitwear and layers each hold their own edit below — with Bottoms, our companion category, in a section of its own.',
    metaTitle: 'Clothing — Shirts, Suits, Blazers & Bottoms',
    metaDescription:
      "Shop Wardrobecare's clothing edits — blazers, casual and formal shirts, polos, suits, t-shirts and hoodies, plus chinos, jeans and trousers. Lagos delivery, nationwide shipping.",
    groups: [
      {
        label: 'Clothing',
        subs: [
          {
            slug: 'mens-blazers-in-nigeria',
            label: 'Blazers',
            description:
              'Structured shoulders and clean lines — blazers that carry boardrooms and owambe alike.',
          },
          {
            slug: 'mens-casual-shirts-in-lagos',
            label: 'Casual Shirts',
            description:
              'Everyday shirting in breathable cottons and soft prints, built for Lagos heat and easy dressing.',
          },
          {
            slug: 'formal-office-shirts',
            label: 'Formal / Office Shirts',
            description:
              'Crisp, pressed and meeting-ready — the backbone of a working wardrobe.',
          },
          {
            slug: 'polo',
            label: 'Polo Shirts',
            description:
              'The smart-casual middle ground — cut clean, worn often.',
          },
          {
            slug: 't-shirt',
            label: 'T-Shirts',
            description:
              'Distinguished tees with weight and shape that survive the wash.',
          },
          {
            slug: 'classic',
            label: 'Classic',
            description:
              'Timeless pieces that anchor the wardrobe.',
          },
        ],
      },
      {
        label: 'Bottoms',
        subs: [
          {
            slug: 'mens-chinos-nigeria',
            label: 'Chinos',
            description:
              'Smart-casual trousers that move from the office to the evening without a change.',
          },
          {
            slug: 'jeans-clothing',
            label: 'Jeans',
            description:
              'Denim with integrity — straight, clean and dependable.',
          },
          {
            slug: 'joggers-clothing',
            label: 'Joggers',
            description:
              'Relaxed bottoms that still look intentional.',
          },
          {
            slug: 'shorts',
            label: 'Shorts',
            description:
              'Warm-weather staples cut at exactly the right length.',
          },
          {
            slug: 'pants-clothing',
            label: 'Trousers',
            description:
              'Pressed pleats and tailored falls — the foundation of formal dress.',
          },
        ],
      },
    ],
  },

  footwear: {
    route: 'footwear',
    rootSlug: 'footwear',
    navLabel: 'Footwear',
    h1: 'Footwear',
    eyebrow: 'Wardrobecare · Lagos',
    heroLede:
      'Every pair we carry, arranged in its own edit below — from boardroom derbies to weekend loafers, each style vetted for leather quality before it reaches these shelves.',
    metaTitle: 'Footwear — Dress Shoes, Loafers & Casual Shoes',
    metaDescription:
      'Explore the Wardrobecare footwear edits — casual shoes, dress shoes, exotic shoes and loafers, curated for the distinguished Lagos man. Lagos delivery, nationwide shipping.',
    groups: [
      {
        label: 'Footwear',
        subs: [
          {
            slug: 'mens-casual-shoes-nigeria',
            label: 'Casual Shoes',
            description:
              'Sneakers and easy pairs that survive Lagos pavements without losing their manners.',
          },
          {
            slug: 'loafers',
            label: 'Loafers',
            description:
              'Slip on and go — the hardest-working pair in a Nigerian wardrobe.',
          },
          {
            slug: 'sneakers',
            label: 'Sneakers',
            description:
              'Urban footwear with confidence and comfort.',
          },
          {
            slug: 'shoes',
            label: 'Dress Shoes',
            description:
              'Oxfords and derbies with a clean welt — the full stop at the end of a tailored look.',
          },
        ],
      },
    ],
  },

  accessories: {
    route: 'accessories',
    rootSlug: 'mens-fashion-accessories-in-nigeria',
    navLabel: 'Accessories',
    h1: 'Accessories',
    eyebrow: 'Wardrobecare · Lagos',
    heroLede:
      'The details that finish an outfit. Belts, ties, pocket squares and everything in between — each category holds its own edit below.',
    metaTitle: 'Accessories — Ties, Belts, Wallets & More',
    metaDescription:
      'Browse Wardrobecare accessories by category — belts, caps & hats, pocket squares, socks, sunglasses, ties and wallets & purses. Finishing touches for a considered wardrobe.',
    groups: [
      {
        label: 'Accessories',
        subs: [
          {
            slug: 'belts-accessories',
            label: 'Belts',
            description:
              'Leather belts that match the formality of the shoe — always.',
          },
          {
            slug: 'mens-caps-and-hats-online',
            label: 'Caps & Hats',
            description:
              'Crowns for the off days — structured caps and easy hats.',
          },
          {
            slug: 'pocket-squares',
            label: 'Pocket Squares',
            description:
              'A flash of colour and intent for the jacket\'s breast pocket.',
          },
          {
            slug: 'socks',
            label: 'Socks',
            description:
              'The quiet detail — cotton-rich pairs that stay up all day.',
          },
          {
            slug: 'mens-necktie-in-lagos-nigeria',
            label: 'Ties',
            description:
              'Silk and textured ties tied to the season\'s tailoring.',
          },
          {
            slug: 'wallets-purse',
            label: 'Wallets & Purses',
            description:
              'Everyday carry, leathered and slim — made to age well.',
          },
          {
            slug: 'mens-cufflinks-lagos',
            label: 'Cufflinks',
            description:
              'The smallest statement — metalwork that finishes the cuff.',
          },
          {
            slug: 'mens-bracelets-in-lagos-nigeria',
            label: 'Bracelets',
            description:
              'Worn leather and beaded wrist pieces.',
          },
        ],
      },
    ],
  },

  'fragrance-grooming': {
    route: 'fragrance-grooming',
    rootSlug: 'fragrance-grooming',
    navLabel: 'Fragrance & Grooming',
    h1: 'Fragrance & Grooming',
    eyebrow: 'Wardrobecare · Lagos',
    heroLede:
      'Scent and self-care, curated like the clothes. Men\'s fragrance, grooming essentials and a women\'s fragrance edit — each in its own section below.',
    metaTitle: "Fragrance & Grooming — Men's & Women's Scents",
    metaDescription:
      "Shop Wardrobecare's fragrance & grooming edits — men's fragrance, men's grooming and women's fragrance, each with its own curated selection. Lagos delivery, nationwide shipping.",
    groups: [
      {
        label: 'Fragrance & Grooming',
        subs: [
          {
            slug: 'male-fragrance',
            label: "Men's Fragrance",
            description:
              'Signature scents with staying power — from fresh morning sprays to evening woods.',
          },
        ],
      },
    ],
  },
}

/** Hub configs in nav order (also used for sitemap). */
export const HUB_LIST: HubConfig[] = [
  HUBS.clothing,
  HUBS.footwear,
  HUBS.accessories,
  HUBS['fragrance-grooming'],
]

/** Returns the hub config for a root category slug, or undefined. */
export function getHub(rootSlug: string): HubConfig | undefined {
  return HUBS[rootSlug]
}

/**
 * Map hub-friendly slugs to actual DB category slugs.
 * Used by the shop page when a user clicks a hub link like
 * /shop?category=clothing — the DB slug is mens-clothing-surulere-lagos.
 */
export const HUB_SLUG_MAP: Record<string, string> = {
  // Top-level hub routes → DB slugs
  'clothing': 'mens-clothing-surulere-lagos',
  'footwear': 'footwear',
  'accessories': 'mens-fashion-accessories-in-nigeria',
  'fragrance-grooming': 'fragrance-grooming',
  'bottoms': 'mens-clothing-surulere-lagos', // Bottoms is a hub label, not a real category
  // Sub-category hub slugs → DB slugs
  'blazers': 'mens-blazers-in-nigeria',
  'casual-shirts': 'mens-casual-shirts-in-lagos',
  'formal-shirts': 'formal-office-shirts',
  't-shirts': 't-shirt',
  'polo-shirts': 'polo',
  'chinos': 'mens-chinos-nigeria',
  'jeans': 'jeans-clothing',
  'joggers': 'joggers-clothing',
  'shorts': 'shorts',
  'trousers': 'pants-clothing',
  'casual-shoes': 'mens-casual-shoes-nigeria',
  'loafers': 'loafers',
  'sneakers': 'sneakers',
  'shoes': 'shoes',
  'belts': 'belts-accessories',
  'caps-hats': 'mens-caps-and-hats-online',
  'pocket-squares': 'pocket-squares',
  'socks': 'socks',
  'ties': 'mens-necktie-in-lagos-nigeria',
  'wallets-purses': 'wallets-purse',
  'wallets': 'wallets-purse',
  'cufflinks': 'mens-cufflinks-lagos',
  'bracelets': 'mens-bracelets-in-lagos-nigeria',
  'suspenders': 'suspenders',
  'tag-clips': 'tag-clips',
  'boxers': 'mens-boxers-in-surulere-lagos-nigeria',
  'underwear': 'boxers-underwear',
  'undershirts': 'undershirts',
  'fragrance': 'male-fragrance',
}

/**
 * Resolve a category slug from the URL to the actual DB slug.
 * Checks the HUB_SLUG_MAP first, then falls back to the input.
 */
export function resolveCategorySlug(slug: string): string {
  return HUB_SLUG_MAP[slug] ?? slug
}
