import test from 'node:test';
import assert from 'node:assert/strict';
import { discountPercent, itemPct, salePrice, saleRanges } from '../src/lib/pricing';
import { effectiveStatus, findConflicts, inForce, overlaps } from '../src/lib/status';
import { blockers, checkSale } from '../src/lib/checks';
import { applyAction, CAN } from '../src/lib/actions';
import { countdownView, pickHomeDeals, pickHomeSale } from '../src/lib/home';
import { currentPrice, repriceLine } from '../src/lib/reprice';
import { runSaleAction, Db } from '../src/server/sale-action.route.example';
import { DEFAULT_SETTINGS as S, Reason, Sale, SaleError, SaleItem, SaleProduct } from '../src/types';

const NOW = new Date('2026-11-23T07:05:00+01:00');
const R: Reason[] = [{ id: 'r1', label: 'Old stock on the shelf', type: 'INFO', active: true }, { id: 'r2', label: 'Older design', type: 'INFO', active: true }, { id: 'r4', label: 'Minor flaw, still wearable', type: 'FLAW', active: true }, { id: 'r9', label: 'Off', type: 'INFO', active: false }];
const P = (id: string, name: string, price: number, stock = 5, weightG: number | null = 400, hi = price): SaleProduct =>
  ({ id, name, category: 'Shirts/Tops', sizes: ['30', '32', '44', '46'], priceLow: price, priceHigh: hi, ranges: [{ fromSize: '30', toSize: '32', price }, { fromSize: '44', toSize: '46', price: hi > price ? hi : price }], stock, weightG });
const PRODUCTS = [P('p1', 'Checkered Shirt', 35000, 8), P('p2', 'Dress Shirt', 30000, 5), P('p3', 'Chino', 28000, 2, 600, 33000), P('p4', 'Loafers', 42000, 3), P('p5', 'Wallet', 20000, 0), P('p6', 'Linen Shirt', 26000, 12), P('p7', 'Senator', 55000, 1), P('p8', 'Belt', 15000, 9), P('p11', 'Suede Loafers', 48000, 2, null)];
const item = (productId: string, pct: number | null, reasonId: string | null = 'r1', note = '', flawPhotoUrl: string | null = null): SaleItem => ({ productId, pct, reasonId, note, flawPhotoUrl });
const sale = (o: Partial<Sale> = {}): Sale => ({
  id: 's1', name: 'Mid-season sale', kind: 'CAMPAIGN', status: 'LIVE', startsAt: '2026-11-16T09:00:00+01:00', endsAt: '2026-11-29T23:59:00+01:00', endedAt: null, pct: 20,
  items: [item('p1', 30, 'r2'), item('p2', 25), item('p3', 30, 'r4', 'Small mark near the left hem.', 'photo.jpg'), item('p4', 15), item('p6', null, 'r2'), item('p8', null)],
  home: true, pins: ['p4'], allowFlawOnHome: false, countdown: true, bundleSavingOnSale: false, blockPromoCodes: true,
  headline: 'Up to 30% off, until Sunday.', strip: 'Selected pieces.', announcement: 'Mid-season sale', createdBy: 'Olawunmi', revision: 1, ...o,
});

