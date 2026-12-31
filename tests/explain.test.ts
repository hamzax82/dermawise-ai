/**
 * AI explanations, with OpenRouter replaced by a stand-in so a run costs nothing. Needs the database:
 *   npm run test:ai
 * It creates throwaway accounts and deletes them at the end.
 */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { and, inArray, isNotNull, isNull } from 'drizzle-orm';

import { getDb, products, users } from '../src/server/db';
import { explain } from '../src/server/explain';
import { getPlan } from '../src/server/premium';
import { analyzeFor, toProduct } from '../src/server/products';
import type { SkinProfile } from '../src/shared/types';

process.loadEnvFile('.env');
// The real key is replaced before anything runs, so no request here could be billed even by mistake.
process.env.OPENROUTER_API_KEY = 'test-key';

const profile: SkinProfile = { skinType: 'dry', concerns: ['dryness'], sensitivities: [], customSensitivities: [] };
const NAME = 'Test Explain';
const ids: string[] = [];
const sent: { url: string; body: any; raw: string }[] = [];
let reply: () => Response;

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const raw = String(init?.body);
  sent.push({ url: String(input), body: JSON.parse(raw), raw });
  return reply();
};
const says = (content: string, finish_reason = 'stop') => () => Response.json({ choices: [{ finish_reason, message: { content } }] });

after(async () => {
  globalThis.fetch = realFetch;
  if (ids.length) await getDb().delete(users).where(inArray(users.id, ids));
  await getDb().$client.end();
});

async function setUp() {
  sent.length = 0;
  const email = `test-explain-${crypto.randomUUID()}@example.com`;
  const [[row], [{ id }]] = await Promise.all([
    getDb().select().from(products).where(and(isNotNull(products.ingredientsText), isNull(products.createdBy))).orderBy(products.id).limit(1),
    getDb().insert(users).values({ name: NAME, email, passwordHash: 'x' }).returning({ id: users.id }),
  ]);
  ids.push(id);
  const analysis = await analyzeFor(row, profile);
  assert.notEqual(analysis.verdict, 'unknown');
  return { id, email, run: () => explain(id, toProduct(row), analysis, profile), used: async () => (await getPlan({ id, name: NAME, email })).explanationsUsed };
}

test('asks only the chosen model, sends no personal details and pays once per result', async () => {
  const { id, email, run, used } = await setUp();
  reply = says(' Suits dry skin. ');
  assert.deepEqual(await run(), { text: 'Suits dry skin.', source: 'ai' });
  assert.deepEqual(await run(), { text: 'Suits dry skin.', source: 'ai' });
  assert.equal(sent.length, 1, 'the second tap must use the stored text');
  assert.equal(await used(), 1);

  const [{ url, body, raw }] = sent;
  assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(body.model, 'meta/muse-ember-1.1');
  assert.equal(body.models, undefined, 'no other model may be named as a fallback');
  assert.equal(body.provider.data_collection, 'deny');
  for (const secret of [NAME, email, id]) assert.ok(!raw.includes(secret));
});

test('falls back to the built-in text without using up a free explanation', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { run, used } = await setUp();
  const cases: [string, () => Response, number][] = [
    ['no credit left', () => Response.json({ error: { code: 402 } }, { status: 402 }), 1],
    ['cut off', says('Half a sen', 'length'), 1],
    ['service down, tried twice', () => new Response('no', { status: 503 }), 2],
  ];
  for (const [name, answer, calls] of cases) {
    sent.length = 0;
    reply = answer;
    assert.equal((await run()).source, 'rules', name);
    assert.equal(sent.length, calls, name);
  }
  assert.equal(await used(), 0);
});
