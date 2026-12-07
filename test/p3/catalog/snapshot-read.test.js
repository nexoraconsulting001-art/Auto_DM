// R26-K25: a product is read with several statements (its row, categories, options, variants, images, last check). Each
// used to be its own snapshot, so a re-check that committed between them showed its new check next to the price from before
// it (K-25 on R-05: "₹799 99900 !== 79900"). The catalog now reads a product, and a page of the list, from one snapshot
// (db.snapshot). Here a write lands right after the product's row was read: what comes back must be all from before it or
// all from after it, never a mix.
// On Postgres the write is made and committed on another connection while the read is open, which is exactly the race. The
// built-in database has one connection: the write can only wait for the read's turn to end, and the read must still agree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { catalogRepo } from '../../../src/modules/catalog/repo.js';
import { withTenant } from '../../../src/tenancy.js';
import { setup } from '../../helpers.js';

const ROW = /FROM products p WHERE p\.tenant_id = \$1 AND p\.id = \$2/;
const LIST = /AS reel_count/;

/** The database, with `after(sql)` called once each statement through it (or a transaction of it) has answered. */
function watched(db, after) {
  const handle = (h) => ({
    ...h,
    query: async (sql, params) => {
      const rows = await h.query(sql, params);
      await after(sql);
      return rows;
    },
    ...(h.tx ? { tx: (fn, ...rest) => h.tx((t) => fn(handle(t)), ...rest) } : {}),
    ...(h.snapshot ? { snapshot: (fn) => h.snapshot((t) => fn(handle(t))) } : {}),
  });
  return { ...handle(db), platform: db.platform };
}

/** Runs `write` once, when a statement matching `pattern` has answered: awaited on Postgres, started and left on PGlite. */
function writeAfter(db, pattern, write) {
  const state = { done: null };
  const after = async (sql) => {
    if (state.done || !pattern.test(sql)) return;
    state.done = write();
    if (db.kind === 'postgres') await state.done;
  };
  return { after, written: () => state.done };
}

test('a product read while its re-check commits is all from before the check or all from after it', async () => {
  const { db, repos, tenant } = await setup();
  const product = await repos.products.create({ name: 'Steel bottle', price: '999', active: 'on' });
  const plain = catalogRepo(db);
  const recheck = () => withTenant(tenant, async () => {
    await plain.update(product.id, { price_paise: 79900, price_changed: true, previous_price_paise: 99900 });
    await plain.recordCheck({ productId: product.id, outcome: 'price_changed', httpStatus: 200, pricePaise: 79900 });
  });
  const race = writeAfter(db, ROW, recheck);
  const read = await withTenant(tenant, () => catalogRepo(watched(db, race.after)).get(product.id));
  assert.ok(race.written(), 'the re-check was made during the read');
  await race.written();

  const seen = { price: read.price_paise, changed: read.price_changed, check: read.last_check?.outcome ?? null };
  const before = { price: 99900, changed: false, check: null };
  const after = { price: 79900, changed: true, check: 'price_changed' };
  assert.ok([before, after].some((whole) => JSON.stringify(whole) === JSON.stringify(seen)), `a mix of before and after the re-check: ${JSON.stringify(seen)}`);
  if (db.kind === 'postgres') assert.deepEqual(seen, before, 'on Postgres the read began before the write committed, so it is all from before');
  const now = await withTenant(tenant, () => plain.get(product.id));
  assert.deepEqual({ price: now.price_paise, changed: now.price_changed, check: now.last_check?.outcome ?? null }, after, 'a read after it sees all of it');
});

test('a page of the product list read while a price changes shows each product with its own variants\' price', async () => {
  const { db, repos, tenant } = await setup();
  const product = await repos.products.create({ name: 'Copper bottle', price: '999', active: 'on' });
  const plain = catalogRepo(db);
  // The product's own variant (no options) carries its price; a price change moves both in one transaction.
  await withTenant(tenant, () => plain.update(product.id, {}, { variantSet: { options: [], variants: [{ optionValues: [], sku: 'CB-1', pricePaise: 99900, mrpPaise: null, inStock: true, imageIndex: null, sourceRef: '' }] } }));
  const before = await withTenant(tenant, () => plain.get(product.id));
  assert.deepEqual(before.variants.map((v) => v.price_paise), [99900], 'the product has its own variant at its price');

  const race = writeAfter(db, LIST, () => withTenant(tenant, () => plain.update(product.id, { price_paise: 79900 })));
  const page = await withTenant(tenant, () => catalogRepo(watched(db, race.after)).list());
  assert.ok(race.written(), 'the price changed during the read');
  await race.written();
  const [row] = page.rows;
  assert.deepEqual(row.variants.map((v) => v.price_paise), [row.price_paise], `the variant's price is the row's: row ${row.price_paise}, variants ${JSON.stringify(row.variants.map((v) => v.price_paise))}`);
  if (db.kind === 'postgres') assert.equal(row.price_paise, 99900, 'on Postgres the read began before the write committed');
});
