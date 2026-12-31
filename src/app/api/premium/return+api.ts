/**
 * Where Safepay sends a phone's browser after the payment page. It hands over to the app through the
 * app's own link. Only app links are followed, so this cannot be used to send people to other sites.
 */
export function GET(request: Request) {
  const to = new URL(request.url).searchParams.get('to') ?? '';
  if (!/^(dermawise|exps?):\/\//.test(to)) return new Response('You can close this page and return to DermaWise.', { status: 400 });
  return new Response(null, { status: 302, headers: { Location: to, 'Cache-Control': 'no-store' } });
}
