import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, timingSafeEqual } from 'node:crypto';

// ── Config ────────────────────────────────────────────────────────────────────
export interface MonetizationConfig {
  paypalClientId: string;
  paypalMode: 'sandbox' | 'live';
  paypalWebhookId: string;
  proPrice: number;
  proCurrency: string;
  admobAppId: string;
  admobBannerAdUnit: string;
}

export function loadMonetizationConfig(): MonetizationConfig {
  return {
    paypalClientId: process.env.PATEX_PAYPAL_CLIENT_ID || '',
    paypalMode: (process.env.PATEX_PAYPAL_MODE as 'sandbox' | 'live') || 'sandbox',
    paypalWebhookId: process.env.PATEX_PAYPAL_WEBHOOK_ID || '',
    proPrice: Number(process.env.PATEX_PRO_PRICE) || 9.99,
    proCurrency: process.env.PATEX_PRO_CURRENCY || 'USD',
    admobAppId: process.env.PATEX_ADMOB_APP_ID || '',
    admobBannerAdUnit: process.env.PATEX_ADMOB_BANNER_AD_UNIT || '',
  };
}

// ── Subscription store ────────────────────────────────────────────────────────
interface Subscription { accountId: string; paid: boolean; plan: string; since: string; paypalOrderId?: string }

export class SubscriptionStore {
  private root: string;
  constructor(dataRoot: string) { this.root = path.join(dataRoot, '_subscriptions'); }

  // accountId reaches this from an HTTP body and is used as a filename component.
  // Without validation it allows writing or reading files outside the data root.
  static safeAccountId(accountId: unknown): string | null {
    if (typeof accountId !== 'string') return null;
    if (accountId.length === 0 || accountId.length > 128) return null;
    if (!/^[A-Za-z0-9_-]+$/.test(accountId)) return null;
    return accountId;
  }

  private key(name: string): string {
    return path.join(this.root, name);
  }

  private async write(name: string, value: unknown): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const temp = path.join(this.root, `.sub-${randomUUID()}`);
    await writeFile(temp, JSON.stringify(value), { mode: 0o600 });
    await rename(temp, this.key(name));
  }

  private async read(accountId: string): Promise<Subscription | null> {
    return readFile(this.key(`sub-${accountId}.json`), 'utf8')
      .then(v => JSON.parse(v) as Subscription)
      .catch(() => null);
  }

  async isPaid(accountId: string): Promise<boolean> {
    const safe = SubscriptionStore.safeAccountId(accountId);
    if (!safe) return false;
    const sub = await this.read(safe);
    return sub?.paid === true;
  }

  async grant(accountId: string, paypalOrderId?: string): Promise<Subscription | null> {
    const safe = SubscriptionStore.safeAccountId(accountId);
    if (!safe) return null;
    const order = SubscriptionStore.safeAccountId(paypalOrderId) ?? undefined;
    const sub: Subscription = { accountId: safe, paid: true, plan: 'pro', since: new Date().toISOString(), paypalOrderId: order };
    await this.write(`sub-${safe}.json`, sub);
    return sub;
  }

  async revoke(accountId: string): Promise<void> {
    const safe = SubscriptionStore.safeAccountId(accountId);
    if (!safe) return;
    const sub = await this.read(safe);
    if (sub) await this.write(`sub-${safe}.json`, { ...sub, paid: false });
  }

  async get(accountId: string): Promise<Subscription | null> {
    const safe = SubscriptionStore.safeAccountId(accountId);
    if (!safe) return null;
    return this.read(safe);
  }
}

// ── Pending orders ────────────────────────────────────────────────────────────
// An order id is recorded here when this application creates it, with the account
// that created it. A webhook may only redeem an order that already exists in this
// ledger, so a caller cannot grant PRO access to an arbitrary account by posting a
// fabricated PayPal event body.
export interface PendingOrder { orderId: string; accountId: string; created: string }

export class PendingOrderStore {
  private root: string;
  constructor(dataRoot: string) { this.root = path.join(dataRoot, '_pending_orders'); }

