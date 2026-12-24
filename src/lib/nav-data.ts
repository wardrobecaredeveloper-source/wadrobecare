/**
 * Shared navigation data — THE single source of truth for both the desktop
 * navbar and the mobile menu (components/layout/navbar.tsx reads NAV_ITEMS,
 * components/shop/mobile-menu.tsx reads the same NAV_ITEMS).
 *
 * Slug values mirror the production Category tree exactly:
 *
 *   TOP-LEVEL (7)   : new-arrivals, clothing, bottoms, footwear,
 *                      accessories, essentials, fragrance-grooming
 *   clothing (14)    : suits, blazers, jackets, tuxedo-dinner-jacket,
 *                      waistcoat-vest, dress-shirts, formal-shirts,
 *                      casual-shirts, polo-shirts, t-shirts, innerwear,
 *                      long-sleeve-sweatshirts, sweaters-cardigan,
 *                      hoodies-sweatshirts
 *   bottoms (7)      : formal-trousers, chinos, casual-trousers, jeans,
 *                      joggers, shorts, trousers
 *   footwear (7)     : dress-shoes, casual-shoes, exotic-shoes, loafers,
 *                      sneakers, slippers, slide
 *   accessories (11) : belts, wallets-purses, ties, pocket-squares,
 *                      suspenders, cufflinks, wrist-watches, caps-hats,
 *                      sunglasses-frames, sunglasses, socks
 *   essentials (6)   : boxers-shorts, boxers-brief, underwear-tshirts,
 *                      singlets, pyjamas, grooming-kits
 *   fragrance-grooming: mens-fragrance, womens-fragrance, unisex-fragrance,
 *                      body-care, home-fragrance, mens-grooming
 *
 * IMPORTANT: every `href` below must use a slug that exists in the
 * production database (or a legacy slug redirected via HUB_SLUG_MAP in
 * lib/category-hubs.ts). A slug that matches no category silently shows
 * ALL products — exactly the "products not in their categories" bug.
 *
 * Bottoms & Essentials are top-level categories in the DB but are grouped
 * inside the Clothing mega-menu (they belong to one wardrobe edit); their
 * hub / filters are still reachable via /shop?category=bottoms etc.
 */

export type MegaLink = { label: string; href: string; emphasized?: boolean }
export type MegaGroup = { label: string; links: MegaLink[] }
export type MegaFooter = { text: string; cta: string; href: string }
export type NavItem = {
  label: string
  href: string
  mega?: MegaGroup[]
  megaFooter?: MegaFooter
  /** Panel edge alignment — `right` for items near the viewport's right edge. */
  panelAlign?: 'left' | 'right'
  /** Red sale styling (Sale entry rendered in red like the reference mock-up). */
  sale?: boolean
}

/** Clothing — five grouped columns mirroring the DB's clothing children. */
export const CLOTHING_MEGA: MegaGroup[] = [
  {
    label: 'Formal Wear',
    links: [
      { label: 'Suits', href: '/shop?category=suits' },
      { label: 'Blazers', href: '/shop?category=blazers' },
      { label: 'Jackets', href: '/shop?category=jackets' },
      { label: 'Tuxedo / Dinner Jacket', href: '/shop?category=tuxedo-dinner-jacket' },
      { label: 'Waistcoat & Vest', href: '/shop?category=waistcoat-vest' },
    ],
  },
  {
    label: 'Shirts',
    links: [
      { label: 'Dress Shirts', href: '/shop?category=dress-shirts' },
      { label: 'Casual Shirts', href: '/shop?category=casual-shirts' },
      { label: 'Polo Shirts', href: '/shop?category=polo-shirts' },
      { label: 'T-Shirts', href: '/shop?category=t-shirts' },
    ],
  },
  {
    label: 'Layers',
    links: [
      { label: 'Long Sleeve / Sweatshirts', href: '/shop?category=long-sleeve-sweatshirts' },
      { label: 'Sweaters / Cardigan', href: '/shop?category=sweaters-cardigan' },
      { label: 'Hoodies', href: '/shop?category=hoodies-sweatshirts' },
    ],
  },
  {
    label: 'Bottoms',
    links: [
      { label: 'Formal Trousers', href: '/shop?category=formal-trousers' },
      { label: 'Chinos Trousers', href: '/shop?category=chinos' },
      { label: 'Casual Trousers', href: '/shop?category=casual-trousers' },
      { label: 'Jeans Trousers', href: '/shop?category=jeans' },
      { label: 'Joggers', href: '/shop?category=joggers' },
      { label: 'Shorts', href: '/shop?category=shorts' },
      { label: 'Trousers', href: '/shop?category=trousers' },
    ],
  },
  {
    label: 'Essentials',
    links: [
      { label: 'Boxers Shorts', href: '/shop?category=boxers-shorts' },
      { label: 'Boxers Brief', href: '/shop?category=boxers-brief' },
      { label: 'Underwear T-Shirts', href: '/shop?category=underwear-tshirts' },
      { label: 'Singlets', href: '/shop?category=singlets' },
      { label: 'Pyjamas', href: '/shop?category=pyjamas' },
      { label: 'Grooming Kits', href: '/shop?category=grooming-kits' },
    ],
  },
]

