// The token keeper's own decisions (src/modules/ig-connect/tokens.js, PRD 4.2), with the account store and Meta stood in, so each
// outcome of a sweep is exact: what it counts, what it records on the account, and that one bad account never stops the rest.
// The end-to-end sweeps against the Meta simulator are in tokens.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTokenKeeper } from '../../../src/modules/ig-connect/tokens.js';
import { DAY, nextRefreshAt, passedWarnings } from '../../../src/modules/ig-connect/rules.js';

const NOW = Date.parse('2026-11-01T10:00:00.000Z');
const MINUTE = 60_000;

/**
 * A keeper over stand-ins. `due` are the rows each of the three reads returns; `accounts` is what igAccounts.get answers per id;
 * `refresh` answers meta.login.refresh per token (an Error is thrown). Every store call is recorded in `calls`.
 */
function keeper({ expired = [], due = [], expiring = [], accounts = {}, refresh = {}, claim = () => true, lose = () => true, swap = () => 2, warn = () => true } = {}) {
  const calls = [];
  const record = (name, answer) => async (...args) => {
    calls.push([name, ...args]);
    return answer(...args);
  };
  const db = {
    platform: {
      async query(sql) {
        if (/token_expires_at <= \$1::timestamptz LIMIT/.test(sql)) return expired;
        if (/next_refresh_at <= \$1/.test(sql)) return due;
        if (/token_expires_at > \$1::timestamptz AND token_expires_at <= \$2/.test(sql)) return expiring;
        throw new Error(`unexpected query ${sql}`);
      },
    },
  };
  const repos = {
    igAccounts: {
      loseToken: record('loseToken', lose),
      claimRefresh: record('claimRefresh', claim),
      get: record('get', (id) => {
        const answer = accounts[id];
        if (answer instanceof Error) throw answer;
        return answer ?? null;
      }),
      refreshFailed: record('refreshFailed', () => true),
      swapToken: record('swapToken', swap),
      warnExpiry: record('warnExpiry', warn),
    },
  };
  const meta = {
    login: {
      async refresh(token) {
        calls.push(['refresh', token]);
        const answer = refresh[token];
        if (answer instanceof Error) throw answer;
        return answer;
      },
    },
  };
  return { calls, sweep: createTokenKeeper({ db, repos, meta, now: () => NOW }).sweep };
}

const row = (n, extra = {}) => ({ tenant_id: 1, ig_user_id: `IG-${n}`, token_version: 1, ...extra });
const graphError = (fields) => Object.assign(new Error('graph'), fields);
const of = (calls, name) => calls.filter((c) => c[0] === name).map((c) => c.slice(1));

test('PRD 4.2: an expired token is ended once, as rejected, by the keeper, and counted', async () => {
  const { calls, sweep } = keeper({ expired: [row(1, { token_version: 4 }), row(2)], lose: (id) => id === 'IG-1' });
  assert.deepEqual(await sweep(), { expired: 1 }, 'the second was already ended by someone else: not counted');
  assert.deepEqual(of(calls, 'loseToken')[0], ['IG-1', 'token.rejected', { expectedVersion: 4, actor: 'system:token-keeper', details: { cause: 'expired' } }]);
});

test('PRD 4.2: a due token is claimed for ten minutes, refreshed with its own token, and the new one saved on the version it was read from', async () => {
  const expiresAt = new Date(NOW + 60 * DAY);
  const { calls, sweep } = keeper({ due: [row(1, { token_version: 7 })], accounts: { 'IG-1': { token: 'old-token' } }, refresh: { 'old-token': { token: 'new-token', expiresAt } } });
  assert.deepEqual(await sweep(), { refreshed: 1 });
  assert.deepEqual(of(calls, 'claimRefresh'), [['IG-1', 7, { dueBy: new Date(NOW), leaseUntil: new Date(NOW + 10 * MINUTE) }]]);
  assert.deepEqual(of(calls, 'refresh'), [['old-token']]);
  assert.deepEqual(of(calls, 'swapToken'), [['IG-1', 7, { token: 'new-token', expiresAt, nextRefreshAt: nextRefreshAt(NOW, expiresAt) }]]);
});

