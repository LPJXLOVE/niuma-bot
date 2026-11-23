import assert from 'node:assert/strict';
import { it } from 'node:test';
import { fetchGrokSharePreview, parseGrokShareLink } from '../src/lib/grok-share-link.js';

const id = 'Abc123456789012345678';
const url = `https://x.ai/bot/${id}`;
const appUrl = `grokbot://app/v1/bot-template?id=${id}`;
const preview = `<meta property="og:url" content="${url}">
  <article><h1 title="R&amp;D">R&amp;D</h1><p>by Team</p>
  <p title="Test &quot;quotes&quot; and &amp; entities">Intro</p><a href="${appUrl}">Add to Grok Bot</a></article>`;

it('recognizes Grok Bot web and app links without treating Niuma Bot links as Grok links', () => {
  assert.equal(parseGrokShareLink(`${url}?utm_source=test#share`), id);
  assert.equal(parseGrokShareLink(appUrl), id);
  assert.equal(parseGrokShareLink('https://openbot.example/api/share/templates/abcdefgh123'), null);
  assert.equal(parseGrokShareLink(`https://x.ai.example/bot/${id}`), null);
  for (const bad of [`http://x.ai/bot/${id}`, `https://x.ai:8888/bot/${id}`, `https://user@x.ai/bot/${id}`, 'grokbot://app/v1/settings?id=update-computer']) {
    assert.throws(() => parseGrokShareLink(bad), { statusCode: 400 });
  }
});

it('imports the full public introduction as plain text from the canonical share page', async () => {
  const result = await fetchGrokSharePreview(id, async (target, options) => {
    assert.equal(target, url);
    assert.equal(options?.redirect, 'manual');
    return new Response(preview, { headers: { 'Content-Type': 'text/html' } });
  });
  assert.deepEqual(result, { source: 'grok-bot-public', name: 'R&D', description: 'Test "quotes" and & entities' });
});

it('rejects private, redirected, unrecognized, and oversized responses', async () => {
  await assert.rejects(fetchGrokSharePreview(id, async () => new Response(null, { status: 403 })), { statusCode: 404 });
  await assert.rejects(fetchGrokSharePreview(id, async () => Response.redirect('https://example.com')), { statusCode: 404 });
  await assert.rejects(fetchGrokSharePreview(id, async () => new Response('<article><h1>Login</h1></article>', { headers: { 'Content-Type': 'text/html' } })), { statusCode: 404 });
  await assert.rejects(fetchGrokSharePreview(id, async () => new Response('a'.repeat(2 * 1024 * 1024 + 1), { headers: { 'Content-Type': 'text/html' } })), { statusCode: 502 });
});
