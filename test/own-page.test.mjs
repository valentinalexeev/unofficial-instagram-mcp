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

const options = { skip: !executable && 'set CHROMIUM_PATH', timeout: 30_000 };

async function startBrowser(t) {
  const profile = await mkdtemp(join(tmpdir(), 'ig-own-page-'));
  const chrome = spawn(executable, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank'], { stdio: 'ignore' });
  const web = createServer((_, res) => res.setHeader('content-type', 'text/html').end('<title>x</title><input>'));
  const connections = [];
  t.after(async () => {
    for (const browser of connections) await browser.close().catch(() => {});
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
  process.env.CDP_URL = `http://127.0.0.1:${port}`;
  return { cdp: process.env.CDP_URL, site: `http://127.0.0.1:${web.address().port}`, connections };
}

// config.js reads the address once, so it is set again for every test.
async function connectOurs({ cdp, connections }, copy) {
  const { env } = await import('../src/config.js');
  env.cdpUrl = cdp;
  const page = await (await import(`../src/browser.js?${copy}`)).getPage();
  connections.push(page.context().browser());
  return page;
}

// Another program may drive its own private context in the same browser. Its
// pages show up in our context, but they are not ours.
test('leaves pages of other browser contexts alone', options, async (t) => {
  const browser = await startBrowser(t);
  const { cdp, site, connections } = browser;
  const other = await chromium.connectOverCDP(cdp);
  connections.push(other);
  // It leaves our dialogs alone, so that only our own code can answer them.
  other.contexts()[0].on('dialog', () => {});
  const context = await other.newContext();
  await context.route('https://www.instagram.com/**', (route) => route.fulfill({ contentType: 'text/html', body: '<title>x</title>' }));
  const inUrl = await context.newPage();
  await inUrl.goto(`${site}/?ref=instagram.com`);
  const onHost = await context.newPage();
  await onHost.goto('https://www.instagram.com/foreign');

  const own = await connectOurs(browser, 'first');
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
  const again = await connectOurs(browser, 'again');
  assert.equal(again.url(), 'https://www.instagram.com/direct/');
});

// Only one connection here: any other client would answer the question too.
test('leaves a page that asks before it is left', options, async (t) => {
  const browser = await startBrowser(t);
  const page = await connectOurs(browser, 'leave');
  await page.goto(browser.site);
  await page.evaluate(() => addEventListener('beforeunload', (event) => event.preventDefault()));
  await page.locator('input').pressSequentially('draft');
  let asked = 0;
  page.on('dialog', (dialog) => { if (dialog.type() === 'beforeunload') asked++; });
  await page.goto(`${browser.site}/next`, { timeout: 5_000 });
  assert.equal(page.url(), `${browser.site}/next`);
  assert.equal(asked, 1);
});
