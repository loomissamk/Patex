import request from 'supertest';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server/app.js';
import { ProjectStore } from '../src/server/store.js';
import { SubscriptionStore, PendingOrderStore, verifyWebhookSecret } from '../src/server/monetization.js';

describe('monetization entitlement gate', () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), 'patex-pay-')); delete process.env.PATEX_PAYPAL_WEBHOOK_SECRET; });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  test('webhook fails closed when no secret is configured', async () => {
    const app = createApp(new ProjectStore(root), { token: 'tok' });
    const res = await request(app).post('/api/monetization/webhook').send({
      event_type: 'CHECKOUT.ORDER.APPROVED',
      resource: { accountId: 'anyone', status: 'COMPLETED', id: 'FAKEORDER12345' },
    });
    expect(res.status).toBe(503);
    expect(await new SubscriptionStore(root).isPaid('anyone')).toBe(false);
  });

  test('webhook cannot grant PRO to an arbitrary account with a valid secret', async () => {
    process.env.PATEX_PAYPAL_WEBHOOK_SECRET = 'a-real-secret';
    const app = createApp(new ProjectStore(root), { token: 'tok' });
    const res = await request(app).post('/api/monetization/webhook')
      .set('paypal-auth-assertion', 'a-real-secret')
      .send({ event_type: 'CHECKOUT.ORDER.APPROVED',
              resource: { accountId: 'attacker', status: 'COMPLETED', id: 'FAKEORDER12345' } });
    // Rejected because this application never created that order.
    expect(res.status).toBe(400);
    expect(await new SubscriptionStore(root).isPaid('attacker')).toBe(false);
  });

  test('webhook with a wrong secret is rejected', async () => {
    process.env.PATEX_PAYPAL_WEBHOOK_SECRET = 'a-real-secret';
    const app = createApp(new ProjectStore(root), { token: 'tok' });
    const res = await request(app).post('/api/monetization/webhook')
      .set('paypal-auth-assertion', 'wrong-secret-value')
      .send({ event_type: 'PAYMENT.CAPTURE.COMPLETED',
              resource: { accountId: 'attacker', status: 'COMPLETED', id: 'FAKEORDER12345' } });
    expect(res.status).toBe(401);
    expect(await new SubscriptionStore(root).isPaid('attacker')).toBe(false);
  });

  test('only an order this application recorded can be redeemed', async () => {
    process.env.PATEX_PAYPAL_WEBHOOK_SECRET = 'a-real-secret';
    const store = new ProjectStore(root);
    const app = createApp(store, { token: 'tok' });
    const pending = new PendingOrderStore(root);
    await pending.record('PAYPALORDER0001', 'acct-42');

    const res = await request(app).post('/api/monetization/webhook')
      .set('paypal-auth-assertion', 'a-real-secret')
      .send({ event_type: 'PAYMENT.CAPTURE.COMPLETED',
              resource: { status: 'COMPLETED', id: 'PAYPALORDER0001' } });
    expect(res.status).toBe(200);
    expect(await new SubscriptionStore(root).isPaid('acct-42')).toBe(true);

    // Redeeming the same order twice must not re-grant.
    await pending.consume('PAYPALORDER0001');
    const again = await request(app).post('/api/monetization/webhook')
      .set('paypal-auth-assertion', 'a-real-secret')
      .send({ event_type: 'PAYMENT.CAPTURE.COMPLETED',
              resource: { status: 'COMPLETED', id: 'PAYPALORDER0001' } });
    expect(again.status).toBe(400);
  });

  test('accountId used as a filename cannot escape the data root', async () => {
    const subs = new SubscriptionStore(root);
    const evil = '../../../../tmp/kilo/ESCAPED';
    await subs.grant(evil, 'ORDER1');
    let escaped = false;
    try { await readFile('/tmp/kilo/ESCAPED.json', 'utf8'); escaped = true; } catch { escaped = false; }
    expect(escaped).toBe(false);
    expect(await subs.isPaid(evil)).toBe(false);
  });

  test('pending order store also rejects traversal', async () => {
    const pending = new PendingOrderStore(root);
    await pending.record('../../escape', 'acct');
    let escaped = false;
    try { await readFile('/tmp/kilo/escape.json', 'utf8'); escaped = true; } catch { escaped = false; }
    expect(escaped).toBe(false);
    expect(await pending.find('../../escape')).toBeNull();
  });

  test('secret comparison is constant time and rejects length mismatch', () => {
    expect(verifyWebhookSecret('abc', 'abc')).toBe(true);
    expect(verifyWebhookSecret('abc', 'abd')).toBe(false);
    expect(verifyWebhookSecret('abc', 'abcd')).toBe(false);
    expect(verifyWebhookSecret('', 'abcd')).toBe(false);
    expect(verifyWebhookSecret('abcd', '')).toBe(false);
  });

  test('unauthenticated requests to account-scoped endpoints stay blocked', async () => {
    const app = createApp(new ProjectStore(root), { token: 'tok' });
    await request(app).get('/api/monetization/status').expect(401);
    await request(app).get('/api/monetization/config').expect(401);
  });
});
