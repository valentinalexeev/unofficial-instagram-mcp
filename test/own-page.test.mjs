import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { chromium } from 'playwright-core';

const executable = process.env.CHROMIUM_PATH;

// Another program may drive its own private context in the same browser. Its
// pages show up in our context, but they are not ours.
test('leaves pages of other browser contexts alone', { skip: !executable && 'set CHROMIUM_PATH', timeout: 30_000 }, async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'ig-own-page-'));
  const chrome = spawn(executable, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank'], { stdio: 'ignore' });
  const web = createServer((_, res) => res.setHeader('content-type', 'text/html').end('<title>x</title>'));
  let other;
  let own;
  t.after(async () => {
    await other?.close().catch(() => {});
    await own?.context().browser()?.close().catch(() => {});
    if (chrome.exitCode === null) { chrome.kill(); await once(chrome, 'exit'); }
    web.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  });
  web.listen(0, '127.0.0.1');
  await once(web, 'listening');
  let port;
  for (let i = 0; !port && i < 100; i++) {
    port = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0];
    if (!port) await new Promise((r) => setTimeout(r, 100));
  }
  const cdp = `http://127.0.0.1:${port}`;
  other = await chromium.connectOverCDP(cdp);
  // It leaves our dialogs alone, so that only our own code can answer them.
  other.contexts()[0].on('dialog', () => {});
  const context = await other.newContext();
  await context.route('https://www.instagram.com/**', (route) => route.fulfill({ contentType: 'text/html', body: '<title>x</title>' }));
  const inUrl = await context.newPage();
  await inUrl.goto(`http://127.0.0.1:${web.address().port}/?ref=instagram.com`);
  const onHost = await context.newPage();
  await onHost.goto('https://www.instagram.com/foreign');

  process.env.CDP_URL = cdp;
  const { getPage } = await import('../src/browser.js');
  own = await getPage();
  assert.equal(own.url(), 'about:blank');

  // Their dialog waits for them, also with our connection present.
  const asked = once(onHost, 'dialog');
  const answer = onHost.evaluate(() => confirm('Pay?'));
  const [dialog] = await asked;
  await new Promise((r) => setTimeout(r, 500));
  await dialog.accept();
  assert.equal(await answer, true);

  // Ours are dismissed as before, in a popup too.
  assert.equal(await own.evaluate(() => confirm('Leave?')), false);
  const [popup] = await Promise.all([own.waitForEvent('popup'), own.evaluate(() => { window.open('about:blank'); })]);
  assert.equal(await popup.evaluate(() => confirm('Leave?')), false);

  // An Instagram tab of our own is used again after a new connection.
  await own.route('https://www.instagram.com/**', (route) => route.fulfill({ contentType: 'text/html', body: '<title>x</title>' }));
  await own.goto('https://www.instagram.com/direct/');
  const again = await (await import('../src/browser.js?again')).getPage();
  t.after(() => again.context().browser().close().catch(() => {}));
  assert.equal(again.url(), 'https://www.instagram.com/direct/');
});
