import { chromium } from 'playwright-core';
import { env } from './config.js';
import { rateLimit } from './ratelimit.js';

// Satu koneksi browser untuk seluruh proses (server MCP / CLI / TUI).
// TIDAK ADA login pakai password: nempel ke Chrome yang sudah login via CDP,
// atau profil persisten milik sendiri (login manual sekali oleh pemilik akun).
let cached = null;

function isInstagram(url) {
  return URL.canParse(url) && /(^|\.)instagram\.com$/.test(new URL(url).hostname);
}

// Over CDP, pages of other browser contexts (another program's private windows)
// are listed in our context too. Only those of the default context are ours.
async function isOwnPage(page) {
  if (env.userDataDir) return true;
  const sessions = [];
  try {
    sessions.push(await page.context().newCDPSession(page));
    const { targetInfo } = await sessions[0].send('Target.getTargetInfo');
    sessions.push(await page.context().browser().newBrowserCDPSession());
    const { browserContextIds } = await sessions[1].send('Target.getBrowserContexts');
    return !browserContextIds.includes(targetInfo.browserContextId);
  } catch {
    return false;
  } finally {
    await Promise.all(sessions.map((session) => session.detach().catch(() => {})));
  }
}

export async function getPage() {
  if (cached?.page && !cached.page.isClosed()) return cached.page;
  let ctx;
  if (!env.userDataDir) {
    const browser = await chromium.connectOverCDP(env.cdpUrl);
    ctx = browser.contexts()[0];
    if (!ctx) throw new Error('CDP tersambung tapi tidak ada context. Buka 1 tab Chrome dulu.');
  } else {
    ctx = await chromium.launchPersistentContext(env.userDataDir, { headless: false, viewport: { width: 1600, height: 950 } });
  }
  let page;
  // Without a listener Playwright dismisses the dialogs of every page it sees,
  // foreign ones too. Those of our tab and its popups are answered as before.
  ctx.on('dialog', async (dialog) => {
    const from = dialog.page();
    if (!from || (from !== page && await from.opener() !== page)) return;
    // Accepted, "leave this page?" lets the navigation go on.
    await (dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss()).catch(() => {});
  });
  for (const p of ctx.pages()) {
    if (isInstagram(p.url()) && await isOwnPage(p)) { page = p; break; }
  }
  page ||= await ctx.newPage();
  await page.setViewportSize({ width: 1920, height: 1000 }).catch(() => {});
  rateLimit.guard(page);
  cached = { ctx, page };
  return page;
}

export async function dismissDialogs(page) {
  for (const label of ['Not now', 'Not Now', 'Nanti saja', 'Jangan sekarang']) {
    const btn = page.getByRole('button', { name: label });
    if (await btn.first().isVisible().catch(() => false)) await btn.first().click().catch(() => {});
  }
}