test('PRD 4.2: a token another sweep holds, or that changed under the refresh, is left to the one that has it', async () => {
  const held = keeper({ due: [row(1)], claim: () => false, accounts: { 'IG-1': { token: 't' } }, refresh: { t: { token: 'n' } } });
  assert.deepEqual(await held.sweep(), {});
  assert.deepEqual(of(held.calls, 'refresh'), [], 'no call to Meta without the claim');
  const raced = keeper({ due: [row(1)], swap: () => null, accounts: { 'IG-1': { token: 't' } }, refresh: { t: { token: 'n' } } });
  assert.deepEqual(await raced.sweep(), { superseded: 1 });
});

test('PRD 4.2: Meta refusing the token ends the connection with the codes it gave; any other failure keeps it and is recorded', async () => {
  const { calls, sweep } = keeper({
    due: [row(1), row(2), row(3), row(4), row(5), row(6)],
    accounts: { 'IG-1': { token: 'refused' }, 'IG-2': { token: 'throttled' }, 'IG-3': { token: 'bare' }, 'IG-4': { token: 'empty' }, 'IG-5': null, 'IG-6': { token: 'refused-bare' } },
    refresh: {
      refused: graphError({ kind: 'token_invalid', code: 190, subcode: 460 }),
      throttled: graphError({ kind: 'throttled', status: 429, code: 4, subcode: 2 }),
      bare: new Error('socket hang up'),
      empty: { expiresAt: new Date(NOW + DAY) },
      'refused-bare': graphError({ kind: 'token_invalid' }),
    },
  });
  assert.deepEqual(await sweep(), { rejected: 2, failed: 4 });
  assert.deepEqual(of(calls, 'loseToken'), [
    ['IG-1', 'token.rejected', { expectedVersion: 1, actor: 'system:token-keeper', details: { cause: 'refresh_refused', code: 190, subcode: 460 } }],
    ['IG-6', 'token.rejected', { expectedVersion: 1, actor: 'system:token-keeper', details: { cause: 'refresh_refused', code: null, subcode: null } }],
  ]);
  assert.deepEqual(of(calls, 'refreshFailed'), [
    ['IG-2', 1, { at: new Date(NOW), details: { kind: 'throttled', status: 429, code: 4, subcode: 2 } }],
    ['IG-3', 1, { at: new Date(NOW), details: { kind: 'error', status: null, code: null, subcode: null } }],
    ['IG-4', 1, { at: new Date(NOW), details: { kind: 'malformed' } }],
    ['IG-5', 1, { at: new Date(NOW), details: { kind: 'undecryptable' } }],
  ]);
  assert.deepEqual(of(calls, 'swapToken'), []);
  assert.deepEqual(of(calls, 'refresh').map((c) => c[0]), ['refused', 'throttled', 'bare', 'empty', 'refused-bare'], 'a token that can\'t be read is never sent to Meta');
});

test('PRD 4.2: a token close to its end warns at its most urgent threshold, recording the ones it passed; one with none due says nothing', async () => {
  const { calls, sweep } = keeper({
    expiring: [row(1, { token_expires_at: new Date(NOW + 6.5 * DAY), token_version: 3 }), row(2, { token_expires_at: new Date(NOW + 13 * DAY) }), row(3, { token_expires_at: new Date(NOW + 0.5 * DAY) }), row(4, { token_expires_at: new Date(NOW + 20 * DAY) })],
    warn: (id) => id !== 'IG-3',
  });
  assert.deepEqual(await sweep(), { warned: 2 }, 'the third was already warned at that threshold');
  assert.deepEqual(of(calls, 'warnExpiry'), [['IG-1', 3, 7, [14]], ['IG-2', 1, 14, []], ['IG-3', 1, 1, [14, 7, 3]]]);
  assert.deepEqual(passedWarnings(3), [14, 7]);
});

test('an account the sweep can\'t process is reported and the rest still go', async () => {
  const { sweep } = keeper({
    expired: [row(1), row(2)],
    due: [row(3), row(4)],
    lose: (id) => {
      if (id === 'IG-1') throw new Error('database hiccup');
      return true;
    },
    accounts: { 'IG-3': new Error('store down'), 'IG-4': { token: 't' } },
    refresh: { t: { token: 'n', expiresAt: new Date(NOW + 60 * DAY) } },
  });
  assert.deepEqual(await sweep(), { expired: 1, refreshed: 1 });
});
