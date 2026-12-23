import { Issue, Reason, Role, Sale, SaleActionName, SaleError, SaleItem, SaleProduct, DEFAULT_SETTINGS } from '../types';
import { applyAction } from '../lib/actions';
import { checkSale } from '../lib/checks';

/** Dependencies are passed in so this works with Prisma, Supabase or a test double. */
export interface Db {
  getSale(id: string): Promise<Sale | null>; allSales(): Promise<Sale[]>; products(ids: string[]): Promise<SaleProduct[]>; reasons(): Promise<Reason[]>;
  saveSale(s: Sale, expectedRevision: number): Promise<boolean>;      // false if someone else saved first
  addEvent(saleId: string, at: string, actor: string, text: string): Promise<void>;
}
export interface Viewer { id: string; name: string; role: Role }

/**
 * POST /api/admin/sales/:id/:action
 * The browser sends only the action name and a note or product id. Role, status and checks are decided here, in one transaction.
 * After a publish, end, extend or remove: revalidate the tags 'home-deals', 'product:<id>' for each item, and 'sale-page'.
 */
export async function runSaleAction(db: Db, viewer: Viewer, saleId: string, action: SaleActionName, body: { note?: string; newEndsAt?: string; productId?: string; newItems?: SaleItem[] }, now = new Date()) {
  const sale = await db.getSale(saleId); if (!sale) throw new SaleError('BAD_INPUT', 'Sale not found.');
  const [all, reasons] = await Promise.all([db.allSales(), db.reasons()]);
  // Adding products to a live or scheduled sale: the checks run on the sale AS IT WILL BE, so a missing weight, reason or conflict blocks the add.
  const candidate: Sale = action === 'ADD_ITEMS' ? { ...sale, items: [...sale.items, ...(body.newItems ?? [])] } : sale;
  const products = await db.products(candidate.items.map(i => i.productId));
  const others = all.filter(s => s.id !== sale.id);
  const issues: Issue[] = checkSale(candidate, products, reasons, others, DEFAULT_SETTINGS, now);
  const { sale: next, event } = applyAction(sale, action, { issues, ownerOnlyAbove: DEFAULT_SETTINGS.ownerOnlyAbove, note: body.note, newEndsAt: body.newEndsAt, productId: body.productId, newItems: body.newItems, actor: viewer.name, role: viewer.role, othersForExtend: others }, now);
  const saved = await db.saveSale(next, sale.revision);
  if (!saved) throw new SaleError('BAD_TRANSITION', 'Someone else changed this sale. Reload and try again.');
  await db.addEvent(sale.id, event.at, event.actor, event.text);
  return { sale: next, tagsToRevalidate: ['home-deals', 'sale-page', ...next.items.map(i => 'product:' + i.productId)] };
}