test('prices round to the nearest ₦50 and match the mockups', () => {
  assert.equal(salePrice(35000, 30), 24500); assert.equal(salePrice(55000, 25), 41250); assert.equal(salePrice(42000, 15), 35700);
  assert.equal(salePrice(26000, 20), 20800); assert.equal(salePrice(15000, 20), 12000); assert.equal(salePrice(28000, 30), 19600);
  assert.equal(salePrice(33333, 10), 30000); assert.equal(salePrice(10000, 5, 1), 9500);
  assert.equal(discountPercent(35000, 24500), 30); assert.equal(discountPercent(100, 100), 0);
  assert.deepEqual(saleRanges([{ fromSize: '30', toSize: '42', price: 28000 }, { fromSize: '44', toSize: '50', price: 33000 }], 30).map(r => r.salePrice), [19600, 23100]);
  assert.equal(itemPct({ pct: 20 }, item('x', null)), 20); assert.equal(itemPct({ pct: 20 }, item('x', 35)), 35);
});
test('status comes from the clock, not from a job', () => {
  assert.equal(inForce(sale(), NOW), true);
  assert.equal(effectiveStatus(sale(), new Date('2026-11-30T00:00:00+01:00')), 'ENDED');            // end passed, stored label still LIVE
  assert.equal(inForce(sale(), new Date('2026-11-30T00:00:00+01:00')), false);
  assert.equal(effectiveStatus(sale({ status: 'SCHEDULED', startsAt: '2026-12-01T00:00:00+01:00' }), NOW), 'SCHEDULED');
  assert.equal(effectiveStatus(sale({ status: 'SCHEDULED', startsAt: '2026-11-23T00:00:00+01:00' }), NOW), 'LIVE'); // start passed, job late
  assert.equal(effectiveStatus(sale({ status: 'PENDING' }), NOW), 'PENDING'); assert.equal(inForce(sale({ status: 'PENDING' }), NOW), false);
  assert.equal(inForce(sale({ endedAt: '2026-11-22T12:00:00+01:00' }), NOW), false);
  assert.equal(inForce(sale({ kind: 'CLEARANCE', endsAt: null }), NOW), true);
});
test('conflicts: same item, overlapping time; drafts and ended sales ignored; clearance overlaps everything', () => {
  const bf = sale({ id: 's4', name: 'Black Friday', status: 'PENDING', startsAt: '2026-11-27T00:00:00+01:00', endsAt: '2026-11-30T23:59:00+01:00', items: [item('p1', null), item('p2', null), item('p9', null)] });
  assert.deepEqual(findConflicts(bf, [sale()], NOW).map(c => c.productId), ['p1', 'p2']);
  assert.deepEqual(findConflicts(bf, [sale({ status: 'DRAFT' })], NOW), []);
  assert.deepEqual(findConflicts(bf, [sale({ status: 'ENDED', endedAt: '2026-11-20T00:00:00+01:00' })], NOW), []);
  const later = sale({ id: 's5', startsAt: '2026-12-05T00:00:00+01:00', endsAt: '2026-12-07T00:00:00+01:00', items: [item('p1', null)] });
  assert.deepEqual(findConflicts(later, [sale()], NOW), []);
  const clr = sale({ id: 's2', kind: 'CLEARANCE', endsAt: null, items: [item('p1', null)] });
  assert.equal(overlaps(later, clr), true); assert.equal(findConflicts(later, [clr], NOW).length, 1);
});
test('checks: a clean sale passes', () => { assert.deepEqual(blockers(checkSale(sale(), PRODUCTS, R, [], S, NOW)), []); });
test('checks: dates, name, headline, items', () => {
  const codes = (s: Sale) => checkSale(s, PRODUCTS, R, [], S, NOW).filter(i => i.level === 'BAD').map(i => i.code);
  assert.deepEqual(codes(sale({ name: ' ', startsAt: null })), ['NAME_MISSING', 'DATES_MISSING']);
  assert.ok(codes(sale({ endsAt: '2026-11-10T00:00:00+01:00' })).includes('END_BEFORE_START'));
  assert.ok(codes(sale({ startsAt: '2026-11-01T00:00:00+01:00', endsAt: '2026-11-20T00:00:00+01:00' })).includes('END_IN_PAST'));
  assert.ok(codes(sale({ headline: '' })).includes('HEADLINE_MISSING')); assert.ok(codes(sale({ items: [] })).includes('NO_ITEMS'));
});
test('checks: weight, reasons, flaw note and photo, percent limits', () => {
  const run = (items: SaleItem[]) => checkSale(sale({ items }), PRODUCTS, R, [], S, NOW);
  assert.ok(run([item('p11', 20)]).some(i => i.code === 'NO_WEIGHT'));
  assert.ok(run([item('p1', 20, null)]).some(i => i.code === 'NO_REASON')); assert.ok(run([item('p1', 20, 'r9')]).some(i => i.code === 'REASON_OFF'));
  const flaw = run([item('p3', 20, 'r4', 'short')]).map(i => i.code); assert.ok(flaw.includes('FLAW_NOTE') && flaw.includes('FLAW_PHOTO'));
  assert.ok(run([item('p1', 80)]).some(i => i.code === 'PERCENT_RANGE')); assert.ok(run([item('p1', 2)]).some(i => i.code === 'PERCENT_RANGE'));
  const high = run([item('p1', 60)]).find(i => i.code === 'PERCENT_HIGH'); assert.equal(high?.level, 'WARN');
  assert.equal(run([item('p5', 20)]).find(i => i.code === 'SOLD_OUT')?.level, 'WARN');
});
test('checks: conflict and homepage warning', () => {
  const other = sale({ id: 's2', name: 'Clearance', kind: 'CLEARANCE', endsAt: null, items: [item('p1', null)] });
  assert.ok(checkSale(sale({ id: 's9' }), PRODUCTS, R, [other], S, NOW).some(i => i.code === 'CONFLICT' && i.productId === 'p1'));
  const few = checkSale(sale({ items: [item('p1', 20), item('p2', 20)] }), PRODUCTS, R, [], S, NOW).find(i => i.code === 'HOME_FEW');
  assert.equal(few?.level, 'WARN'); assert.match(few!.message, /Only 2 items/);
});
test('actions: roles', () => {
  assert.equal(CAN.MERCHANDISER.PUBLISH, false); assert.equal(CAN.OWNER.END_NOW, true); assert.equal(CAN.FRONTDESK.SAVE_DRAFT, false);
  const draft = sale({ status: 'DRAFT' }), ok = { issues: [], ownerOnlyAbove: 50, actor: 'x' };
  assert.throws(() => applyAction(draft, 'PUBLISH', { ...ok, role: 'MERCHANDISER' }, NOW), (e: SaleError) => e.code === 'FORBIDDEN');
  assert.throws(() => applyAction(draft, 'SUBMIT', { ...ok, role: 'FRONTDESK' }, NOW), (e: SaleError) => e.code === 'FORBIDDEN');
  assert.equal(applyAction(draft, 'SUBMIT', { ...ok, role: 'MERCHANDISER' }, NOW).sale.status, 'PENDING');
});
test('actions: publish goes live or schedules; failed checks block; >50% only owner', () => {
  const ok = { issues: [], ownerOnlyAbove: 50, actor: 'Olawunmi', role: 'OWNER' as const };
  assert.equal(applyAction(sale({ status: 'DRAFT' }), 'PUBLISH', ok, NOW).sale.status, 'LIVE');
  const fut = sale({ status: 'PENDING', startsAt: '2026-12-01T00:00:00+01:00' });
  const r = applyAction(fut, 'PUBLISH', ok, NOW); assert.equal(r.sale.status, 'SCHEDULED'); assert.match(r.event.text, /Approved and scheduled/);
  const bad = checkSale(sale({ status: 'DRAFT', items: [item('p11', 20)] }), PRODUCTS, R, [], S, NOW);
  assert.throws(() => applyAction(sale({ status: 'DRAFT' }), 'PUBLISH', { ...ok, issues: bad }, NOW), (e: SaleError) => e.code === 'CHECKS_FAILED' && e.issues.length > 0);
  assert.throws(() => applyAction(sale({ status: 'DRAFT', items: [item('p1', 60)] }), 'SUBMIT', { ...ok, role: 'MERCHANDISER' }, NOW), (e: SaleError) => e.code === 'OWNER_ONLY_DISCOUNT');
  assert.equal(applyAction(sale({ status: 'DRAFT', kind: 'CLEARANCE', startsAt: null, endsAt: null }), 'PUBLISH', ok, NOW).sale.status, 'LIVE');
});
test('actions: send back needs a note; end now; extend; remove item', () => {
  const o = { issues: [], ownerOnlyAbove: 50, actor: 'Olawunmi', role: 'OWNER' as const };
  assert.throws(() => applyAction(sale({ status: 'PENDING' }), 'SEND_BACK', o, NOW), (e: SaleError) => e.code === 'BAD_INPUT');
  assert.equal(applyAction(sale({ status: 'PENDING' }), 'SEND_BACK', { ...o, note: 'Add banner text' }, NOW).sale.status, 'DRAFT');
  const ended = applyAction(sale(), 'END_NOW', o, NOW).sale; assert.equal(effectiveStatus(ended, NOW), 'ENDED'); assert.equal(inForce(ended, NOW), false);
  assert.throws(() => applyAction(ended, 'END_NOW', o, NOW), (e: SaleError) => e.code === 'BAD_TRANSITION');
  assert.equal(applyAction(sale(), 'EXTEND', { ...o, newEndsAt: '2026-12-02T23:59:00+01:00', othersForExtend: [] }, NOW).sale.endsAt, '2026-12-02T23:59:00+01:00');
  assert.throws(() => applyAction(sale(), 'EXTEND', { ...o, newEndsAt: '2026-11-20T00:00:00+01:00' }, NOW), (e: SaleError) => e.code === 'BAD_INPUT');
  const blocker = sale({ id: 'd', name: 'Detty', status: 'SCHEDULED', startsAt: '2026-12-01T00:00:00+01:00', endsAt: '2026-12-24T00:00:00+01:00', items: [item('p6', null)] });
  assert.throws(() => applyAction(sale(), 'EXTEND', { ...o, newEndsAt: '2026-12-02T23:59:00+01:00', othersForExtend: [blocker] }, NOW), (e: SaleError) => e.code === 'CHECKS_FAILED');
  const rm = applyAction(sale(), 'REMOVE_ITEM', { ...o, productId: 'p4' }, NOW).sale; assert.equal(rm.items.length, 5); assert.deepEqual(rm.pins, []);
  assert.throws(() => applyAction(sale({ items: [item('p1', 20)] }), 'REMOVE_ITEM', { ...o, productId: 'p1' }, NOW), (e: SaleError) => e.code === 'LAST_ITEM');
});
test('home band matches Mockup 64', () => {
  const d = pickHomeDeals([sale()], PRODUCTS, R, NOW, S);
  assert.equal(d.show, true); assert.deepEqual(d.cards.map(c => c.productId), ['p4', 'p1', 'p2', 'p6']);
  assert.deepEqual(d.cards.map(c => c.now), [35700, 24500, 22500, 20800]); assert.equal(d.cards[0].low, 3);
  assert.deepEqual(d.skipped.map(s => `${s.productId}:${s.why}`).sort(), ['p3:FLAW_OFF_HOME', 'p8:NO_ROOM']);
  const withFlaw = pickHomeDeals([sale({ allowFlawOnHome: true })], PRODUCTS, R, NOW, S); assert.ok(withFlaw.cards.some(c => c.productId === 'p3' && c.flaw && c.fromPrice));
});
test('home band hides: no sale, scheduled, ended, too few items; timed beats clearance', () => {
  assert.equal(pickHomeDeals([], PRODUCTS, R, NOW, S).hiddenReason, 'NO_SALE');
  assert.equal(pickHomeDeals([sale({ status: 'SCHEDULED', startsAt: '2026-12-01T00:00:00+01:00' })], PRODUCTS, R, NOW, S).hiddenReason, 'NO_SALE');
  assert.equal(pickHomeDeals([sale({ home: false })], PRODUCTS, R, NOW, S).hiddenReason, 'NO_SALE');
  assert.equal(pickHomeDeals([sale({ items: [item('p1', 20), item('p5', 20), item('p3', 20, 'r4', 'Small mark near the hem.', 'x')] })], PRODUCTS, R, NOW, S).hiddenReason, 'FEW_ITEMS');
  const clr = sale({ id: 'c', kind: 'CLEARANCE', endsAt: null, items: [item('p1', 20)] });
  assert.equal(pickHomeSale([clr, sale()], NOW)?.id, 's1'); assert.equal(pickHomeSale([clr], NOW)?.id, 'c');
});
test('countdown: date, clock, urgent, none', () => {
  const end = '2026-11-29T23:59:00+01:00';
  assert.equal(countdownView(end, NOW, S).mode, 'DATE'); assert.match(countdownView(end, NOW, S).text, /Sunday/);
  assert.deepEqual(countdownView('2026-11-25T07:05:00+01:00', NOW, S), { mode: 'CLOCK', text: '2d 00h' });
  assert.deepEqual(countdownView('2026-11-23T12:17:00+01:00', NOW, S), { mode: 'URGENT', text: '05:12:00' });
  assert.equal(countdownView(null, NOW, S).mode, 'NONE'); assert.equal(countdownView('2026-11-22T00:00:00+01:00', NOW, S).mode, 'NONE');
});
test('repricing: cart price vs the clock', () => {
  const chino = PRODUCTS[2], sales = [sale()];
  assert.deepEqual(currentPrice(chino, '30', sales, NOW, S), { was: 28000, now: 19600, onSale: true, saleId: 's1' });
  assert.equal(currentPrice(chino, '46', sales, NOW, S).was, 33000);
  assert.equal(repriceLine(24500, PRODUCTS[0], null, sales, NOW, S).changed, false);
  const after = new Date('2026-11-30T09:00:00+01:00');
  assert.deepEqual(repriceLine(24500, PRODUCTS[0], null, sales, after, S), { changed: true, price: 35000, was: 24500, reason: 'SALE_ENDED' });
  assert.equal(currentPrice(PRODUCTS[7], null, [], NOW, S).onSale, false);
});
test('server action: runs checks, saves with revision, refuses a stale save', async () => {
  let stored = sale({ status: 'DRAFT' }); const events: string[] = [];
  const db: Db = {
    getSale: async () => stored, allSales: async () => [stored], products: async () => PRODUCTS, reasons: async () => R,
    saveSale: async (s, rev) => { if (rev !== stored.revision) return false; stored = s; return true; }, addEvent: async (_i, _a, who, t) => { events.push(who + ': ' + t); },
  };
  const out = await runSaleAction(db, { id: 'u1', name: 'Olawunmi', role: 'OWNER' }, 's1', 'PUBLISH', {}, NOW);
  assert.equal(out.sale.status, 'LIVE'); assert.ok(out.tagsToRevalidate.includes('home-deals') && out.tagsToRevalidate.includes('product:p1')); assert.deepEqual(events, ['Olawunmi: published']);
  await assert.rejects(runSaleAction(db, { id: 'u2', name: 'Bukky', role: 'MERCHANDISER' }, 's1', 'END_NOW', {}, NOW), (e: SaleError) => e.code === 'FORBIDDEN');
  const stale: Db = { ...db, saveSale: async () => false };
  await assert.rejects(runSaleAction({ ...stale, getSale: async () => sale({ status: 'DRAFT' }) }, { id: 'u1', name: 'O', role: 'OWNER' }, 's1', 'PUBLISH', {}, NOW), (e: SaleError) => e.code === 'BAD_TRANSITION');
});

