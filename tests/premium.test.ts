/**
 * Premium and payment rules, with Safepay replaced by a stand-in so no keys are needed. Needs the database:
 *   npm run test:premium
 * It creates throwaway accounts and deletes them at the end.
 */
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { after, describe, test } from 'node:test';

import { eq, inArray } from 'drizzle-orm';

import { aiUsage, getDb, payments, users } from '../src/server/db';
import { DEMO_EMAIL } from '../src/server/demo';
import { getPlan, settlePayments, startCheckout, takeExplanation } from '../src/server/premium';
import { PREMIUM } from '../src/shared/constants';
import type { User } from '../src/shared/types';

process.loadEnvFile('.env');
process.env.SAFEPAY_API_KEY = 'sec_test';
process.env.SAFEPAY_SECRET_KEY = 'secret_test';

const DAY = 86_400_000;
const PRICE = PREMIUM.priceRupees * 100;
/** What the stand-in says about payments. `nested` is the second answer shape in Safepay's docs. */
const fresh = () => ({
  state: 'TRACKER_STARTED', amount: PRICE, currency: 'PKR', environment: 'sandbox', nested: false, down: false,
  sent: [] as { url: string; headers: Record<string, string>; body: any }[],
});
type Safepay = ReturnType<typeof fresh>;
/** Tests run side by side, so each one has its own stand-in and its own account. */
const current = new AsyncLocalStorage<Safepay>();

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input);
  const safepay = current.getStore();
  assert.ok(safepay, 'called outside a test');
  assert.ok(url.startsWith('https://sandbox.api.getsafepay.com/'), `only the sandbox may be called, not ${url}`);
  safepay.sent.push({ url, headers: init?.headers as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : null });
  if (safepay.down) return new Response('no', { status: 503 });
  if (url.endsWith('/order/payments/v3/')) {
    return Response.json({ data: { tracker: { token: `track_${crypto.randomUUID()}`, environment: 'sandbox', state: 'TRACKER_STARTED' } } });
  }
  if (url.endsWith('/client/passport/v1/token')) return Response.json({ data: 'passport+/=' });
  const tracker = {
    token: url.split('/').pop(),
    environment: safepay.environment,
    state: safepay.state,
    purchase_totals: { quote_amount: { currency: safepay.currency, amount: safepay.amount } },
  };
  return Response.json({ data: safepay.nested ? { tracker } : tracker });
};

const people: User[] = [];
async function person(): Promise<User> {
  const email = `test-premium-${crypto.randomUUID()}@example.com`;
  const [row] = await getDb().insert(users).values({ name: 'Test Premium', email, passwordHash: 'x' }).returning({ id: users.id });
  const user = { id: row.id, name: 'Test Premium', email };
  people.push(user);
  return user;
}
const check = (name: string, run: (user: User, safepay: Safepay) => Promise<void>) =>
  test(name, () => {
    const safepay = fresh();
    return current.run(safepay, async () => run(await person(), safepay));
  });
after(async () => {
  globalThis.fetch = realFetch;
  if (people.length) await getDb().delete(users).where(inArray(users.id, people.map((p) => p.id)));
  await getDb().$client.end();
});

const daysLeft = async (user: User) => {
  const { premiumUntil } = await getPlan(user);
  return premiumUntil ? Math.round((Date.parse(premiumUntil) - Date.now()) / DAY) : 0;
};

