// Run by file-end-order.test.js as a test file of its own (node --test), against a stand-in ClickHouse the test serves. It does
// what test/p7/signup-plans/plans.test.js did on the CI production profile (R25-CH): an app on the clickhouse analytics driver
// with an analytics write still waiting in its background when the tests end, closed by the file's own after() without
// waiting for it. The file's end must write that batch before it drops the app's analytics database.
import { after, test } from 'node:test';
import { startApp } from '../../../helpers.js';
import { withTenant } from '../../../../src/tenancy.js';

let app;

test('an app on ClickHouse with a batch still to write', async () => {
  app = await startApp();
  const platform = app.ctx.platform;
  if (platform.analytics.driver !== 'clickhouse') throw new Error(`expected the clickhouse driver, got ${platform.analytics.driver}`);
  // The database it was given, for the test that started it to compare with its own (R26-FEO).
  console.log(`fixture database: ${JSON.stringify({ kind: app.ctx.db.kind, logins: app.ctx.db.logins })}`);
  // A batch as ops-metrics keeps one: written when the background is flushed, its first write making the events table.
  platform.background.batch('probe', { flush: () => withTenant(app.tenant, () => platform.analytics.track('probe.flushed', {})) });
});

// As accountsApp's close() did: the app's close is started and not awaited.
after(() => {
  app?.close();
});
