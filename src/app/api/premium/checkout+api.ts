import { origin } from 'expo-server';
import { z } from 'zod';

import { requireUser } from '@/server/auth';
import { rateLimit, readBody, route } from '@/server/http';
import { startCheckout } from '@/server/premium';

/** `appUrl` is the phone app's own link. The website leaves it out and is sent back to its Premium page. */
const Body = z.object({ appUrl: z.string().max(500).optional() });

export const POST = route(async (request) => {
  const user = await requireUser(request);
  const { appUrl } = await readBody(request, Body);
  rateLimit(`checkout:${user.id}`, 10, 60 * 60_000);
  const base = origin() ?? new URL(request.url).origin;
  return { url: await startCheckout(user, appUrl ? `${base}/api/premium/return?to=${encodeURIComponent(appUrl)}` : `${base}/premium`) };
});