describe('premium', { concurrency: 6 }, () => {
  check('checkout sends the server price and no personal details', async (user, safepay) => {
    const url = new URL(await startCheckout(user, 'http://localhost:8081/premium'));
    assert.equal(url.origin + url.pathname, 'https://sandbox.api.getsafepay.com/embedded/');
    assert.equal(url.searchParams.get('tbt'), 'passport+/=');
    assert.equal(url.searchParams.get('environment'), 'sandbox');
    assert.equal(url.searchParams.get('redirect_url'), 'http://localhost:8081/premium');
    assert.equal(safepay.sent[0].body.amount, PRICE);
    assert.equal(safepay.sent[0].body.currency, 'PKR');
    assert.equal(safepay.sent[0].headers['X-SFPY-MERCHANT-SECRET'], 'secret_test');
    assert.ok(!url.href.includes('secret_test'));
    assert.ok(!JSON.stringify(safepay.sent).includes(user.email) && !JSON.stringify(safepay.sent).includes(user.id));
  });

  check('an unpaid or cancelled payment does not give Premium', async (user, safepay) => {
    await startCheckout(user, 'http://x/premium');
    assert.deepEqual(await settlePayments(user.id), { result: 'pending' });
    assert.equal(await daysLeft(user), 0);
    safepay.state = 'TRACKER_CANCELLED';
    assert.deepEqual(await settlePayments(user.id), { result: 'failed' });
    assert.deepEqual(await settlePayments(user.id), { result: 'none' });
    assert.equal(await daysLeft(user), 0);
  });

  check('a paid payment gives 30 days exactly once, however often it is checked', async (user, safepay) => {
    await startCheckout(user, 'http://x/premium');
    safepay.state = 'TRACKER_ENDED';
    await Promise.all(Array.from({ length: 5 }, () => settlePayments(user.id)));
    assert.equal(await daysLeft(user), PREMIUM.days);
    assert.deepEqual(await settlePayments(user.id), { result: 'none' });
    assert.equal(await daysLeft(user), PREMIUM.days);
    await assert.rejects(startCheckout(user, 'http://x/premium'), /already have Premium/);
  });

  check('both answer shapes in the Safepay docs are understood', async (user, safepay) => {
    await startCheckout(user, 'http://x/premium');
    Object.assign(safepay, { state: 'TRACKER_ENDED', nested: true });
    assert.deepEqual(await settlePayments(user.id), { result: 'paid' });
  });

  check('two payments that both went through are both counted', async (user, safepay) => {
    await startCheckout(user, 'http://x/premium');
    await startCheckout(user, 'http://x/premium');
    safepay.state = 'TRACKER_ENDED';
    await settlePayments(user.id);
    assert.equal(await daysLeft(user), PREMIUM.days * 2);
  });

  check('a payment for the wrong amount, currency or environment is refused', async (user, safepay) => {
    for (const wrong of [{ amount: 100 }, { currency: 'USD' }, { environment: 'production' }]) {
      await startCheckout(user, 'http://x/premium');
      Object.assign(safepay, { state: 'TRACKER_ENDED', ...wrong });
      assert.deepEqual(await settlePayments(user.id), { result: 'failed' }, JSON.stringify(wrong));
      Object.assign(safepay, { state: 'TRACKER_STARTED', amount: PRICE, currency: 'PKR', environment: 'sandbox' });
    }
    assert.equal(await daysLeft(user), 0);
  });

  check('when Safepay is down the payment is kept and can be confirmed later', async (user, safepay) => {
    await startCheckout(user, 'http://x/premium');
    safepay.down = true;
    await assert.rejects(settlePayments(user.id), /could not reach the payment service/);
    Object.assign(safepay, { down: false, state: 'TRACKER_ENDED' });
    assert.deepEqual(await settlePayments(user.id), { result: 'paid' });
  });

  check('one person’s payment does nothing for another', async (user, safepay) => {
    await startCheckout(user, 'http://x/premium');
    safepay.state = 'TRACKER_ENDED';
    const other = await person();
    assert.deepEqual(await settlePayments(other.id), { result: 'none' });
    assert.equal((await getPlan(other)).premiumUntil, null);
  });

  check('Premium ends', async (user, safepay) => {
    await startCheckout(user, 'http://x/premium');
    safepay.state = 'TRACKER_ENDED';
    await settlePayments(user.id);
    await getDb().update(payments).set({ premiumUntil: new Date(Date.now() - 1000) }).where(eq(payments.userId, user.id));
    assert.equal((await getPlan(user)).premiumUntil, null);
  });

  check('the shared demo account cannot pay', async (user, safepay) => {
    await assert.rejects(startCheckout({ ...user, email: DEMO_EMAIL }, 'http://x/premium'), /demo account is shared/);
    assert.equal(safepay.sent.length, 0);
  });

  check('free accounts get 5 AI explanations a month, even when asking all at once', async (user, safepay) => {
    const results = await Promise.all(Array.from({ length: 8 }, () => takeExplanation(user.id)));
    assert.equal(results.filter(Boolean).length, PREMIUM.freeExplanations);
    assert.equal((await getPlan(user)).explanationsUsed, PREMIUM.freeExplanations);
    // One the AI did not deliver is given back.
    await results.find(Boolean)!();
    assert.ok(await takeExplanation(user.id));
    assert.equal(await takeExplanation(user.id), null);
    // A new month starts from zero.
    await getDb().update(aiUsage).set({ month: '2000-01' }).where(eq(aiUsage.userId, user.id));
    assert.ok(await takeExplanation(user.id));
  });

  check('Premium has no monthly limit', async (user, safepay) => {
    for (let i = 0; i < PREMIUM.freeExplanations; i++) await takeExplanation(user.id);
    assert.equal(await takeExplanation(user.id), null);
    await startCheckout(user, 'http://x/premium');
    safepay.state = 'TRACKER_ENDED';
    await settlePayments(user.id);
    for (let i = 0; i < 3; i++) assert.ok(await takeExplanation(user.id));
  });
});
