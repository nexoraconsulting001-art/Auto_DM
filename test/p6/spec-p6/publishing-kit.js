// The app publishing spec files' helpers (publishing.test.js, publishing-batch.test.js), bound to one P6 world.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import sharp from 'sharp';
import { accepted, addAppShop, hit, multipart, newPhone, operatorOf, sleep } from './kit.js';

/** The helpers of one world (the useP6World proxy is fine: it is read only when a helper runs). */
export function publishingKit(world) {
  const key = () => `req-${crypto.randomUUID().slice(0, 20)}`;

  async function image(shop, { width = 1024, height = 1024, alpha = false, color = '#2E7D5B', mime = 'image/png' } = {}) {
    const channels = alpha ? 4 : 3;
    const base = sharp({ create: { width, height, channels, background: alpha ? { r: 0, g: 0, b: 0, alpha: 0 } : color } });
    const data = await (mime === 'image/png' ? base.png() : base.jpeg()).toBuffer();
    const form = multipart('file', mime === 'image/png' ? 'icon.png' : 'icon.jpg', mime, data);
    const res = await hit(world, '/api/v1/media', { host: shop.host, method: 'POST', token: shop.token, headers: form.headers, body: form.body });
    assert.equal(res.status, 201, `Uploading the icon answered ${res.status}: ${res.text.slice(0, 200)}`);
    return res.json().url.split('/').pop();
  }

  /**
   * A business whose app details are complete: icon, colours, links, both stores, and the store-review sign-in our team turns on
   * for the client (platform.setAppReviewAccess, PRD 10.14 demo access; the pre-submit demo_access check needs it).
   */
  async function readyBrand(options = {}) {
    const shop = await addAppShop(world, { platforms: ['android', 'ios'], ...options });
    const iconMediaId = await image(shop);
    accepted(await shop.send('PUT', '/app-publishing', { iconMediaId }), 'Saving the icon');
    const operator = await operatorOf(world);
    const review = await operator.send('PUT', `/tenants/${shop.tenantId}/app-review-access`, { phone: newPhone(), code: '246810', enabled: true });
    assert.equal(review.status, 204, `Turning review access on answered ${review.status}: ${review.text.slice(0, 200)}`);
    return shop;
  }

  /** Moves the simulators' clocks until `check` gives something. */
  async function drive(check, ms = 90_000) {
    const end = Date.now() + ms;
    for (;;) {
      await world.advance(8_000);
      await world.tick();
      const value = await check();
      if (value || Date.now() > end) return value;
      await sleep(60);
    }
  }
  const buildsOf = async (shop) => (await shop.must('GET', '/app-publishing/builds?limit=100')).items;
  const easBuilds = async () => (await world.eas.get('/builds')).builds;
  const request = (shop, platforms = ['android', 'ios'], requestKey = key()) => shop.send('POST', '/app-publishing/builds', { platforms, requestKey });

  return { key, image, readyBrand, drive, buildsOf, easBuilds, request };
}
