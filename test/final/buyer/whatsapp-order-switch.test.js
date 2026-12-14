// MENU-CLEANUP-2026-12-14: the WhatsApp switch (src/contracts/api/switches.js) is off for every business, so a landing page
// draws no Order on WhatsApp button even where the plan, the page setting, the product and the saved number all allow it.
// Turned on (config.switches, as only tests set it), the same page draws it again. Through the real app over HTTP.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SWITCHES } from '../../../src/contracts/api/switches.js';
import { addProduct, cards, open, shop } from '../../p3/pages/support.js';

async function pageWithButton(t, overrides) {
  const s = await shop(t, { plan: 't3', whatsapp: '+91 98111 22233', overrides });
  const bottle = await addProduct(s.app, s.repos, s.tenant, { name: 'Steel Bottle', price: '349', externalUrl: 'https://shop.example/bottle', whatsappOrder: true });
  const made = await s.api('POST', '/pages', { kind: 'reel', mediaId: '17900000000000071', headline: 'Bottle day', productIds: [bottle.id] });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal((await s.api('PATCH', '/page-settings', { whatsappOrder: true })).status, 200, 'the plan includes it and the owner turns it on');
  return cards((await open(s.app, '/r/bottle-day')).text);
}

test('with the WhatsApp switch off, no landing page shows the Order on WhatsApp button, whatever the plan and settings', async (t) => {
  assert.equal(SWITCHES.whatsapp, false);
  const shown = await pageWithButton(t, {});
  assert.equal(shown.length, 1, 'the product itself still shows');
  assert.equal(shown[0].wa, '', 'no wa.me order link');
});

test('turned on, the same page shows the button again: the switch is the only thing keeping it away', async (t) => {
  const shown = await pageWithButton(t, { switches: { whatsapp: true } });
  assert.equal(new URL(shown[0].wa).host, 'wa.me');
});
