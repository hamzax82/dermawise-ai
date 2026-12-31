import { randomUUID } from 'node:crypto';

import { and, desc, eq, gt, lt, max, sql } from 'drizzle-orm';

import { PREMIUM } from '../shared/constants';
import type { PaymentResult, Plan, User } from '../shared/types';
import { aiUsage, getDb, payments, users } from './db';
import { DEMO_EMAIL } from './demo';
import { HttpError } from './http';
import { checkoutUrl, createPayment, paymentStatus, safepayEnabled } from './safepay';

const DAY = 86_400_000;
const thisMonth = () => new Date().toISOString().slice(0, 7);

type Reader = Pick<ReturnType<typeof getDb>, 'select'>;
async function premiumUntil(userId: string, db: Reader = getDb()): Promise<Date | null> {
  const [row] = await db
    .select({ until: max(payments.premiumUntil) })
    .from(payments)
    .where(and(eq(payments.userId, userId), eq(payments.status, 'paid')));
  return row.until && row.until > new Date() ? row.until : null;
}

export async function getPlan(user: User): Promise<Plan> {
  const [until, [usage]] = await Promise.all([
    premiumUntil(user.id),
    getDb().select({ used: aiUsage.used }).from(aiUsage).where(and(eq(aiUsage.userId, user.id), eq(aiUsage.month, thisMonth()))),
  ]);
  return {
    premiumUntil: until?.toISOString() ?? null,
    explanationsUsed: usage?.used ?? 0,
    checkout: user.email === DEMO_EMAIL ? 'demo' : safepayEnabled() ? 'ready' : 'not_set_up',
  };
}

/** Opens a payment and returns the address of the page to pay on. */
export async function startCheckout(user: User, returnUrl: string): Promise<string> {
  // Everyone shares the demo account, so one payment would make every visitor Premium.
  if (user.email === DEMO_EMAIL) throw new HttpError(403, 'The demo account is shared. Create your own account to get Premium.');
  if (!safepayEnabled()) throw new HttpError(503, 'Payments are not set up on this server yet.');
  // An earlier payment may have gone through without the app hearing about it. Do not take a second one.
  // If Safepay cannot say, carry on: whatever was paid is still counted later.
  await settlePayments(user.id).catch(() => {});
  if (await premiumUntil(user.id)) throw new HttpError(409, 'You already have Premium.');

  const payment = { id: randomUUID(), amount: PREMIUM.priceRupees * 100, currency: 'PKR' };
  const tracker = await createPayment({ ...payment, orderId: payment.id });
  await getDb().insert(payments).values({ ...payment, userId: user.id, tracker });
  return checkoutUrl(tracker, returnUrl);
}

/**
 * Asks Safepay about this user's unfinished payments and starts Premium for the ones that were paid.
 * This is the only way to become Premium: coming back from the payment page proves nothing by itself.
 */
export async function settlePayments(userId: string): Promise<PaymentResult> {
  const db = getDb();
  const open = await db
    .select()
    .from(payments)
    .where(and(eq(payments.userId, userId), eq(payments.status, 'pending'), gt(payments.createdAt, new Date(Date.now() - 7 * DAY))))
    .orderBy(desc(payments.createdAt))
    .limit(10);
  if (!open.length) return { result: 'none' };

  const answers = await Promise.allSettled(open.map((p) => paymentStatus(p)));
  const statuses = answers.map((a) => (a.status === 'fulfilled' ? a.value : null));
  for (const [i, payment] of open.entries()) {
    if (statuses[i] === 'paid') await grant(userId, payment.id);
    else if (statuses[i] === 'failed') {
      await db.update(payments).set({ status: 'failed' }).where(and(eq(payments.id, payment.id), eq(payments.status, 'pending')));
    }
  }
  if (statuses.includes('paid')) return { result: 'paid' };
  // Otherwise the newest payment is the one the user just came back from.
  if (answers[0].status === 'rejected') throw answers[0].reason;
  return { result: answers[0].value };
}

async function grant(userId: string, paymentId: string) {
  await getDb().transaction(async (tx) => {
    // Locking the user makes simultaneous checks take turns, so one payment never counts twice.
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update');
    const [payment] = await tx
      .select({ id: payments.id })
      .from(payments)
      .where(and(eq(payments.id, paymentId), eq(payments.status, 'pending')));
    if (!payment) return;
    const start = (await premiumUntil(userId, tx)) ?? new Date();
    await tx
      .update(payments)
      .set({ status: 'paid', paidAt: new Date(), premiumUntil: new Date(start.getTime() + PREMIUM.days * DAY) })
      .where(eq(payments.id, paymentId));
  });
}

/**
 * Takes one AI explanation from the monthly allowance. Returns null when none are left, or a function
 * that gives it back if the AI does not deliver. Premium has no monthly limit.
 */
export async function takeExplanation(userId: string): Promise<(() => Promise<void>) | null> {
  if (await premiumUntil(userId)) return async () => {};
  const db = getDb();
  const month = thisMonth();
  const taken = await db
    .insert(aiUsage)
    .values({ userId, month, used: 1 })
    .onConflictDoUpdate({
      target: [aiUsage.userId, aiUsage.month],
      set: { used: sql`${aiUsage.used} + 1` },
      setWhere: lt(aiUsage.used, PREMIUM.freeExplanations),
    })
    .returning({ used: aiUsage.used });
  if (!taken.length) return null;
  return async () => {
    await db.update(aiUsage).set({ used: sql`${aiUsage.used} - 1` }).where(and(eq(aiUsage.userId, userId), eq(aiUsage.month, month)));
  };
}
