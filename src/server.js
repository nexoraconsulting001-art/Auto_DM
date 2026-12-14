import path from 'node:path';
import express from 'express';
import { pathToFileURL } from 'node:url';
import { assertStartable, config as defaultConfig, loadSecrets, platformAppHostOf } from './config.js';
import { openRuntimeDb } from './db/index.js';
import { createRepos } from './repos/index.js';
import { createAppleAdapters } from './adapters/apple/index.js';
import { createAppStores } from './adapters/appstores/index.js';
import { createEas } from './adapters/eas/index.js';
import { createGoogleAdapters } from './adapters/google/index.js';
import { createMetaAdapters, verifyHubSignature } from './adapters/meta/index.js';
import { createStoreAdapters } from './adapters/store.js';
import { createAuth } from './auth.js';
import { handleComment } from './handler.js';
import { createInstagram } from './instagram.js';
import { createInboundHooks } from './modules/automations/unmatched.js';
import { createCompliance } from './modules/compliance/index.js';
import { adminConsole } from './modules/admin-console/index.js';
import { apiRouterFor } from './modules/api-v1/index.js';
import { MODULES } from './modules/index.js';
import { createMetaCallObserver } from './modules/meta-calls.js';
import { wireOrderEvents } from './modules/orders/events.js';
import { createNotify } from './modules/notifications/index.js';
import { createShopperMessages } from './modules/shopper-messages/index.js';
import { createSignupGuard } from './modules/signup/guard.js';
import { signupUnfinished } from './modules/signup/api.js';
import { heldPages, signInHostEntry } from './modules/signup/held-page.js';
import { adminRoutes, baseUrlFor, buyerBaseUrl } from './routes/admin.js';
import { ApiError, isApiV1Url } from './contracts/api/index.js';
import { PROVIDER_PATHS } from './contracts/api/provider.js';
import { STORE_PROVIDER_PATHS } from './contracts/store-routes.js';
import { sendApiError } from './modules/api-v1/respond.js';
import { createTenantResolver, currentTenant, isSignInHost, normalizeHost, withTenant } from './tenancy.js';
import { platformHostOf } from './modules/platform-console/host.js';
import { createPlatform, describePlatform } from './platform/index.js';
import { createErrorSink } from './platform/error-sink.js';
import { HEALTH_PATHS, createHealth, drainHttp, drainOnSignals } from './platform/health.js';
import { log, onError, reportError, requestIds, routeOf } from './platform/log.js';
import { secretRefreshFailed } from './platform/metrics.js';
import { guardProduction } from './platform/production-guard.js';
import { BACKUP, HOUSEKEEPING } from './platform/queue.js';
import { ORDER_EVENTS_QUEUE } from './modules/orders/events.js';
import { DRAIN_QUEUE } from './modules/compliance/send.js';

export const verifySignature = verifyHubSignature;

/** A full batch of 1,000 webhook entries at a few hundred bytes each, with room to spare. */
export const WEBHOOK_BODY_LIMIT = '5mb';
/** Every address a provider POSTs a webhook to, read from the contracts, so a provider added later gets the webhook limit too. */
const PROVIDER_WEBHOOK_PATHS = [PROVIDER_PATHS.webhook, ...Object.values(STORE_PROVIDER_PATHS).filter((p) => p.method === 'POST').map((p) => p.path)];

