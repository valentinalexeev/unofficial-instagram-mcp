import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DmEventSubscriptions, publicAddress, signedHeaders } from '../src/events.js';

test('subscribe, filter, persist, retry, and unsubscribe', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'instagram-event-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'subscriptions.json');
  let running = false;
  const watcher = {
    status: () => ({ running, baselineDone: running, signedInUser: 'test.account' }),
    start: async () => { running = true; return watcher.status(); },
    stop: () => { running = false; },
  };
  const events = [];
  let verifications = 0;
  let now = 1000;
  const key = Buffer.alloc(32, 42).toString('base64');
  const send = async (_url, id, subID, body, keys, verification) => {
    const headers = signedHeaders(id, subID, body, keys, 12345);
    const signature = createHmac('sha256', Buffer.from(key, 'base64')).update(id + '.12345.').update(body).digest('base64');
    assert.equal(headers['Webhook-Signature'], 'v1,' + signature);
    assert.equal(headers['X-MCP-Subscription-Id'], subID);
    const payload = JSON.parse(body);
    if (verification) {
      verifications++;
      return { status: 200, echo: payload.challenge };
    }
    events.push(payload);
    return { status: events.length === 1 ? 503 : 204 };
  };
  const options = { path, watcher, send, now: () => now };
  const service = new DmEventSubscriptions(options);
  const name = 'instagram.message.created';
  const params = {
    name, arguments: { account: 'Test.Account', thread_id: '123' },
    delivery: { mode: 'webhook', url: 'https://receiver.example/callback', secret: 'whsec_' + key },
  };
  await assert.rejects(service.handle('events/subscribe', {
    ...params, arguments: { account: 'different', thread_id: '123' },
  }), { code: -32023 });
  const sub = await service.handle('events/subscribe', params);
  assert.equal((await service.handle('events/subscribe', params)).id, sub.id);
  assert.equal(verifications, 1);
  const event = {
    type: 'dm_new_message', detectedAt: '2026-12-17T00:00:00Z',
    threadId: '123', username: 'sender', text: 'fresh DM', spam: false,
  };
  service.record({ ...event, threadId: '456' });
  service.record(event);

  const restarted = new DmEventSubscriptions(options);
  await restarted.tick();
  assert.equal(events.length, 1);
  await restarted.tick();
  assert.equal(events.length, 1);
  now += 10000;
  await restarted.tick();
  assert.equal(events.length, 2);
  assert.deepEqual(events[0], events[1]);
  assert.equal(events[0].name, name);
  assert.equal(events[0].data.text, 'fresh DM');

  await restarted.handle('events/unsubscribe', params);
  await restarted.handle('events/unsubscribe', params);
  restarted.record(event);
  await restarted.tick();
  assert.equal(events.length, 2);
});

test('webhooks reject non-public destinations', async () => {
  for (const ip of ['127.0.0.1', '169.254.169.254', '100.64.1.2', '::1', '::ffff:8.8.8.8', 'fc00::1', '64:ff9b::7f00:1']) {
    assert.equal(publicAddress(ip), false, ip);
  }
  for (const ip of ['8.8.8.8', '2606:4700:4700::1111']) assert.equal(publicAddress(ip), true, ip);
});