/** Footwear section — one dropdown group mirroring the DB's footwear children. */
export const FOOTWEAR_MEGA: MegaGroup[] = [
  {
    label: 'Shop Footwear',
    links: [
      { label: 'Dress Shoes', href: '/shop?category=dress-shoes' },
      { label: 'Casual Shoes', href: '/shop?category=casual-shoes' },
      { label: 'Exotic Shoes', href: '/shop?category=exotic-shoes' },
      { label: 'Loafers', href: '/shop?category=loafers' },
      { label: 'Sneakers', href: '/shop?category=sneakers' },
      { label: 'Slippers', href: '/shop?category=slippers' },
      { label: 'Slide', href: '/shop?category=slide' },
    ],
  },
]

/** Accessories section — one dropdown group mirroring the DB's accessories children. */
export const ACCESSORIES_MEGA: MegaGroup[] = [
  {
    label: 'Shop Accessories',
    links: [
      { label: 'Belts', href: '/shop?category=belts' },
      { label: 'Wallets', href: '/shop?category=wallets-purses' },
      { label: 'Ties', href: '/shop?category=ties' },
      { label: 'Pocket Squares', href: '/shop?category=pocket-squares' },
      { label: 'Suspenders', href: '/shop?category=suspenders' },
      { label: 'Cufflinks', href: '/shop?category=cufflinks' },
      { label: 'Wrist Watches', href: '/shop?category=wrist-watches' },
      { label: 'Caps & Hats', href: '/shop?category=caps-hats' },
      { label: 'Sunglasses & Frames', href: '/shop?category=sunglasses-frames' },
      { label: 'Socks', href: '/shop?category=socks' },
    ],
  },
]

/** Fragrance & Grooming section — one dropdown group mirroring the DB's fragrance children. */
export const FRAGRANCE_MEGA: MegaGroup[] = [
  {
    label: 'Shop Fragrance & Grooming',
    links: [
      { label: 'Men', href: '/shop?category=mens-fragrance' },
      { label: 'Women', href: '/shop?category=womens-fragrance' },
      { label: 'Unisex', href: '/shop?category=unisex-fragrance' },
      { label: 'Body Care', href: '/shop?category=body-care' },
      { label: 'Home Fragrance', href: '/shop?category=home-fragrance' },
      { label: "Men's Grooming", href: '/shop?category=mens-grooming' },
    ],
  },
]

/** Desktop navbar + mobile menu — items with `mega` render a dropdown
 * (grouped panel when the mega has multiple groups, flat 2-column grid
 * when it has one). Mobile renders one accordion per `mega` item. */
export const NAV_ITEMS: NavItem[] = [
  { label: 'New Arrivals', href: '/shop?sort=newest' },
  {
    label: 'Clothing',
    href: '/clothing',
    mega: CLOTHING_MEGA,
    megaFooter: {
      text: 'Chinos, jeans and trousers in the Bottoms edit.',
      cta: 'Shop Bottoms',
      href: '/shop?category=bottoms',
    },
  },
  { label: 'Footwear', href: '/footwear', mega: FOOTWEAR_MEGA },
  {
    label: 'Accessories',
    href: '/accessories',
    mega: ACCESSORIES_MEGA,
    panelAlign: 'right',
  },
  {
    label: 'Fragrance & Grooming',
    href: '/fragrance-grooming',
    mega: FRAGRANCE_MEGA,
    panelAlign: 'right',
  },
  // Sales/Deals — plain red link (the client's requested label; mirrors the
  // admin console's "Sales/Deals" menu). Links to /sale, the storefront page
  // listing every product in a LIVE/SCHEDULED sale.
  { label: 'Sales/Deals', href: '/sale', sale: true },
  // NOTE: "Digital Closet" intentionally has no top-level desktop nav item —
  // the xl row physically cannot fit a 7th link. It is featured inside the
  // Services dropdown panel instead, plus the mobile menu and footer.
  //
  // WIDTH BUDGET (xl = 1280px): the longer "Sales/Deals" label (~63px wider
  // than "Sale") is offset in navbar.tsx by tighter link padding (px-2 at xl,
  // px-2.5 at 2xl — was px-2.5/px-3.5) so the row still fits at 1280 and 1536.
]
