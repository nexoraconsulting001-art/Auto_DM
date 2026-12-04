import { createAnalytics } from './analytics.js';
import { createBackground } from './background.js';
import { createCache } from './cache.js';
import { createConsent } from './consent.js';
import { createGeo } from './geo.js';
import { createHealth } from './health.js';
import { createImages } from './images.js';
import { createMetrics } from './metrics.js';
import { createQueue } from './queue.js';
import { createRateLimit } from './rate-limit.js';
import { createSafeFetch, memoryHostGate, pgHostGate } from './safe-fetch.js';
import { createSecrets } from './secrets.js';
import { createStorage } from './storage.js';

/**
 * Builds every switchable module from config. This is the only place that picks drivers; the rest of
 * the code uses the interfaces. QA runs the simple drivers; production changes env settings only:
 *
 *   module     QA (default)           production
 *   storage    local  (STORAGE_DIR)   s3     (S3_*)
 *   queue      pg                     redis  (REDIS_URL)
 *   analytics  pg                     clickhouse (CLICKHOUSE_URL)
 *   cache      memory                 redis  (REDIS_URL)
 *
 * consent is the shopper-consent interface (PRD 9.18), answered by the consent module once it registers; rateLimit counts in
 * Postgres, so a limit holds across every process (9.3, 9.5).
 * fetcher is safeFetch (PRD 8.2) with the host limit kept in Postgres; images is sharp. config.safeFetchTransport
 * ({ lookup, dial }, from tools/sim/sites) points the fetcher at the site simulator in tests and is refused in production.
 */
export function createPlatform(config, { db, service = 'web' }) {
  const transport = config.safeFetchTransport ?? {};
  const gapMs = config.fetchHostGapMs ?? 1000;
  const platform = {
    storage: createStorage(config),
    queue: createQueue(config, { db }),
    analytics: createAnalytics(config, { db }),
    cache: createCache(config),
    metrics: createMetrics({ service }),
    secrets: createSecrets(config),
    consent: createConsent(),
    rateLimit: createRateLimit({ db }),
    geo: createGeo(config),
    fetcher: createSafeFetch({ ...(transport.lookup ? { lookup: transport.lookup } : {}), dial: transport.dial ?? null, hostGate: db ? pgHostGate(db, { gapMs }) : memoryHostGate({ gapMs }) }),
    images: createImages(),
    // What this process runs on its own beside requests and jobs; the drain stops it before anything closes (background.js).
    background: createBackground(),
  };
  // Liveness, readiness and shutdown for both processes (src/platform/health.js): its checks read the drivers above.
  platform.health = createHealth({ db, platform, config });
  return platform;
}

/** Which driver each module uses, for the startup log and health checks. */
export const describePlatform = (p) =>
  Object.fromEntries(Object.entries(p).filter(([, m]) => m?.driver).map(([name, m]) => [name, m.driver]));
