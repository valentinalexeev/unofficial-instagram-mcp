import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { RateLimit, RateLimitError } from '../src/ratelimit.js';
import { DmWatcher } from '../src/watcher.js';

const MIN = 60_000;
function clocked() {
  const clock = { t: 1_000_000_000 };
  return { clock, limit: new RateLimit({ now: () => clock.t }) };
}
const waitMs = ({ clock, limit }) => limit.until - clock.t;

test('doubles the wait for each 429 in a row, up to an hour', () => {
  const s = clocked();
  s.limit.check();
  const waits = [];
  for (let i = 0; i < 7; i++) {
    s.limit.hit();
    waits.push(waitMs(s) / MIN);
    assert.throws(() => s.limit.check(), RateLimitError);
    s.clock.t = s.limit.until;
    s.limit.check();
  }
  assert.deepEqual(waits, [2, 4, 8, 16, 32, 60, 60]);
});

test('starts over only after a quiet hour', () => {
  const s = clocked();
  s.limit.hit();
  s.clock.t = s.limit.until + 59 * MIN;
  s.limit.hit();
  assert.equal(waitMs(s), 4 * MIN);
  s.clock.t = s.limit.until + 61 * MIN;
  s.limit.hit();
  assert.equal(waitMs(s), 2 * MIN);
});

test('a second 429 during a wait does not escalate it', () => {
  const s = clocked();
  s.limit.hit();
  s.limit.hit();
  assert.equal(waitMs(s), 2 * MIN);
});

test('Retry-After can lengthen the wait but not shorten it', () => {
  for (const [header, minutes] of [['600', 10], ['5', 2], ['junk', 2], ['99999999', 24 * 60]]) {
    const s = clocked();
    s.limit.hit(header);
    assert.equal(waitMs(s), minutes * MIN, header);
  }
  const s = clocked();
  s.limit.hit(new Date(s.clock.t + 10 * MIN).toUTCString());
  assert.equal(waitMs(s), 10 * MIN);
});

test('the error says when to try again', () => {
  const s = clocked();
  s.limit.hit();
  assert.throws(() => s.limit.check(), (e) =>
    e.message.includes(new Date(s.limit.until).toISOString()) && e.message.includes('120 s'));
});

test('the watcher reports each wait once and recovers', async () => {
  const s = clocked();
  let calls = 0;
  const w = new DmWatcher({
    snapshot: async () => { calls++; s.limit.check(); return { signedIn: true, rows: [] }; },
    verify: async () => ({ needsReply: [] }),
  });
  s.limit.hit();
  await w.start();
  await w._poll();
  await w._poll();
  assert.equal(calls, 3);
  assert.equal(w.status().state, 'rate_limited');
  const events = w.eventsSince().events;
  assert.equal(events.length, 1);
  assert.equal(events[0].retryAt, new Date(s.limit.until).toISOString());
  s.clock.t = s.limit.until;
  await w._poll();
  assert.equal(w.status().state, 'watching');
  s.limit.hit();
  await w._poll();
  assert.equal(w.eventsSince().events.filter((e) => e.state === 'rate_limited').length, 2);
  w.stop();
});

const executable = process.env.CHROMIUM_PATH;
for (const body of ['', '<title>Too many requests</title>']) {
  test(`stops navigating after a 429 ${body ? 'page' : 'without a body'}`,
    { skip: !executable && 'set CHROMIUM_PATH', timeout: 30_000 }, async (t) => {
      let status = 429, documents = 0;
      const web = createServer((req, res) => {
        if (req.url === '/favicon.ico') return res.end();
        if (req.url === '/xhr') return res.writeHead(429).end();
        documents++;
        res.writeHead(status, { 'content-type': 'text/html' }).end(status === 429 ? body : '<title>ok</title>');
      }).listen(0, '127.0.0.1');
      await once(web, 'listening');
      const browser = await chromium.launch({ executablePath: executable });
      t.after(async () => { await browser.close(); web.close(); });
      const site = `http://127.0.0.1:${web.address().port}`;
      const s = clocked();
      const page = await browser.newPage();
      s.limit.guard(page);

      await assert.rejects(page.goto(site), RateLimitError);
      assert.equal(s.limit.blocked, true);
      await assert.rejects(page.goto(site), RateLimitError);
      assert.equal(documents, 1);

      // Chromium opens its own error page after a 429 without a body.
      if (!body) await page.waitForURL('chrome-error://**');
      s.clock.t = s.limit.until;
      status = 200;
      assert.equal((await page.goto(site)).status(), 200);
      assert.equal(s.limit.blocked, false);

      // Only page loads count; a refused background request does not.
      await page.evaluate(() => fetch('/xhr').then((r) => r.status));
      await page.goto(site);
    });
}