test('add products to a live sale: owner only, checks on the new products, no duplicates', async () => {
  const o = { issues: [], ownerOnlyAbove: 50, actor: 'Olawunmi', role: 'OWNER' as const };
  const add = [item('p7', 20, 'r2')];
  const r = applyAction(sale(), 'ADD_ITEMS', { ...o, newItems: add }, NOW); assert.equal(r.sale.items.length, 7); assert.match(r.event.text, /Added 1 product/);
  assert.throws(() => applyAction(sale(), 'ADD_ITEMS', { ...o, role: 'MERCHANDISER', newItems: add }, NOW), (e: SaleError) => e.code === 'FORBIDDEN');
  assert.throws(() => applyAction(sale(), 'ADD_ITEMS', { ...o, newItems: [] }, NOW), (e: SaleError) => e.code === 'BAD_INPUT');
  assert.throws(() => applyAction(sale(), 'ADD_ITEMS', { ...o, newItems: [item('p1', 20)] }, NOW), (e: SaleError) => e.code === 'BAD_INPUT');
  assert.throws(() => applyAction(sale({ status: 'DRAFT' }), 'ADD_ITEMS', { ...o, newItems: add }, NOW), (e: SaleError) => e.code === 'BAD_TRANSITION');
  assert.equal(applyAction(sale({ status: 'SCHEDULED', startsAt: '2026-12-01T00:00:00+01:00' }), 'ADD_ITEMS', { ...o, newItems: add }, NOW).sale.items.length, 7);
  // through the server function: the new product has no weight, so the add is refused
  let stored = sale(); const events: string[] = [];
  const db: Db = { getSale: async () => stored, allSales: async () => [stored], products: async () => PRODUCTS, reasons: async () => R,
    saveSale: async (s) => { stored = s; return true; }, addEvent: async (_i, _a, w, t) => { events.push(w + ': ' + t); } };
  const viewer = { id: 'u1', name: 'Olawunmi', role: 'OWNER' as const };
  await assert.rejects(runSaleAction(db, viewer, 's1', 'ADD_ITEMS', { newItems: [item('p11', 20, 'r1')] }, NOW), (e: SaleError) => e.code === 'CHECKS_FAILED' && e.issues.some(i => i.code === 'NO_WEIGHT'));
  const ok = await runSaleAction(db, viewer, 's1', 'ADD_ITEMS', { newItems: [item('p7', 20, 'r2')] }, NOW);
  assert.equal(ok.sale.items.length, 7); assert.ok(ok.tagsToRevalidate.includes('product:p7')); assert.deepEqual(events, ['Olawunmi: Added 1 product to the sale']);
});