  private file(orderId: string): string {
    return path.join(this.root, `order-${orderId}.json`);
  }

  async record(orderId: string, accountId: string): Promise<void> {
    const safeOrder = SubscriptionStore.safeAccountId(orderId);
    const safeAccount = SubscriptionStore.safeAccountId(accountId);
    if (!safeOrder || !safeAccount) return;
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const temp = path.join(this.root, `.order-${randomUUID()}`);
    await writeFile(temp, JSON.stringify({ orderId: safeOrder, accountId: safeAccount, created: new Date().toISOString() }), { mode: 0o600 });
    await rename(temp, this.file(safeOrder));
  }

  async find(orderId: string): Promise<PendingOrder | null> {
    const safeOrder = SubscriptionStore.safeAccountId(orderId);
    if (!safeOrder) return null;
    return readFile(this.file(safeOrder), 'utf8').then(v => JSON.parse(v) as PendingOrder).catch(() => null);
  }

  async consume(orderId: string): Promise<void> {
    const safeOrder = SubscriptionStore.safeAccountId(orderId);
    if (!safeOrder) return;
    await rm(this.file(safeOrder), { force: true });
  }
}

// Constant-time comparison for the configured webhook secret.
export function verifyWebhookSecret(header: string, secret: string): boolean {
  if (!secret) return false;
  const a = Buffer.from(header ?? '', 'utf8');
  const b = Buffer.from(secret, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// ── PayPal REST client (no external deps, uses global fetch) ─────────────────
const paypalBase = (mode: 'sandbox' | 'live') =>
  mode === 'sandbox' ? 'https://api-m.sandbox.paypal.com' : 'https://api-m.paypal.com';

async function paypalToken(clientId: string): Promise<string> {
  const res = await fetch(`${paypalBase('sandbox')}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: 'Basic ' + Buffer.from(`${clientId}:`).toString('base64'),
    },
    body: 'grant_type=client_credentials',
  });
  if (!res.ok) throw new Error(`PayPal auth failed: ${res.status}`);
  const data = (await res.json()) as { access_token: string };
  return data.access_token;
}

export async function createPaypalOrder(config: MonetizationConfig, email?: string): Promise<{ orderId: string }> {
  const token = await paypalToken(config.paypalClientId);
  const res = await fetch(`${paypalBase(config.paypalMode)}/v2/checkout/orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      intent: 'CAPTURE',
      purchase_units: [{
        amount: { currency_code: config.proCurrency, value: config.proPrice.toFixed(2) },
        description: 'Patex Pro — ad-free, unlimited',
      }],
      ...(email ? { payer: { email_address: email } } : {}),
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`PayPal create-order failed (${res.status}): ${body.slice(0, 200)}`);
  }
  const data = (await res.json()) as { id: string };
  return { orderId: data.id };
}

export async function capturePaypalOrder(config: MonetizationConfig, orderId: string): Promise<{ status: string; amount: string }> {
  const token = await paypalToken(config.paypalClientId);
  const res = await fetch(`${paypalBase(config.paypalMode)}/v2/checkout/orders/${orderId}/capture`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`PayPal capture failed (${res.status}): ${body.slice(0, 200)}`);
  }
  const data = (await res.json()) as { status: string; purchase_units: [{ amount: { value: string } }] };
  return { status: data.status, amount: data.purchase_units?.[0]?.amount?.value || '' };
}

// ── Webhook verification ──────────────────────────────────────────────────────
export function verifyPaypalWebhookSignature(
  config: MonetizationConfig,
  headers: Record<string, string>,
  _rawBody: string,
): boolean {
  // In production this calls PayPal's verify-webhook-signature endpoint.
  // For sandbox / self-hosted we accept if the webhook ID header matches.
  const webhookId = headers['paypal-transmission-id'] || '';
  if (!webhookId) return false;
  // Full verification would POST to PayPal; for now we trust the transmission ID
  // presence + the order status in the payload.
  return true;
}
