import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Linking from 'expo-linking';
import * as WebBrowser from 'expo-web-browser';
import { Platform, StyleSheet, View } from 'react-native';

import { api } from '@/lib/api';
import { useMe } from '@/lib/session';
import { PREMIUM } from '@/shared/constants';
import type { PaymentResult } from '@/shared/types';
import { Button, Card, ErrorText, Icon, Loading, Screen, Txt } from '@/ui/kit';
import { color } from '@/ui/theme';

const FREE = [
  'Product checks, scores and warnings',
  'Search, barcode scan, saved products and history',
  `${PREMIUM.freeExplanations} AI explanations a month`,
];
const PAID = ['Everything in Free', 'AI explanations with no monthly limit'];

const Plan = ({ name, price, items, current }: { name: string; price: string; items: string[]; current: boolean }) => (
  <Card style={[{ gap: 10 }, current && { borderColor: color.teal, borderWidth: 2 }]}>
    <View style={s.planHead}>
      <Txt kind="title" style={{ flex: 1 }}>
        {name}
      </Txt>
      {current ? (
        <Txt kind="label" tint={color.teal}>
          Your plan
        </Txt>
      ) : null}
    </View>
    <Txt kind="strong">{price}</Txt>
    {items.map((item) => (
      <View key={item} style={s.item}>
        <Icon name="check" size={20} tint={color.teal} />
        <Txt style={{ flex: 1 }}>{item}</Txt>
      </View>
    ))}
  </Card>
);

export default function Premium() {
  const client = useQueryClient();
  const me = useMe().data;
  // Runs whenever this screen opens, which is also where the payment page sends people back to.
  const check = useQuery({
    queryKey: ['payment'],
    queryFn: async () => {
      const answer = await api<PaymentResult>('POST', '/premium/confirm');
      if (answer.result === 'paid') await client.invalidateQueries({ queryKey: ['me'] });
      return answer;
    },
    staleTime: 0,
    gcTime: 0,
  });
  const pay = useMutation({
    mutationFn: async () => {
      if (Platform.OS === 'web') {
        const { url } = await api<{ url: string }>('POST', '/premium/checkout', {});
        window.location.assign(url);
        return;
      }
      const appUrl = Linking.createURL('/premium');
      const { url } = await api<{ url: string }>('POST', '/premium/checkout', { appUrl });
      await WebBrowser.openAuthSessionAsync(url, appUrl);
      // However the browser was closed, only Safepay knows whether the payment went through.
      await check.refetch();
    },
    // The server refuses when an earlier payment already made this account Premium. Show that.
    onError: () => client.invalidateQueries({ queryKey: ['me'] }),
  });

  if (!me) return <Loading />;
  const { plan, aiEnabled } = me;
  const until = plan.premiumUntil
    ? new Date(plan.premiumUntil).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })
    : null;

  return (
    <Screen back title="Premium">
      {until ? (
        <Card style={{ gap: 4, backgroundColor: color.mint, borderColor: color.mint }}>
          <Txt kind="heading">You have Premium</Txt>
          <Txt>It lasts until {until} and does not renew by itself.</Txt>
        </Card>
      ) : check.data?.result === 'pending' ? (
        <Card style={{ gap: 10 }}>
          <Txt kind="heading">Waiting for a payment</Txt>
          <Txt>Safepay has not confirmed the payment you started. If you finished it, check again in a moment. If you did not, you can start over below.</Txt>
          <Button title="Check again" kind="secondary" busy={check.isFetching} onPress={() => check.refetch()} />
        </Card>
      ) : check.data?.result === 'failed' ? (
        <ErrorText>The last payment was cancelled or did not go through. You can try again below.</ErrorText>
      ) : null}
      {until ? null : <ErrorText>{check.error?.message}</ErrorText>}

      <Plan name="Free" price="Rs 0" items={FREE} current={!until} />
      <Plan name="Premium" price={`Rs ${PREMIUM.priceRupees} for ${PREMIUM.days} days`} items={PAID} current={Boolean(until)} />

      {until ? null : (
        <>
          <Txt tint={color.muted}>
            {aiEnabled
              ? `You have used ${plan.explanationsUsed} of ${PREMIUM.freeExplanations} free AI explanations this month.`
              : 'AI explanations are switched off on this server, so Premium adds nothing yet.'}
          </Txt>
          {plan.checkout === 'ready' ? (
            <>
              <View style={s.test}>
                <Txt kind="heading" tint={color.amber}>
                  Test mode
                </Txt>
                <Txt>No real money is taken. Pay with a Safepay test card. Do not enter a real card.</Txt>
              </View>
              <Button title="Upgrade to Premium" busy={pay.isPending} onPress={() => pay.mutate()} />
              <Txt kind="small">You pay on Safepay’s page. DermaWise never sees your card number. One payment covers {PREMIUM.days} days.</Txt>
            </>
          ) : (
            <Txt>
              {plan.checkout === 'demo'
                ? 'This demo account is shared, so it cannot buy Premium. Sign out and create your own account to upgrade.'
                : 'Payments are not set up on this server yet.'}
            </Txt>
          )}
          <ErrorText>{pay.error?.message}</ErrorText>
        </>
      )}
      <Txt kind="small">Premium never changes a score, and warnings about ingredients you avoid are free for everyone.</Txt>
    </Screen>
  );
}

const s = StyleSheet.create({
  planHead: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  item: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  test: { backgroundColor: color.amberBg, borderRadius: 16, padding: 16, gap: 4 },
});
