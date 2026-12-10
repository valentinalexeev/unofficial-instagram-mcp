import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createIdleTabController } from '../src/idle-tab.js';

function fixture(enabled = true) {
  const calls = [];
  const tabs = [];
  const context = {
    async newPage() {
      const tab = { href: 'about:blank', closed: false, isClosed() { return this.closed; },
        url() { return this.href; }, async bringToFront() { calls.push('idle'); } };
      tabs.push(tab);
      return tab;
    },
  };
  const page = { async bringToFront() { calls.push('instagram'); } };
  const controller = createIdleTabController({ enabled });
  return { calls, tabs, context, page, controller };
}

test('parks after browser work and reuses the tab without touching it on non-browser calls', async () => {
  const { calls, tabs, context, page, controller: c } = fixture();
  const run = () => c.run(async () => { await c.use(context, page); return 'result'; });
  assert.equal(await run(), 'result');
  assert.equal(tabs.length, 1);
  await c.run(() => 'status');
  assert.deepEqual(calls, ['idle']);
  await run();
  assert.deepEqual(calls, ['idle', 'instagram', 'idle']);
  assert.equal(tabs.length, 1);
  tabs[0].href = 'https://example.com/';
  await run();
  assert.equal(tabs.length, 2);
  assert.equal(tabs[0].href, 'https://example.com/');
  tabs[1].closed = true;
  await run();
  assert.equal(tabs.length, 3);
});

test('waits for overlapping browser work, including when another operation throws', async () => {
  const { calls, context, page, controller: c } = fixture();
  let finish;
  const ongoing = c.run(async () => {
    await c.use(context, page);
    await new Promise((resolve) => { finish = resolve; });
  });
  await assert.rejects(c.run(async () => {
    await c.use(context, page);
    throw new Error('original tool error');
  }), /original tool error/);
  assert.deepEqual(calls, []);
  finish();
  await ongoing;
  assert.deepEqual(calls, ['idle']);
});

test('a parking error preserves the tool result, and parking can be disabled', async () => {
  const { context, page, controller: c } = fixture();
  context.newPage = async () => { throw new Error('browser disconnected'); };
  assert.equal(await c.run(async () => { await c.use(context, page); return 42; }), 42);
  const disabled = fixture(false);
  await disabled.controller.run(() => disabled.controller.use(disabled.context, disabled.page));
  assert.deepEqual(disabled.tabs, []);
});