/** Uploaded files, by their unguessable id. Anyone with the link can open one, so nothing private is stored as media. */
function mediaRoutes({ repos }) {
  const r = express.Router();
  r.get('/:id', async (req, res) => {
    const m = await repos.media.get(req.params.id);
    if (!m) return res.sendStatus(404);
    res.set({ 'Content-Type': m.mime, 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
    res.send(m.data);
  });
  return r;
}

/**
 * Builds the web app. `db` comes from openDb(); `platform` (storage, queue, analytics, cache, metrics,
 * secrets) from createPlatform(); `ig` can be swapped for a fake in tests. Features plug in through
 * `modules` (see src/modules/index.js).
 */
export function createApp({ db, config = defaultConfig, modules = MODULES, metaCalls = createMetaCallObserver(modules), ig = createInstagram(config, { onCall: metaCalls.onCall }), platform = createPlatform(config, { db }) }) {
  const repos = createRepos(db, { storage: platform.storage, secrets: platform.secrets, modules });
  const auth = createAuth({ secret: config.sessionSecret, users: repos.users, sessions: repos.sessions, tenants: repos.tenants, cache: platform.cache, rateLimit: platform.rateLimit, passwordLogin: Boolean(config.passwordLogin) });
  // Where sellers sign in (PLATFORM_APP_HOST): an address that belongs to no business.
  const appHost = platformAppHostOf(config);
  const tenants = createTenantResolver({ tenants: repos.tenants, platformDomain: config.platformDomain, defaultTenant: config.defaultTenant });
  const meta = createMetaAdapters(config, { onCall: metaCalls.onCall });
  const google = createGoogleAdapters(config);
  const apple = createAppleAdapters(config);
  // The branded shopper apps (Phase 6): builds, submits and updates on EAS; access and review state on the two stores.
  const eas = createEas(config);
  const appStores = createAppStores(config);
  const compliance = createCompliance({ db, repos, ig, meta, config, platform });
  const providers = createStoreAdapters(config);
  const shopperMessages = createShopperMessages({ db, platform, providers, config, compliance });
  // Where a module asks to hear about DMs no rule answered (AI replies). The worker runs the handlers.
  const inbound = createInboundHooks({ platform });
  // Everything a seller is told goes through notify; everything a shopper is told goes through shopperMessages.
  const notify = createNotify({ db, providers, config, background: platform.background });
  // What sign-up asks before it opens to the public: the golive module registers its checklist here in setup (Phase 9).
  const signupGuard = createSignupGuard({ enforce: Boolean(config.goliveEnforce) });
  const ctx = { db, repos, ig, meta, google, apple, eas, appStores, providers, compliance, shopperMessages, inbound, notify, auth, config, platform, modules, tenantResolver: tenants, signupGuard };
  metaCalls.bind(ctx);
  // The order event bus, then each module's own start-up: its listeners on the bus, the consent provider.
  wireOrderEvents(ctx);
  for (const module of modules) module.setup?.(ctx);

  /** The business that owns an Instagram account: linked accounts first, then the default business. */
  async function tenantForIgAccount(igUserId) {
    if (igUserId) {
      const linked = await repos.tenants.getByIgAccount(igUserId);
      if (linked) return linked;
    }
    return config.defaultTenant ? repos.tenants.getBySlug(config.defaultTenant) : null;
  }
  const app = express();
  app.locals.ctx = ctx; // tests and scripts reach the bus and the gate through the app they built

  app.set('trust proxy', config.trustProxy ?? 1); // 1 (compose: Caddy hands over one address) or the ranges in TRUST_PROXY_CIDRS (Kubernetes)
  app.disable('x-powered-by');
  app.use(requestIds());
  app.use(platform.metrics.middleware());
  // Once draining (SIGTERM, the grace pause below), every request but the three probes is answered 503 before any work
  // starts, and the requests in flight are counted (src/platform/health.js middleware). Without it the grace pause served
  // new requests as usual.
  const health = platform.health ?? createHealth({ db, platform, config });
  app.use(health.middleware());
  app.use((_req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': 'SAMEORIGIN' });
    next();
  });
  // The address a request is for is its Host header whenever that header is one of ours: a business's own address, the
  // sign-in host or the platform host. Proxies in front keep the visitor's Host, and X-Forwarded-Host only stands in for
  // it when Host is an address of no business (a local or internal one). Everything below reads the host through
  // req.hostname or the header itself, so a differing X-Forwarded-Host is dropped here, once, before any of them.
  const ownHosts = new Set([appHost, platformHostOf(config)].filter(Boolean));
  app.use(async (req, _res, next) => {
    const forwarded = req.headers['x-forwarded-host'];
    if (forwarded === undefined) return next();
    try {
      const host = normalizeHost(req.headers.host);
      if (host && host !== normalizeHost(String(forwarded).split(',')[0]) && (ownHosts.has(host) || (await tenants.owner(host)))) delete req.headers['x-forwarded-host'];
      return next();
    } catch (err) {
      return next(err);
    }
  });
  const keepRawBody = (req, _res, buf) => (req.rawBody = buf);
  // A provider decides how big its delivery is: Meta and WhatsApp send up to 1,000 entries at once (PRD 4.3 row 14), and a Shopify
  // product with many variants runs past 200 kB. An answer of 413 makes the provider resend until it gives up, losing the events.
  // Every provider webhook in the contracts gets a limit that fits a full delivery; everything else keeps 200 kB.
  app.use(PROVIDER_WEBHOOK_PATHS, express.json({ limit: WEBHOOK_BODY_LIMIT, verify: keepRawBody }));
  app.use(express.json({ limit: '200kb', verify: keepRawBody }));
  app.use(express.urlencoded({ extended: false, limit: '200kb' }));
  app.use('/static', express.static(path.join(config.rootDir, 'public'), { maxAge: '1h' }));

  // Liveness: the process is up, whatever its dependencies do. Readiness: the database, migrations, queue, storage and
  // cache, one word each, and false while draining (load balancers use this). Startup: it has finished starting.
  // None of the three names a business or a setting (src/platform/health.js).
  app.get(['/health', HEALTH_PATHS.live], (_req, res) => res.set('Cache-Control', 'no-store').send('ok'));
  app.get(HEALTH_PATHS.ready, async (_req, res) => {
    const state = await health.ready();
    res.set('Cache-Control', 'no-store').status(state.ok ? 200 : 503).json({ ...state, modules: describePlatform(platform) });
  });
  app.get(HEALTH_PATHS.startup, async (_req, res) => {
    const state = await health.startup();
    res.set('Cache-Control', 'no-store').status(state.ok ? 200 : 503).json(state);
  });
  // This process runs no jobs, so it names the queues it knows: queue_jobs is served from the first scrape, with zeros, not only once
  // a job exists (R2-PROD-E2). A failure here (the queue's Redis not up yet) is the readiness probe's to report, not the start's.
  Promise.resolve(platform.queue.declare?.(HOUSEKEEPING, BACKUP, ORDER_EVENTS_QUEUE, DRAIN_QUEUE)).catch((err) => reportError(err, { msg: 'queue.declare_failed' }));
  platform.metrics.gauge('queue_jobs', async () =>
    Object.entries(await platform.queue.stats()).flatMap(([queue, counts]) =>
      Object.entries(counts).map(([status, value]) => ({ labels: { queue, status }, value }))));
  app.get('/metrics', platform.metrics.handler(config.metricsToken));

  // Modules come first, so a module's POST /webhook replaces the routes below.
  for (const module of modules) module.beforeTenant?.(app, ctx);

  // Meta webhook verification handshake
  app.get('/webhook', (req, res) => {
    if (req.query['hub.mode'] === 'subscribe' && config.verifyToken && req.query['hub.verify_token'] === config.verifyToken) {
      return res.status(200).send(req.query['hub.challenge']);
    }
    res.sendStatus(403);
  });

  app.post('/webhook', async (req, res) => {
    if (!verifySignature(req.rawBody, req.get('x-hub-signature-256'), config.appSecret)) {
      log.warn('webhook.bad_signature');
      return res.sendStatus(401);
    }
    // Acknowledge fast; Meta retries deliveries that are slow to get a 200.
    res.sendStatus(200);

    for (const entry of req.body?.entry || []) {
      const tenant = await tenantForIgAccount(entry.id);
      if (!tenant) {
        log.warn('webhook.unknown_account', { igAccount: String(entry.id) });
        continue;
      }
      const base = buyerBaseUrl(tenant, config) || baseUrlFor(req, config);
      const storeUrl = (slug) => `${base}/r/${encodeURIComponent(slug)}?src=dm`;
      const ownIds = new Set([entry.id].filter(Boolean).map(String));
      await withTenant(tenant, async () => {
        for (const change of entry.changes || []) {
          if (change.field !== 'comments') continue;
          try {
            // Every DM goes out with the token of the Instagram account the comment arrived on.
            const account = await repos.igAccounts.get(entry.id);
            const client = account?.token ? compliance.clientFor(account) : null;
            const result = await handleComment(change.value, { repos, ig: client, ownIds, storeUrl, oneDmPerUser: config.oneDmPerUser });
            log.info('webhook.comment', { comment: change.value?.id, media: change.value?.media?.id, result });
            platform.metrics.inc('webhook_comments_total', { result: result.split(':')[0] });
          } catch (err) {
            reportError(err, { msg: 'webhook.comment_failed', comment: change.value?.id });
          }
        }
      });
    }
  });

  // Sellers have no passwords (PRD 5.11). The Phase 0 phone-and-password routes answer only while PASSWORD_LOGIN is on,
  // which is tests and local runs: everywhere else they are not there. The platform host's own sign-in is mounted above.
  if (!config.passwordLogin) {
    app.post(['/login', '/signup', '/api/v1/auth/login'], (req, res) => {
      if (isApiV1Url(req.originalUrl)) return sendApiError(new ApiError('not_found'), req, res);
      return res.status(404).type('text').send('Sign in with a WhatsApp code or Google.');
    });
  }

  // A bearer token names its own user and business, so it is checked before the web address is looked at.
  // The address can only refuse it (below): it never changes which business the token works in.
  app.use(auth.bearer);

  // Everything below belongs to one business: the bearer token's, or the one found from the web address.
  app.use(async (req, res, next) => {
    if (req.bearer) {
      // The token names the business. On an address that is another business's own, it is refused like a bad token.
      const owner = await tenants.owner(req.hostname);
      if (owner && owner.id !== currentTenant()?.id) return auth.notLoggedIn(res);
      return next();
    }
    // The sign-in host belongs to no business, not even the default one: a session there names its own (auth.load).
    if (isSignInHost(req.hostname, appHost)) {
      req.appHost = true;
      return next();
    }
    // req.hostname honours X-Forwarded-Host only from the trusted proxy in front (Caddy).
    const tenant = await tenants.resolve(req.hostname);
    // A held sign-up place (auth-2) has no address of its own: it is not a store.
    if (!tenant || tenant.signup_held) {
      if (isApiV1Url(req.originalUrl)) return sendApiError(new ApiError('not_found', 'There is no store at this address.'), req, res);
      return res.status(404).type('text').send('There is no store at this address.');
    }
    withTenant(tenant, next);
  });

  app.use('/media', (req, res, next) => (currentTenant() ? next() : res.sendStatus(404)), mediaRoutes({ repos }));
  // Everything below knows who is logged in, and POSTs from a cookie session need its CSRF token.
  app.use(auth.load, auth.checkCsrf);
  // The sign-in host's root and its console pages: a person whose sign-up isn't finished is sent to sign-up (signInHostEntry).
  const entry = signInHostEntry({
    held: () => Boolean(currentTenant()?.signup_held),
    unfinished: (req) => db.tx((t) => signupUnfinished(t, Number(req.user?.person_id) || 0)),
  });
  app.use((req, res, next) => (req.appHost ? entry(req, res, next) : next()));

  // On the sign-in host, before anyone is signed in, there is no business. Only two things are served there: the API
  // (its router answers the routes marked noBusiness and refuses the rest) and the console's shell, which holds no data.
  // Once signed in, the session's business is the current one and everything below works as on its own address.
  let signInHost = null;
  const buildSignInHost = () => {
    const r = express.Router();
    r.use('/api/v1', apiRouterFor(ctx));
    // A held place gets the waiting page (sign-up closed) or the sign-up screen (open), never a business page (B-AUTH-4).
    r.use(heldPages({ held: () => Boolean(currentTenant()?.signup_held), mode: async () => (await (db.platform ?? db).query('SELECT mode FROM signup_settings LIMIT 1'))[0]?.mode ?? 'closed' }));
    adminConsole.routes({ use: (mount, consoleRouter) => r.use(mount, consoleRouter) }, { config: { ...config, adminUi: 'console' } });
    r.use((_req, res) => res.status(404).type('text').send('Not found.'));
    return r;
  };
  app.use((req, res, next) => {
    // A session in a held sign-up place (auth-2) is served as before sign-in: the API (whose router lets it sign in and
    // sign up only), and for a page the waiting page or the console's sign-up screen (heldPages). No module route, page or
    // store of a business answers it.
    const held = Boolean(currentTenant()?.signup_held);
    if (!held && (!req.appHost || currentTenant())) return next();
    signInHost ??= buildSignInHost();
    return signInHost(req, res, next);
  });
  for (const module of modules) module.routes?.(app, ctx);
  if (config.adminUi !== 'console') app.use('/admin', adminRoutes({ repos, ig, auth, config }));
  // Last of all: the store's own pages and its 404 (the storefront module), for whatever nothing above answered.
  for (const module of modules) module.lastRoutes?.(app, ctx);

  app.use((err, req, res, _next) => {
    if (isApiV1Url(req.originalUrl)) return sendApiError(err, req, res);
    // A body that isn't JSON or is too big is the sender's fault. The parser's error quotes the body, so it isn't logged.
    const refused = { 'entity.parse.failed': 400, 'entity.too.large': 413 }[err.type];
    if (refused && !res.headersSent) return res.status(refused).json({ error: 'That request could not be read.' });
    reportError(err, { msg: 'http.error', method: req.method, path: routeOf(req) });
    if (res.headersSent) return;
    if (req.path.startsWith('/api/') || req.get('accept')?.includes('application/json')) {
      return res.status(500).json({ error: 'Something went wrong on our side. Please try again.' });
    }
    res.status(500).type('text').send('Something went wrong on our side. Please go back and try again.');
  });

  return app;
}

async function main(config = defaultConfig) {
  // Secrets first, from wherever they are kept; then the rules a production configuration must meet.
  let platform = null;
  const secretSource = await loadSecrets(config, { onAlert: secretRefreshFailed(() => platform?.metrics) });
  assertStartable(config);
  const guardProblems = guardProduction(config);
  if (guardProblems.length) log.warn('production.guard', { rules: guardProblems.map((p) => p.id) });
  const errorSink = createErrorSink(config, { service: 'web' });
  onError(errorSink.report);
  const db = await openRuntimeDb(config);
  platform = createPlatform(config, { db });
  const repos = createRepos(db, { storage: platform.storage, secrets: platform.secrets });
  const tenant = config.defaultTenant ? await repos.tenants.ensure({ slug: config.defaultTenant, name: config.defaultTenantName }) : null;
  const owner = tenant ? await withTenant(tenant, () => repos.users.ensureOwner({ phone: config.adminPhone, password: config.adminPassword })) : null;
  const server = createApp({ db, config, platform }).listen(config.port, () => {
    log.info('server.started', {
      port: config.port,
      dryRun: config.dryRun,
      database: db.kind,
      modules: describePlatform(platform),
      defaultBusiness: tenant?.slug ?? null,
      ownerFromEnv: Boolean(owner),
      sessionSecretSet: Boolean(config.secretSources?.SESSION_SECRET),
      secrets: secretSource.driver,
      release: config.release || null,
    });
    platform.health.markStarted();
  });
  secretSource.start(({ changed }) => log.info('secrets.refreshed', { settings: changed }));
  serverDrainSteps({ server, db, platform, config, secretSource, errorSink });
  drainOnSignals(platform.health, { log, name: 'server' });
}

/**
 * The web server's shutdown (SIGTERM, SIGINT), in this order and within SHUTDOWN_SECONDS (src/platform/health.js drain):
 *
 *   http        readiness is false and a grace pause (DRAIN_GRACE_SECONDS) passes with the listener still open: every request
 *               but the probes gets a 503 that no load balancer treats as having run, so it moves on to another server
 *               (closing the listener at once would reset the connections waiting in its queue). Then the listener closes
 *               and the requests in flight finish.
 *   background  the runs this process started itself (order events, notify, the webhook drains) take no new turn, and
 *               the turn in flight ends (platform.background)
 *   batches     what waits to be written a moment later (ops-metrics events, Reach Guard call counts) is written now
 *   secrets, errors, queue, cache, database   then everything closes, the database last.
 *
 * Each step runs whether the one before it failed or not; a failure is logged and the exit code says so. Before R13-CRASH-2 the
 * database closed while the background runs and the ops-metrics batch were still going: they failed with "Cannot use a
 * pool after calling end" and the batch was lost.
 */
export function serverDrainSteps({ server, db, platform, config, secretSource, errorSink }) {
  const { health } = platform;
  health.onDrain('http', async () => {
    await new Promise((resolve) => setTimeout(resolve, (config.drainGraceSeconds ?? 2) * 1000));
    await drainHttp(server, health);
  });
  health.onDrain('background', () => platform.background.stop());
  health.onDrain('batches', () => platform.background.flush());
  health.onDrain('secrets', () => secretSource.stop());
  health.onDrain('errors', () => errorSink.flush());
  health.onDrain('queue', () => platform.queue.close());
  health.onDrain('cache', () => platform.cache.close());
  health.onDrain('database', () => db.close());
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    reportError(err, { msg: 'server.failed_to_start' });
    process.exit(1);
  });
}
