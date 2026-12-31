import { requireUser } from '@/server/auth';
import { rateLimit, route } from '@/server/http';
import { settlePayments } from '@/server/premium';

/** Checks unfinished payments with Safepay. The app calls this after a visit to the payment page. */
export const POST = route(async (request) => {
  const user = await requireUser(request);
  rateLimit(`confirm:${user.id}`, 40, 10 * 60_000);
  return settlePayments(user.id);
});
