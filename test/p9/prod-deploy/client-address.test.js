// The visitor's address behind Cloudflare and a Kubernetes ingress: the overlay ships TRUST_PROXY_CIDRS, the app turns it
// into Express's "trust proxy" list, and req.ip is then the visitor, not the proxy and not something the visitor wrote.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { trustProxyFrom } from '../../../src/config.js';
import { read, yamlDoc } from './support.js';

const overlay = yamlDoc('deploy/prod/k8s/overlays/production/config.yaml');

async function ipSeenBy(trust, headers) {
  const app = express();
  app.set('trust proxy', trust);
  app.get('/', (req, res) => res.json({ ip: req.ip }));
  const server = http.createServer(app).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const body = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: server.address().port, headers }, (res) => {
        let text = '';
        res.on('data', (c) => { text += c; });
        res.on('end', () => resolve(JSON.parse(text)));
      }).on('error', reject);
    });
    return body.ip;
  } finally { server.close(); }
}

test('the production overlay sets TRUST_PROXY_CIDRS, and every entry is a real range that the app accepts', () => {
  const value = overlay.data.TRUST_PROXY_CIDRS;
  assert.ok(value, 'without it the app trusts one proxy, which behind Cloudflare and an ingress is the Cloudflare edge');
  const trust = trustProxyFrom({ TRUST_PROXY_CIDRS: value });
  assert.ok(Array.isArray(trust) && trust.length >= 2, 'the ingress pods and Cloudflare');
});

test('unset keeps one trusted proxy (compose); bad or all-trusting values stop the start', () => {
  assert.equal(trustProxyFrom({}), 1);
  assert.equal(trustProxyFrom({ TRUST_PROXY_CIDRS: ' ' }), 1);
  assert.deepEqual(trustProxyFrom({ TRUST_PROXY_CIDRS: '10.0.0.0/8, 2001:db8::/32,192.0.2.1' }), ['10.0.0.0/8', '2001:db8::/32', '192.0.2.1']);
  for (const bad of ['0.0.0.0/0', '::/0', '0.0.0.0', 'loopback', '10.0.0.0/33', '10.0.0.0/x', '10.0.0.0/8/1', 'nonsense', '10.0.0.0/8,']) {
    if (bad.endsWith(',')) { assert.deepEqual(trustProxyFrom({ TRUST_PROXY_CIDRS: bad }), ['10.0.0.0/8']); continue; }
    assert.throws(() => trustProxyFrom({ TRUST_PROXY_CIDRS: bad }), /TRUST_PROXY_CIDRS/, bad);
  }
});

test('req.ip: with one trusted hop the Cloudflare edge is the address; with the ranges it is the visitor', async () => {
  // The socket is 127.0.0.1, standing in for the ingress pod; the forwarded chain is "<visitor>, <Cloudflare edge>".
  const chain = '203.0.113.9, 198.51.100.7';
  assert.equal(await ipSeenBy(1, { 'X-Forwarded-For': chain }), '198.51.100.7', 'the defect: one hop is the edge');
  const trust = trustProxyFrom({ TRUST_PROXY_CIDRS: '127.0.0.0/8,198.51.100.0/24' });
  assert.equal(await ipSeenBy(trust, { 'X-Forwarded-For': chain }), '203.0.113.9');
});

test('req.ip: an address the visitor writes in X-Forwarded-For is not believed', async () => {
  const trust = trustProxyFrom({ TRUST_PROXY_CIDRS: '127.0.0.0/8,198.51.100.0/24' });
  // Through Cloudflare: the visitor sent "1.2.3.4"; Cloudflare keeps it and appends the visitor's real address, the
  // ingress appends the edge.
  assert.equal(await ipSeenBy(trust, { 'X-Forwarded-For': '1.2.3.4, 203.0.113.9, 198.51.100.7' }), '203.0.113.9');
  // Straight at the ingress, bypassing Cloudflare: the controller appends the attacker's own address.
  assert.equal(await ipSeenBy(trust, { 'X-Forwarded-For': '1.2.3.4, 203.0.113.50' }), '203.0.113.50');
});

test('the docs and the runbook name the setting and the controller side', () => {
  const readme = read('deploy/prod/k8s/README.md');
  assert.match(readme, /TRUST_PROXY_CIDRS/);
  assert.match(readme, /use-forwarded-headers/);
  assert.match(read('deploy/prod/runbooks/dns-and-cutover.md'), /TRUST_PROXY_CIDRS/);
});
