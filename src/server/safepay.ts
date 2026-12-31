import { z } from 'zod';

import { HttpError } from './http';

/**
 * Safepay's test environment. No card is ever charged there. The address is fixed on purpose: taking
 * real money needs a deliberate code change, not just different keys.
 */
const SANDBOX = 'https://sandbox.api.getsafepay.com';

const keys = () => ({ api: process.env.SAFEPAY_API_KEY, secret: process.env.SAFEPAY_SECRET_KEY });
export const safepayEnabled = () => Boolean(keys().api && keys().secret);

async function call<T extends z.ZodType>(method: 'GET' | 'POST', path: string, schema: T, body?: unknown): Promise<z.infer<T>> {
  const { secret } = keys();
  if (!secret) throw new HttpError(503, 'Payments are not set up on this server yet.');
  const unavailable = new HttpError(502, 'We could not reach the payment service. Please try again in a moment.');
  let response: Response;
  try {
    response = await fetch(SANDBOX + path, {
      method,
      headers: { 'X-SFPY-MERCHANT-SECRET': secret, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    console.error(`Safepay ${method} ${path} failed:`, error);
    throw unavailable;
  }
  if (!response.ok) {
    console.error(
      response.status === 401
        ? 'Safepay rejected the keys. Check SAFEPAY_API_KEY and SAFEPAY_SECRET_KEY, and that both come from the sandbox dashboard.'
        : `Safepay ${method} ${path} answered ${response.status}: ${(await response.text()).slice(0, 300)}`,
    );
    throw unavailable;
  }
  const parsed = schema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) {
    console.error(`Safepay ${method} ${path} sent an answer we do not understand:`, parsed.error.message);
    throw unavailable;
  }
  return parsed.data;
}

const Created = z.object({ data: z.object({ tracker: z.object({ token: z.string().min(1), environment: z.literal('sandbox') }) }) });
const Passport = z.object({ data: z.string().min(1) });

/** Opens a payment at Safepay. Nothing about the buyer is sent: Safepay's own page asks for what it needs. */
export async function createPayment(payment: { orderId: string; amount: number; currency: string }): Promise<string> {
  const { data } = await call('POST', '/order/payments/v3/', Created, {
    merchant_api_key: keys().api,
    intent: 'CYBERSOURCE',
    mode: 'payment',
    currency: payment.currency,
    amount: payment.amount,
    metadata: { source: 'dermawise', order_id: payment.orderId },
  });
  return data.tracker.token;
}

/** The address of Safepay's payment page. Card details are typed there and never reach this app. */
export async function checkoutUrl(tracker: string, returnUrl: string): Promise<string> {
  const { data: tbt } = await call('POST', '/client/passport/v1/token', Passport);
  const query = new URLSearchParams({ environment: 'sandbox', tracker, tbt, source: 'hosted', redirect_url: returnUrl, cancel_url: returnUrl });
  return `${SANDBOX}/embedded/?${query}`;
}

const Tracker = z.object({
  token: z.string(),
  environment: z.string(),
  state: z.string(),
  purchase_totals: z.object({ quote_amount: z.object({ currency: z.string(), amount: z.coerce.number() }) }),
});
// Safepay's docs show the tracker both directly under `data` and one level deeper.
const Fetched = z.object({ data: z.union([Tracker, z.object({ tracker: Tracker }).transform((d) => d.tracker)]) });

const DEAD = ['TRACKER_CANCELLED', 'TRACKER_EXPIRED', 'TRACKER_REVERSED', 'TRACKER_VOIDED', 'TRACKER_REFUNDED'];

/** Asks Safepay what happened to a payment. It only counts as paid if the amount is the one we asked for. */
export async function paymentStatus(payment: { tracker: string; amount: number; currency: string }): Promise<'paid' | 'pending' | 'failed'> {
  const { data } = await call('GET', `/reporter/api/v1/payments/${encodeURIComponent(payment.tracker)}`, Fetched);
  if (DEAD.includes(data.state)) return 'failed';
  if (data.state !== 'TRACKER_ENDED') return 'pending';
  const { currency, amount } = data.purchase_totals.quote_amount;
  if (data.token !== payment.tracker || data.environment !== 'sandbox' || currency !== payment.currency || amount !== payment.amount) {
    console.error(`Safepay payment ${payment.tracker} is paid but does not match our record. Premium was not granted.`);
    return 'failed';
  }
  return 'paid';
}
