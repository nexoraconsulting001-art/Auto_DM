// P-28 (PRD 10.7): the shopper app's guest cart (migration 1045). A guest app session keeps its bag on the server for its own
// install only, inside its own business, with the signed-in cart's limits; it expires, ends with its install's session family,
// and moves into the shopper's cart at sign-in. A browser with no sign-in still keeps its bag in the browser.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appSessionsFor } from '../../../src/modules/app-api/sessions.js';
import { shopperApp } from '../../helpers.js';
import { appWorld, guestApp, json, newDevice, product } from './support.js';

const put = async (a, lines) => json(await a.fetch('/api/store/cart', { method: 'PUT', body: { lines } }));
const get = async (a) => json(await a.fetch('/api/store/cart'));
const line = (p, qty = 1) => ({ productId: p.id, variantId: null, qty });
const guestRows = (w, tid) => w.app.db.platform.query('SELECT * FROM guest_carts WHERE tenant_id = $1 ORDER BY id', [tid]);

test('a guest app session keeps its bag: its own install only, its own business only, capped like the signed-in cart', async () => {
  const w = await appWorld({ platforms: ['android'] });
  try {
    const tid = w.app.tenant.id;
    const lamp = await product(w.app, { name: 'Brass lamp', pricePaise: 50000, stock: 50 });
    const vase = await product(w.app, { name: 'Clay vase', pricePaise: 30000, stock: 50 });
    const other = await w.addStore('haldi', 'Haldi House');
    const theirs = await product(w.app, { name: 'Their lamp', pricePaise: 10000, stock: 5, tenant: other.tenant });

    // No session at all, and the web with no sign-in: still no server bag.
    assert.equal((await get(shopperApp(w.app.base, { tenantId: tid, device: newDevice() }))).status, 401);
    assert.equal((await fetch(`${w.app.base}/api/store/cart`)).status, 401);

    const a = await guestApp(w);
    const filled = await put(a, [line(lamp, 2), line(vase, 15), line(lamp, 1), line(theirs, 1)]);
    assert.equal(filled.status, 200, filled.text);
    assert.deepEqual(filled.body.lines.map((l) => [l.productId, l.qty]), [[lamp.id, 3], [vase.id, 10]], 'merged, 10 a line, another business’s product dropped');
    assert.match(filled.body.notices.join(' '), /up to 10/);
    for (const l of filled.body.lines) assert.ok(Number.isInteger(l.unitPaise) && l.linePaise === l.unitPaise * l.qty, 'priced by the server');
    const again = await get(a);
    assert.deepEqual(again.body.lines.map((l) => [l.productId, l.qty]), [[lamp.id, 3], [vase.id, 10]]);
    const [row] = await guestRows(w, tid);
    assert.match(row.guest_id, /^[0-9a-f-]{36}$/, 'keyed by a random guest id');
    assert.ok(new Date(row.expires_at).getTime() > Date.now() + 29 * 86_400_000, 'it expires after idle days');

    // A refreshed session is the same install: the bag stays.
    assert.equal((await a.refresh()).status, 200);
    assert.equal((await get(a)).body.lines.length, 2);

    // Another guest install of the same business sees nothing of it, and its own bag is its own.
    const b = await guestApp(w);
    assert.deepEqual((await get(b)).body.lines, []);
    await put(b, [line(vase, 1)]);
    assert.equal((await get(a)).body.lines.length, 2, 'the other install changed nothing here');

    // A guest of another business, on its own host: its own (empty) bag, and this business's products are not its products.
    const c = await guestApp(w, { tenantId: other.tenant.id, host: other.host });
    assert.deepEqual((await get(c)).body.lines, []);
    assert.deepEqual((await put(c, [line(lamp, 1)])).body.lines, [], 'a product of another business');
    // The token of this business's guest on the other business's host is no session there.
    const crossed = shopperApp(w.app.base, { tenantId: other.tenant.id, host: other.host, device: newDevice() });
    crossed.tokens.accessToken = a.tokens.accessToken;
    assert.equal((await get(crossed)).status, 401);

    // The 50-line limit holds in the database too, whatever the code does.
    await assert.rejects(() => w.app.db.platform.query(
      `INSERT INTO guest_cart_lines (tenant_id, cart_id, product_id, qty) SELECT $1, $2, $3, 1 FROM generate_series(1, 51)`,
      [tid, row.id, lamp.id],
    ));
    // An empty bag removes the cart.
    assert.deepEqual((await put(a, [])).body.lines, []);
    assert.equal((await guestRows(w, tid)).filter((r) => r.id === row.id).length, 0);
  } finally {
    await w.close();
  }
});

test('a guest cart expires, ends with its install’s session, and moves into the shopper’s cart at sign-in', async () => {
  const w = await appWorld({ platforms: ['android'] });
  try {
    const tid = w.app.tenant.id;
    const lamp = await product(w.app, { name: 'Brass lamp', pricePaise: 50000, stock: 50 });
    const vase = await product(w.app, { name: 'Clay vase', pricePaise: 30000, stock: 50 });

    // Expired: not read, then purged.
    const old = await guestApp(w);
    await put(old, [line(lamp, 1)]);
    await w.app.db.platform.query(`UPDATE guest_carts SET expires_at = now() - interval '1 minute' WHERE tenant_id = $1`, [tid]);
    assert.deepEqual((await get(old)).body.lines, [], 'an expired guest cart is not read');
    await appSessionsFor(w.app.ctx).purge();
    assert.equal((await guestRows(w, tid)).length, 0, 'the purge removed it');

    // Signing in from the guest session: the bag joins the shopper's cart and the guest cart is gone.
    const a = await guestApp(w);
    await put(a, [line(lamp, 2)]);
    const phone = '9876501234';
    const sent = await a.fetch('/api/store/otp/send', { method: 'POST', body: { phone, purpose: 'sign_in' } });
    assert.equal(sent.status, 200);
    const signedIn = await a.start({ grant: 'otp', phone, code: await w.lastCode(phone) });
    assert.equal(signedIn.status, 201, JSON.stringify(signedIn.body));
    assert.deepEqual((await get(a)).body.lines.map((l) => [l.productId, l.qty]), [[lamp.id, 2]], 'the shopper’s cart holds the guest’s bag');
    assert.equal((await guestRows(w, tid)).length, 0, 'the guest cart is gone');

    // A guest install whose session family ended (signed out elsewhere, a reused refresh token): its cart is purged.
    const b = await guestApp(w);
    await put(b, [line(vase, 1)]);
    await w.app.db.platform.query(`UPDATE token_families SET revoked_at = now(), revoke_reason = 'token_reuse' WHERE tenant_id = $1 AND shopper_id IS NULL AND revoked_at IS NULL`, [tid]);
    await appSessionsFor(w.app.ctx).purge();
    assert.equal((await guestRows(w, tid)).length, 0, 'the cart of an ended family is purged');
  } finally {
    await w.close();
  }
});
