// PRD 10.8 (per-brand build pipeline) and 10.1 (one source tree, one binary per brand): a native change rebuilds every brand in
// one batch and the report lists each result. P-35.
// A native-change batch moves every brand of the world to its app version (app_runtimes is platform-wide), and only the app
// versions in tools/presubmit/release-facts.json can pass the pre-submit checks. So this test has a world of its own, and the
// publishing tests (publishing.test.js) build on the shopper app's own version whatever order the files run in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { accepted, addAppShop, addP4Shop, operatorOf, refusedStatus, useP6World } from './kit.js';
import { publishingKit } from './publishing-kit.js';

const world = useP6World();
const { key, image, readyBrand, drive, buildsOf } = publishingKit(world);

test('P-35: a native change rebuilds every brand in one batch, and the report lists each result, a failed brand included', async () => {
  const operator = await operatorOf(world);
  const both = await readyBrand();
  const androidOnly = await addAppShop(world, { platforms: ['android'] });
  accepted(await androidOnly.send('PUT', '/app-publishing', { iconMediaId: await image(androidOnly) }));
  const plain = await addP4Shop(world, { name: 'No App Here' });
  const runtimeVersion = `2.${Date.now() % 100000}.0`;
  const fingerprint = `fp${crypto.randomBytes(15).toString('hex')}`;
  await world.eas.post('/fingerprints', { runtimeVersion, fingerprint });
  // One brand's iOS build fails; the batch carries on.
  await world.eas.post('/builds/behaviour', { kind: 'fail', platform: 'ios', message: 'Pod install failed', times: 1 });
  const body = { reason: 'native_change', note: 'Updated the video library', appVersion: '1.1.0', runtimeVersion, fingerprint, platforms: ['android', 'ios'], requestKey: key() };
  const created = await operator.send('POST', '/app-build-batches', body);
  assert.equal(created.status, 201, `Creating the batch answered ${created.status}: ${created.text.slice(0, 300)}`);
  const batch = created.json();
  assert.equal(batch.reason, 'native_change');
  assert.equal(batch.runtimeVersion, runtimeVersion);
  const twin = await operator.send('POST', '/app-build-batches', body);
  assert.equal(twin.json().id, batch.id, 'One request key made two batches');
  const finished = await drive(async () => {
    const detail = await operator.must('GET', `/app-build-batches/${batch.id}`);
    return detail.builds.every((b) => ['built', 'submitted', 'failed'].includes(b.status)) && detail.builds.length ? detail : null;
  }, 150_000);
  assert.ok(finished, 'The batch never finished');
  const mine = (tenant) => finished.builds.filter((b) => b.tenantId === tenant.tenantId);
  assert.deepEqual(mine(both).map((b) => b.platform).sort(), ['android', 'ios'], 'Every platform of a two-platform brand is rebuilt');
  assert.deepEqual(mine(androidOnly).map((b) => b.platform), ['android'], 'An Android-only brand is rebuilt for Android only');
  assert.equal(mine(plain).length, 0, 'A business without the app was rebuilt');
  assert.ok(finished.builds.every((b) => b.reason === 'native_change' && b.runtimeVersion === runtimeVersion && b.appVersion === '1.1.0'));
  assert.ok(finished.builds.every((b) => b.tenantName), 'The report does not name the brand');
  const failed = finished.builds.filter((b) => b.status === 'failed');
  assert.equal(failed.length, 1, 'Exactly one build was made to fail');
  assert.equal(failed[0].platform, 'ios');
  assert.match(failed[0].failedMessage, /Pod|failed/i);
  assert.ok(finished.builds.filter((b) => b.status !== 'failed').length >= 2, 'The others did not carry on');
  const list = (await operator.must('GET', '/app-build-batches?limit=100')).items.find((b) => b.id === batch.id);
  assert.equal(list.counts.failed, 1);
  assert.equal(list.counts.total, finished.builds.length);
  assert.equal(list.status, 'finished');
  // The sellers see their own builds with the reason, not each other\'s.
  assert.ok((await buildsOf(both)).some((b) => b.reason === 'native_change'));
  assert.equal((await buildsOf(plain).catch(() => [])).length ?? 0, 0);
  // Not for just anyone, and not with a lower version than the shop\'s.
  refusedStatus(await both.send('POST', '/app-build-batches', { ...body, requestKey: key() }), 'A seller starting a batch', [401, 403, 404]);
  refusedStatus(await operator.send('POST', '/app-build-batches', { ...body, requestKey: key(), reason: 'brand' }), 'A batch of the wrong reason', [400, 422]);
  refusedStatus(await operator.send('POST', '/app-build-batches', { ...body, requestKey: key(), appVersion: '1.1' }), 'A bad app version', [400, 422]);
  refusedStatus(await operator.send('POST', '/app-build-batches', { ...body, requestKey: key(), platforms: ['windows'] }), 'A made-up platform', [400, 422]);
  // A brand can also be built on its own by our team.
  const one = await operator.send('POST', `/tenants/${androidOnly.tenantId}/app-builds`, { platforms: ['android'], requestKey: key() });
  assert.equal(one.status, 202);
  assert.equal((await operator.send('POST', `/tenants/${plain.tenantId}/app-builds`, { platforms: ['android'], requestKey: key() })).status, 403);
});
