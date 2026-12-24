import { env, selectors as S, sleep, randDelay } from './config.js';
import { getPage, dismissDialogs } from './browser.js';
import { rateLimit, RateLimitError } from './ratelimit.js';

const threadUrl = (id) => `https://www.instagram.com/direct/t/${String(id).replace(/\//g, '')}/`;

// ---------- STATUS ----------
export async function status() {
  const page = await getPage();
  try {
    // While waiting, the open tab says nothing about the login.
    rateLimit.check();
    if (rateLimit.blocked || !page.url().includes('instagram.com')) await page.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded' });
  } catch (e) {
    if (!(e instanceof RateLimitError)) throw e;
    return { connected: true, signedInUser: null, rateLimited: true, retryAt: e.retryAt, note: e.message, url: page.url(), dryRun: env.dryRun };
  }
  await sleep(1500);
  const username = await page.evaluate(() => {
    const a = [...document.querySelectorAll('a')].find((x) => /'s profile picture/.test(x.getAttribute('aria-label') || '') || /profile picture/.test(x.querySelector('img')?.alt || ''));
    const m = (a?.getAttribute('aria-label') || a?.querySelector('img')?.alt || '').match(/^(.+?)'s profile picture/);
    return m ? m[1] : null;
  }).catch(() => null);
  return { connected: true, signedInUser: username, url: page.url(), dryRun: env.dryRun };
}

// ---------- DM ----------
const DM_ROW_MARKER = 'data-ig-mcp-dm-row';
const DM_ARTICLE_SELECTOR = 'article,[role="article"]';

// One discovery implementation for both list and watcher. Prefer actual DM
// links, then scoped semantic controls (including React div[role=button]).
export function discoverDmRows({ navSel, mark = false }) {
  const path = location.pathname;
  const blocked = /\/(accounts\/login|auth_platform\/|challenge\/|checkpoint\/)/.test(path)
    || Boolean(document.querySelector('input[name="username"], form[action*="login"]'));
  const profile = [...document.querySelectorAll('a')].find((a) =>
    /'s profile picture/.test(a.getAttribute('aria-label') || '') ||
    /profile picture/.test(a.querySelector('img')?.alt || ''));
  const signedInUser = (profile?.getAttribute('aria-label') || profile?.querySelector('img')?.alt || '')
    .match(/^(.+?)'s profile picture/)?.[1] || null;
  const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const containers = [...new Set([
    ...document.querySelectorAll(navSel),
    ...document.querySelectorAll('[aria-label="Thread list"], [aria-label="Chats"], [aria-label="Conversations"]'),
  ])].filter(visible);
  const links = [...document.querySelectorAll('a[href*="/direct/t/"]')].filter(visible);
  const idOf = (el) => (el.getAttribute('href') || '').match(/(?:^|\/)direct\/t\/(\d+)(?:[/?#]|$)/)?.[1];
  const avatar = (el) => [...el.querySelectorAll('img')].some(visible);
  const excluded = (el) => /^(new message|search|requests?|settings|more options|back|close)$/i
    .test((el.getAttribute('aria-label') || el.innerText || '').trim());
  // Notes can render before conversations and also contain avatar buttons.
  // Apply the row dimensions to every fallback so Notes cannot end the wait.
  const conversationControl = (el) => {
    if (!visible(el) || excluded(el) || !avatar(el)) return false;
    const { width, height } = el.getBoundingClientRect();
    return height >= 36 && height <= 110 && (width >= 1.4 * height || width <= 110);
  };
  const candidates = links.filter(idOf);
  if (!candidates.length) {
    // Verified live DOM: the thread list is an ARIA navigation, not <nav>;
    // each real conversation is a focusable div[role=button] with an avatar.
    // Do not select nested profile links or "Your note" tiles.
    for (const container of containers) {
      const semantic = [...container.querySelectorAll('div[role="button"][tabindex="0"]')];
      const matching = semantic.filter(conversationControl);
      for (const el of matching) {
        if (candidates.some(other => other === el || other.contains(el) || el.contains(other))) continue;
        candidates.push(el);
      }
    }
    // Older desktop layouts do not expose tabindex on the conversation.
    if (!candidates.length) for (const container of containers) {
      for (const el of container.querySelectorAll('button,[role="button"],[role="row"],[role="listitem"]')) {
        if (!conversationControl(el)) continue;
        if (candidates.some(other => other.contains(el) || el.contains(other))) continue;
        candidates.push(el);
      }
    }
  }
  // Some layouts replace the labelled navigation with an ARIA list/grid.
  // Only consider entries inside those lists with a visible conversation avatar.
  if (!candidates.length) {
    for (const root of document.querySelectorAll('main [role="list"], main [role="grid"], [role="main"] [role="list"], [role="main"] [role="grid"]')) {
      for (const el of root.querySelectorAll('[role="row"],[role="listitem"],[role="button"],button')) {
        if (!conversationControl(el)) continue;
        if (candidates.some((other) => other.contains(el) || el.contains(other))) continue;
        candidates.push(el);
      }
    }
  }
  if (mark) document.querySelectorAll('[data-ig-mcp-dm-row]').forEach((el) => el.removeAttribute('data-ig-mcp-dm-row'));
  const rows = [];
  const seen = new Set();
  for (const el of candidates) {
    const threadId = idOf(el) || null;
    const lines = (el.innerText || '').split('\n').map((line) => line.trim()).filter(Boolean);
    const identity = lines[0] || el.getAttribute('aria-label') || el.querySelector('img')?.alt || '';
    const key = threadId || ('row-' + rows.length + '-' + identity);
    if (seen.has(key)) continue;
    seen.add(key);
    const unread = [...el.querySelectorAll('*')].some((n) => {
      const w = getComputedStyle(n).fontWeight;
      return (w === 'bold' || Number(w) >= 600) && (n.textContent || '').trim().length > 2;
    });
    if (mark) el.setAttribute('data-ig-mcp-dm-row', String(rows.length));
    // The preview follows the conversation name. Relative time and row
    // actions follow the preview, and can change without a new message.
    const preview = lines[1] || '';
    rows.push({ key, threadId, name: identity, preview, unread });
  }
  const empty = containers.some((el) => /^(no messages|no conversations|no chats)[.!]?$/im.test(el.innerText || ''));
  return { path, blocked, signedInUser, rows, empty, diagnostics: {
    labelledContainers: containers.length, directLinks: links.length, candidates: candidates.length,
  }};
}

async function findDmRows(page, { mark = false, wait = true } = {}) {
  const deadline = Date.now() + (wait ? 8000 : 0);
  let result;
  do {
    result = await page.evaluate(discoverDmRows, { navSel: S.dm.threadListNav, mark });
    if (result.blocked) throw new Error('Instagram authentication challenge/login required; resume manually in the browser.');
    if (!/^\/direct\//.test(result.path)) throw new Error('Instagram Direct did not load: ' + result.path);
    if (result.rows.length || result.empty) return result;
    if (Date.now() < deadline) await sleep(350);
  } while (Date.now() < deadline);
  throw new Error('Instagram Direct thread selector returned no candidates. DOM counts: ' + JSON.stringify(result.diagnostics));
}

export async function dmListThreads({ limit = 10 } = {}) {
  const page = await getPage();
  await page.goto(S.dm.inboxUrl, { waitUntil: 'domcontentloaded' });
  await dismissDialogs(page);
  const first = await findDmRows(page, { mark: true });
  const n = Math.min(first.rows.length, Math.max(0, limit));
  const threads = [], failures = [];
  const seen = new Set();
  const maxAttempts = Math.min(first.rows.length, n + 3);
  for (let i = 0; i < maxAttempts && threads.length < n; i++) {
    const state = i === 0 ? first : await findDmRows(page, { mark: true });
    const row = state.rows.find(r => r.key === first.rows[i].key);
    if (!row) continue;
    const prior = new URL(page.url()).pathname;
    let previousArticle;
    if (row.threadId) {
      await page.goto(threadUrl(row.threadId), { waitUntil: 'domcontentloaded' });
    } else {
      const idx = state.rows.indexOf(row);
      const target = page.locator('[' + DM_ROW_MARKER + '="' + idx + '"]');
      try {
        previousArticle = await page.evaluate((selector) => {
          for (const old of document.querySelectorAll('[data-ig-mcp-previous-article]'))
            old.removeAttribute('data-ig-mcp-previous-article');
          const article = [...document.querySelectorAll(selector)].filter(el => el.getClientRects().length).at(-1);
          if (!article) return null;
          article.setAttribute('data-ig-mcp-previous-article', '');
          return article.innerText;
        }, DM_ARTICLE_SELECTOR);
        const rect = await target.boundingBox();
        // Click within the row's text/avatar area, avoiding its overflow menu.
        await target.click({ timeout: 5000, ...(rect ? {
          position: { x: Math.min(rect.width * 0.4, 160), y: rect.height / 2 }
        } : {}) });
        await page.waitForURL(u => /\/direct\/t\/\d+/.test(u.pathname) && u.pathname !== prior
          || /\/(accounts\/login|auth_platform\/|challenge\/|checkpoint\/)/.test(u.pathname), { timeout: 6500 });
      } catch (error) {
        failures.push({ position: i + 1, reason: error.name === 'TimeoutError' ? 'thread navigation timed out' : 'row click failed' });
      }
    }
    const path = new URL(page.url()).pathname;
    if (/\/(accounts\/login|auth_platform\/|challenge\/|checkpoint\/)/.test(path))
      throw new Error('Instagram authentication challenge/login required; resume manually in the browser.');
    const m = path.match(/\/direct\/t\/(\d+)/);
    if (m && (row.threadId || path !== prior) && !seen.has(m[1])) {
      seen.add(m[1]);
      const head = await readThreadHead(page, 20, previousArticle);
      threads.push({ position: i + 1, threadId: m[1], username: head.username, name: head.name || row.name, lastMessageFromMe: head.lastFromMe, lastMessage: head.lastText || row.preview });
    }
    // The verified desktop layout keeps the thread list visible on /direct/t/.
    // Revisit inbox only if the current thread hides it.
    if (i + 1 < maxAttempts && threads.length < n) {
      const list = await page.evaluate(discoverDmRows, { navSel: S.dm.threadListNav });
      if (!list.rows.length) await page.goto(S.dm.inboxUrl, { waitUntil: 'domcontentloaded' });
    }
  }
  if (n && !threads.length) throw new Error('Instagram Direct candidates found, but no valid thread URL opened: ' + JSON.stringify(failures));
  return { count: threads.length, threads, ...(failures.length ? { failures } : {}), note: 'Membuka thread dapat menandainya terbaca di Instagram.' };
}

// Verified live layout uses div[role="article"], not native <article>.
// Extract both formats and measure direction against the conversation pane,
// not the entire viewport (the inbox occupies the left side).
export function extractDmConversation({ navSel, limit = 20 }) {
  const visible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const list = [...document.querySelectorAll(navSel + ',[aria-label="Thread list"]')].find(visible);
  const listRight = list?.getBoundingClientRect().right || 0;
  const headings = [...document.querySelectorAll('h2,[role="heading"][aria-level="2"]')].filter(visible);
  const heading = headings.filter(el => el.getBoundingClientRect().left >= listRight - 2).at(-1)
    || headings.at(-1);
  const name = (heading?.innerText || heading?.textContent || '').trim();
  let username = '';
  if (heading) {
    const profilePath = heading.closest('a[href]')?.getAttribute('href') || '';
    username = profilePath.match(/^\/([a-zA-Z0-9._]{1,30})\/?(?:[?#].*)?$/)?.[1] || '';
    // The peer's subtitle sits near the second h2. Never read the inbox
    // account heading or the entire page as the peer name.
    let node = heading.parentElement;
    for (let i = 0; node && i < 4 && !username; i++, node = node.parentElement) {
      const r = node.getBoundingClientRect();
      if (r.height > 140) break;
      const lines = (node.innerText || '').split('\n').map(s => s.trim()).filter(Boolean);
      const candidate = lines[lines.indexOf(name) + 1];
      if (candidate && candidate !== name && /^@?[a-zA-Z0-9._]{1,30}$/.test(candidate))
        username = candidate.replace(/^@/, '');
    }
  }
  const paneLeft = Math.max(listRight, 0);
  const paneRight = innerWidth;
  const paneMid = paneLeft + (paneRight - paneLeft) / 2;
  const raw = [...document.querySelectorAll('article,[role="article"]')].filter(visible);
  const articles = raw.filter(el => !raw.some(other => other !== el && other.contains(el)))
    .filter(el => el.getBoundingClientRect().right > paneLeft);
  const messages = [];
  for (const el of articles) {
    const aria = (el.getAttribute('aria-label') || '').trim();
    const body = (el.innerText || '').trim();
    const links = [...new Set([...el.querySelectorAll('a[href]')].map(a => {
      try {
        const u = new URL(a.getAttribute('href'), location.origin);
        if (u.hostname === 'www.instagram.com' || u.hostname === 'instagram.com') {
          if (/^\/(p|reel|reels)\//.test(u.pathname)) return u.origin + u.pathname;
        } else if (u.protocol === 'https:' || u.protocol === 'http:') return u.href;
      } catch {}
      return null;
    }).filter(Boolean))];
    let text = body || aria;
    if (!text && (el.querySelector('img,video,svg[aria-label]') || links.length))
      text = '[Attachment]';
    if (!text && !links.length) continue;
    const box = el.getBoundingClientRect();
    let r = box;
    if (box.width > (paneRight - paneLeft) * 0.8) {
      const inner = [...el.querySelectorAll('div,span,a,img,video')].map(child => child.getBoundingClientRect())
        .filter(b => b.width > 25 && b.height > 10 && b.width < (paneRight - paneLeft) * 0.75)
        .sort((a, b) => b.width * b.height - a.width * a.height);
      r = inner[0] || box;
    }
    const mid = r.left + r.width / 2;
    let fromMe = Math.abs(mid - paneMid) < 20 ? null : mid > paneMid;
    if (/^you sent\b/i.test(aria)) fromMe = true;
    messages.push({ text: text.slice(0, 4000), fromMe, ...(links.length ? { links } : {}) });
  }
  const last = messages.at(-1);
  return { name, username, lastFromMe: last?.fromMe ?? null, lastText: last?.text?.slice(0, 200) || '',
    messages: limit > 0 ? messages.slice(-limit) : [], diagnostics: { articles: articles.length, headings: headings.length } };
}

async function readThreadHead(page, limit = 20, previousArticle = null) {
  const ready = await page.waitForFunction(({ selector, previousArticle }) => {
    const last = [...document.querySelectorAll(selector)].filter(el => el.getClientRects().length).at(-1);
    return last && (previousArticle === null || !last.hasAttribute('data-ig-mcp-previous-article')
      || last.innerText !== previousArticle);
  }, { selector: DM_ARTICLE_SELECTOR, previousArticle }, { polling: 100, timeout: 10000 }).then(() => true, () => false);
  const result = await page.evaluate(extractDmConversation, { navSel: S.dm.threadListNav, limit });
  if (!ready && previousArticle !== null)
    return { ...result, lastFromMe: null, lastText: '', messages: [] };
  return result;
}

export async function dmReadThread({ threadId, limit = 20 }) {
  const page = await getPage();
  await page.goto(threadUrl(threadId), { waitUntil: 'domcontentloaded' });
  await dismissDialogs(page);
  const path = new URL(page.url()).pathname;
  if (/\/(accounts\/login|auth_platform\/|challenge\/|checkpoint\/)/.test(path))
    throw new Error('Instagram authentication challenge/login required; resume manually in the browser.');
  if (!path.match(/\/direct\/t\/\d+/)) throw new Error('Instagram thread did not load: ' + path);
  const head = await readThreadHead(page, limit);
  return { threadId: String(threadId), ...head };
}

export async function dmCheck({ limit = 10 } = {}) {
  const { threads } = await dmListThreads({ limit });
  const needsReply = threads.filter((t) => t.lastMessageFromMe === false);
  return { checked: threads.length, needsReplyCount: needsReply.length, needsReply };
}

// Snapshot inbox yang MURAH untuk watcher (src/watcher.js): baca DOM daftar
// thread TANPA klik apa pun, jadi tidak menandai thread terbaca dan jauh
// lebih ringan dari klik-scan dmListThreads. Hasilnya heuristik (pemicu
// perubahan), bukan kebenaran final: watcher memverifikasi perubahan dengan
// dmCheck sebelum membuat event pesan baru.
export async function dmInboxSnapshot() {
  const page = await getPage();
  const path = new URL(page.url()).pathname;
  if (/\/(accounts\/login|auth_platform\/|challenge\/|checkpoint\/)/.test(path))
    return { signedIn: false, signedInUser: null, rows: [] };
  // Verification leaves the browser in an open conversation. Load the full,
  // current inbox so polls do not rely on a compact or stale sidebar.
  await page.goto(S.dm.inboxUrl, { waitUntil: 'domcontentloaded' });
  const result = await findDmRows(page, { wait: true });
  return { signedIn: Boolean(result.signedInUser), signedInUser: result.signedInUser, rows: result.rows.slice(0, 30) };
}

export async function dmSend({ threadId, text }) {
  const page = await getPage();
  await page.goto(threadUrl(threadId), { waitUntil: 'domcontentloaded' });
  await sleep(2200); await dismissDialogs(page);
  if (env.dryRun) return { sent: false, dryRun: true, wouldSend: text, threadId: String(threadId) };
  await sleep(randDelay());
  const box = page.locator(S.dm.composerInput).first();
  await box.click();
  await box.pressSequentially(text, { delay: 45 });
  await sleep(800);
  const send = page.locator(S.dm.sendButton).first();
  if (await send.isVisible().catch(() => false)) await send.click(); else await box.press('Enter');
  await sleep(1200);
  return { sent: true, threadId: String(threadId), text };
}

// DM ke user TANPA thread yang sudah ada: buka profil -> tombol Message -> composer.
// Dua layout terverifikasi: (1) halaman berpindah ke /direct/t/<id>;
// (2) 16 Nov 2026: PANEL chat melayang terbuka di halaman profil (URL tidak
// berubah) dengan composer "Message..." sendiri dan tombol Send yang baru
// muncul setelah mengetik. Keduanya ditangani.
export async function dmSendToUser({ username, text }) {
  const page = await getPage();
  await page.goto(`https://www.instagram.com/${username}/`, { waitUntil: 'domcontentloaded' });
  await sleep(2200); await dismissDialogs(page);
  const msgBtn = page.getByRole('button', { name: /message/i }).first();
  await msgBtn.click(); await sleep(2500);
  const m = page.url().match(/\/direct\/t\/(\d+)/);
  if (m) {
    if (env.dryRun) return { sent: false, dryRun: true, wouldSend: text, username, threadId: m[1] };
    return { ...(await dmSend({ threadId: m[1], text })), username };
  }
  const box = page.locator(S.dm.composerInput).first();
  let panelOpen = false;
  for (let i = 0; i < 10 && !panelOpen; i++) {
    panelOpen = await box.isVisible().catch(() => false);
    if (!panelOpen) await sleep(500);
  }
  if (!panelOpen) throw new Error('Tidak sampai ke thread atau panel chat setelah klik Message.');
  if (env.dryRun) {
    await page.keyboard.press('Escape').catch(() => {});
    return { sent: false, dryRun: true, wouldSend: text, username, via: 'chat-panel' };
  }
  await box.click();
  await box.pressSequentially(text, { delay: 45 });
  await sleep(800);
  const send = page.locator(S.dm.sendButton).first();
  if (await send.isVisible().catch(() => false)) await send.click(); else await box.press('Enter');
  await sleep(1200);
  return { sent: true, username, via: 'chat-panel', text };
}

// ---------- PROFILE ----------
export async function profileGet({ username } = {}) {
  const page = await getPage();
  const own = username ? null : (await status()).signedInUser;
  const user = username || own;
  if (!user) throw new Error('Username tidak diketahui (tidak login / tidak diberi).');
  await page.goto(`https://www.instagram.com/${user}/`, { waitUntil: 'domcontentloaded' });
  await sleep(2500); await dismissDialogs(page);
  const data = await page.evaluate(() => {
    const header = document.querySelector('header') || document.querySelector('main');
    const text = (header?.innerText || '').replace(/\n+/g, '\n').trim();
    const counts = [...(header?.querySelectorAll('li, span') || [])]
      .map((e) => e.innerText.trim()).filter((t) => /posts|followers|following|kiriman|pengikut|mengikuti/i.test(t));
    const bio = [...(header?.querySelectorAll('span, div') || [])].map((e) => e.innerText?.trim()).filter(Boolean);
    // Cadangan bila header tidak memuat statistik dalam bentuk yang dikenali:
    // pola "N posts / N followers / N following" di teks halaman, lalu meta og:description.
    const stats = {};
    const grab = (src) => {
      if (!src) return;
      for (const [key, re] of [['posts', /([\d.,]+\s*[KMkm]?)\s*(?:posts|kiriman)/i], ['followers', /([\d.,]+\s*[KMkm]?)\s*(?:followers|pengikut)/i], ['following', /([\d.,]+\s*[KMkm]?)\s*(?:following|mengikuti)/i]]) {
        if (stats[key]) continue;
        const m = src.match(re);
        if (m) stats[key] = m[1].replace(/\s+/g, '');
      }
    };
    grab(text);
    grab(document.querySelector('main')?.innerText || '');
    grab(document.querySelector('meta[property="og:description"]')?.getAttribute('content') || '');
    return { headerText: text.slice(0, 800), counts, stats, bioLines: [...new Set(bio)].slice(0, 12) };
  }).catch(() => ({}));
  return { username: user, url: page.url(), ...data };
}

// ---------- SEARCH ----------
// Pengambil baris hasil pencarian dari DOM. Mandiri supaya bisa diuji dengan
// fixture (test/dom.test.mjs) dan dipakai page.evaluate apa adanya.
export function extractSearchResults(limit) {
  const out = []; const seen = new Set();
  for (const a of document.querySelectorAll('a[href^="/"]')) {
    const href = a.getAttribute('href');
    if (!href || seen.has(href)) continue;
    const seg = href.split('/').filter(Boolean);
    const label = (a.innerText || '').replace(/\s*\n\s*/g, ' | ').trim().slice(0, 140);
    if (seg.length === 1 && !['explore', 'direct', 'reels', 'accounts', 'stories'].includes(seg[0])) {
      // Baris akun punya avatar; lewati link nav polos tanpa gambar.
      if (!a.querySelector('img')) continue;
      seen.add(href); out.push({ type: 'user', username: seg[0], url: 'https://www.instagram.com' + href, label });
    } else if (href.includes('/explore/search/keyword/') || (seg[0] === 'explore' && seg[1] === 'tags')) {
      seen.add(href); out.push({ type: 'hashtag', url: 'https://www.instagram.com' + href, label });
    }
    if (out.length >= limit) break;
  }
  return out;
}

export async function search({ query, limit = 15 }) {
  const page = await getPage();
  await page.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded' });
  await sleep(2500); await dismissDialogs(page);
  // Pencarian akun yang sebenarnya ada di PANEL Search pada nav: mengetik di sana
  // menampilkan baris akun + hashtag. URL keyword hanya memberi grid media, jadi
  // panel ini jalur utama; grid keyword hanya cadangan bila panel tidak terbuka.
  let results = [];
  try {
    const icon = page.locator('svg[aria-label="Search" i], svg[aria-label="Cari" i]').first();
    await icon.click({ timeout: 5000 });
    await sleep(1500);
    const input = page.locator('input[placeholder*="Search" i], input[placeholder*="Cari" i]').first();
    // Input bisa tertutup tombol pill-nya (layout explore: input di dalam
    // tombol "Search" yang harus diklik dulu) atau panel yang masih bergerak,
    // sehingga klik biasa gagal uji actionability. Berlapis: klik biasa ->
    // klik tombol pill -> klik paksa -> fokus via DOM. Mengetik lewat keyboard
    // halaman (masuk ke elemen yang fokus), bukan locator, lalu nilai input
    // diperiksa; bila kosong, ulangi lewat pressSequentially.
    const clicked = await input.click({ timeout: 3000 }).then(() => true).catch(() => false);
    if (!clicked) {
      const pill = page.getByRole('button', { name: /^search$/i }).first();
      if (await pill.isVisible().catch(() => false)) await pill.click().catch(() => {});
      await sleep(600);
      const forced = await input.click({ timeout: 3000, force: true }).then(() => true).catch(() => false);
      if (!forced) await input.evaluate((el) => { el.focus(); el.click(); }).catch(() => {});
    }
    await page.keyboard.type(query, { delay: 60 });
    await sleep(600);
    const val = await input.evaluate((el) => el.value || '').catch(() => '');
    if (!val) { await input.pressSequentially(query, { delay: 60 }).catch(() => {}); }
    await sleep(2800);
    results = await page.evaluate(extractSearchResults, limit);
  } catch { results = []; }
  if (results.length) return { query, count: results.length, results, source: 'search-panel' };
  // Cadangan: halaman keyword (grid media bertema query).
  await page.goto(S.search.url + encodeURIComponent(query), { waitUntil: 'domcontentloaded' });
  await sleep(3000); await dismissDialogs(page);
  const grid = await page.evaluate((lim) => {
    const out = []; const seen = new Set();
    for (const a of document.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href');
      if (!href) continue;
      const m = href.match(/\/(p|reel|reels)\/([A-Za-z0-9_-]+)/);
      if (!m) continue;
      const kind = m[1] === 'p' ? 'p' : 'reel';
      const key = `${kind}/${m[2]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ type: kind === 'p' ? 'post' : 'reel', url: `https://www.instagram.com/${kind}/${m[2]}/`, label: (a.querySelector('img')?.alt || '').slice(0, 160) });
      if (out.length >= lim) break;
    }
    return out;
  }, limit).catch(() => []);
  return { query, count: grid.length, results: grid, source: 'keyword-grid', note: 'Panel pencarian tidak terbuka; hasil ini grid media dari halaman keyword, bukan daftar akun. Untuk akun, panggil profile_get dengan username yang ditebak.' };
}

// ---------- LIKE / COMMENT ----------
export async function postLike({ url }) {
  const page = await getPage();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await sleep(2500); await dismissDialogs(page);
  const already = await page.locator(S.like.unlikeBtn).first().isVisible().catch(() => false);
  if (already) return { liked: true, alreadyLiked: true, url };
  if (env.dryRun) return { liked: false, dryRun: true, wouldLike: url };
  await page.locator(S.like.likeBtn).first().click();
  await sleep(1000);
  const now = await page.locator(S.like.unlikeBtn).first().isVisible().catch(() => false);
  return { liked: now, url };
}

// Balas SATU komentar spesifik: cari komentar yang memuat `match`, klik Reply-nya, ketik, kirim.
export async function postReplyToComment({ url, match, text }) {
  const page = await getPage();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await sleep(2500); await dismissDialogs(page);
  const comment = page.locator('ul li, div[role="button"]', { hasText: match }).first();
  // Tombol Reply muncul saat komentar di-hover/fokus.
  await comment.hover().catch(() => {});
  await sleep(600);
  const replyBtn = page.getByRole('button', { name: /^reply$/i }).first();
  const found = await replyBtn.isVisible().catch(() => false);
  if (!found) return { replied: false, reason: `Komentar memuat "${match}" / tombol Reply tidak ditemukan di halaman ini.`, url };
  if (env.dryRun) return { replied: false, dryRun: true, replyButtonFound: true, wouldReply: text, match, url };
  await replyBtn.click(); await sleep(800);
  const box = page.locator('textarea[placeholder*="comment" i], textarea[aria-label*="comment" i], form textarea').first();
  await box.click(); await box.pressSequentially(text, { delay: 40 }); await sleep(700);
  const post = page.getByRole('button', { name: /^post$/i }).first();
  if (await post.isVisible().catch(() => false)) await post.click(); else await box.press('Enter');
  await sleep(1200);
  return { replied: true, match, text, url };
}

export async function postComment({ url, text }) {  const page = await getPage();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await sleep(2500); await dismissDialogs(page);
  if (env.dryRun) return { commented: false, dryRun: true, wouldComment: text, url };
  const box = page.locator('textarea[placeholder*="comment" i], textarea[aria-label*="comment" i]').first();
  await box.click(); await box.fill(text); await sleep(700);
  const post = page.getByRole('button', { name: /^post$/i }).first();
  if (await post.isVisible().catch(() => false)) await post.click(); else await box.press('Enter');
  await sleep(1200);
  return { commented: true, url, text };
}

// ---------- KONTEN: BACA (post, komentar, feed, explore, hashtag) ----------
async function collectPostLinks(page, limit) {
  return page.evaluate((lim) => {
    const out = []; const seen = new Set();
    // IG kini merender link postingan profil sebagai /<username>/p/<code>/ dan
    // /<username>/reel/<code>/, bukan /p/<code>/ polos. Cocokkan pola kodenya di
    // posisi mana pun pada path, lalu bangun URL kanoniknya.
    for (const a of document.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href');
      if (!href) continue;
      const m = href.match(/\/(p|reel|reels)\/([A-Za-z0-9_-]+)/);
      if (!m) continue;
      const kind = m[1] === 'p' ? 'p' : 'reel';
      const key = `${kind}/${m[2]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ url: `https://www.instagram.com/${kind}/${m[2]}/`, type: kind === 'p' ? 'post' : 'reel' });
      if (out.length >= lim) break;
    }
    return out;
  }, limit).catch(() => []);
}

export async function userPosts({ username, limit = 12 }) {
  const page = await getPage();
  await page.goto(`https://www.instagram.com/${username}/`, { waitUntil: 'domcontentloaded' });
  await sleep(2500); await dismissDialogs(page);
  const posts = await collectPostLinks(page, limit);
  return { username, count: posts.length, posts };
}

export async function postGet({ url }) {
  const page = await getPage();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await sleep(2500); await dismissDialogs(page);
  const data = await page.evaluate(() => {
    const art = document.querySelector('article') || document.querySelector('main');
    const text = (art?.innerText || '').trim();
    // Penulis = link profil di HEADER artikel. Link profil pertama di seluruh
    // artikel bisa milik akun yang di-tag / disarankan, bukan penulisnya.
    const segOf = (a) => (a?.getAttribute('href') || '').split('/').filter(Boolean);
    let author = '';
    const headerLink = art?.querySelector('header a[href^="/"]');
    if (headerLink && segOf(headerLink).length === 1) author = segOf(headerLink)[0];
    if (!author) {
      const single = [...(art?.querySelectorAll('a[href^="/"]') || [])].find((a) => segOf(a).length === 1);
      if (single) author = segOf(single)[0];
    }
    const time = art?.querySelector('time')?.getAttribute('datetime') || '';
    const media = [...(art?.querySelectorAll('img, video') || [])].map((m) => m.tagName === 'VIDEO' ? 'video' : 'image');
    return { author, time, mediaTypes: [...new Set(media)], pageText: text.slice(0, 1500) };
  }).catch(() => ({}));
  // URL berbentuk /<username>/p/<code>/ menyebut penulisnya secara eksplisit.
  const urlUser = new URL(page.url()).pathname.split('/').filter(Boolean);
  const fromUrl = urlUser.length >= 3 && (urlUser[1] === 'p' || urlUser[1] === 'reel') ? urlUser[0] : '';
  return { url, ...data, author: fromUrl || data.author || '' };
}

// Pengambil komentar dari DOM halaman post. Struktur terverifikasi 16 Nov
// 2026: komentar adalah blok bertumpuk di kolom kanan (BUKAN ul/li): avatar,
// username + waktu, teks, lalu baris "N likes" + "Reply", dan tombol hati
// berlabel "Like" di kanan baris. Baris ditanam dari elemen daun "Reply"
// (baris caption tidak punya Reply, jadi tidak ikut terambil), lalu naik ke
// wadah terkecil yang memuat tombol Like komentar dan link avatar. Mandiri
// supaya bisa diuji dengan fixture (test/dom.test.mjs).
export function extractCommentsFromPage(limit) {
  const out = []; const seen = new Set();
  const isAvatarLink = (a) => {
    const seg = (a.getAttribute('href') || '').split('/').filter(Boolean);
    return seg.length === 1 && !!a.querySelector('img');
  };
  const replyLeaves = [...document.querySelectorAll('a, button, span, div')]
    .filter((e) => e.children.length === 0 && (e.textContent || '').trim() === 'Reply');
  for (const leaf of replyLeaves) {
    let row = leaf; let ok = false;
    for (let i = 0; i < 7 && row.parentElement; i++) {
      row = row.parentElement;
      if ((row.innerText || '').length > 1500) break;
      const hasLike = !!row.querySelector('svg[aria-label="Like" i], svg[aria-label="Unlike" i], button[aria-label="Like" i], button[aria-label="Unlike" i]');
      const hasAvatar = [...row.querySelectorAll('a[href^="/"]')].some(isAvatarLink);
      if (hasLike && hasAvatar) { ok = true; break; }
    }
    if (!ok) continue;
    const avatar = [...row.querySelectorAll('a[href^="/"]')].find(isAvatarLink);
    const username = (avatar.getAttribute('href') || '').split('/').filter(Boolean)[0];
    const lines = (row.innerText || '').split('\n').map((s) => s.trim()).filter(Boolean);
    const body = [];
    for (let line of lines) {
      if (line === username) continue;
      if (line.startsWith(username + ' ')) {
        line = line.slice(username.length).trim();
        if (/^\d+\s*[smhdw]$/i.test(line)) continue; // sisa baris hanya waktu
        if (!line) continue;
      }
      if (/^Verified$/i.test(line)) continue;
      if (/^\d+\s*[smhdw]$/i.test(line)) continue;
      if (/likes?\b/i.test(line) && /\bReply\b/.test(line)) continue; // baris meta gabungan
      if (/^[\d.,]+\s*likes?$/i.test(line)) continue;
      if (/^Reply$/i.test(line)) continue;
      if (/^See translation$/i.test(line)) continue;
      if (/^(View|Hide) (all )?\d+ replies$/i.test(line)) continue;
      body.push(line);
    }
    const text = body.join(' ').trim();
    if (!text) continue;
    const key = username + '|' + text;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ username, text: text.slice(0, 400) });
    if (out.length >= limit) break;
  }
  return out;
}

// Tandai tombol like milik SATU komentar (yang teksnya memuat `match`) dengan
// atribut data-mcp-like-target supaya bisa diklik lewat locator. Mengembalikan
// 'like' (belum disukai), 'unlike' (sudah disukai), atau null (tidak ketemu).
// Baris kandidat terkecil yang memuat teksnya menang, supaya tombol like
// postingan utama tidak ikut tertandai.
export function tagCommentLikeButton(match) {
  document.querySelectorAll('[data-mcp-like-target]').forEach((e) => e.removeAttribute('data-mcp-like-target'));
  const rows = [...document.querySelectorAll('div, li')]
    .filter((e) => (e.innerText || '').includes(match) && (e.innerText || '').length <= 1500);
  rows.sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
  for (const row of rows) {
    const unlike = row.querySelector('svg[aria-label="Unlike" i]');
    if (unlike) { (unlike.closest('button, [role="button"]') || unlike).setAttribute('data-mcp-like-target', 'unlike'); return 'unlike'; }
    const like = row.querySelector('svg[aria-label="Like" i]');
    if (like) { (like.closest('button, [role="button"]') || like).setAttribute('data-mcp-like-target', 'like'); return 'like'; }
  }
  return null;
}

export async function postComments({ url, limit = 20 }) {
  const page = await getPage();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await sleep(3000); await dismissDialogs(page);
  let comments = await page.evaluate(extractCommentsFromPage, limit).catch(() => []);
  // Kolom komentar scroll terpisah; gulir untuk memuat lebih banyak baris
  // sampai limit tercapai atau tidak ada pertumbuhan.
  let stale = 0;
  for (let round = 0; round < 6 && comments.length < limit && stale < 2; round++) {
    const before = comments.length;
    await page.evaluate(() => {
      const art = document.querySelector('article') || document.querySelector('main');
      if (!art) return;
      const sc = [...art.querySelectorAll('div')].find((d) => d.scrollHeight > d.clientHeight + 40 && /(auto|scroll)/.test(getComputedStyle(d).overflowY));
      if (sc) sc.scrollTop = sc.scrollHeight; else window.scrollTo(0, document.body.scrollHeight);
    }).catch(() => {});
    await sleep(1200);
    comments = await page.evaluate(extractCommentsFromPage, limit).catch(() => comments);
    stale = comments.length > before ? 0 : stale + 1;
  }
  return { url, count: comments.length, comments };
}

export async function feedHome({ limit = 10 } = {}) {
  const page = await getPage();
  await page.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded' });
  await sleep(3500); await dismissDialogs(page);
  const posts = await page.evaluate((lim) => {
    const out = [];
    for (const art of document.querySelectorAll('article')) {
      // Link postingan bisa berbentuk /<username>/p/<code>/; cocokkan pola kodenya.
      let url = null;
      for (const a of art.querySelectorAll('a[href]')) {
        const m = (a.getAttribute('href') || '').match(/\/(p|reel|reels)\/([A-Za-z0-9_-]+)/);
        if (m) { url = `https://www.instagram.com/${m[1] === 'p' ? 'p' : 'reel'}/${m[2]}/`; break; }
      }
      // Penulis dari header artikel, bukan link profil pertama sembarangan.
      const segOf = (a) => (a?.getAttribute('href') || '').split('/').filter(Boolean);
      const headerLink = art.querySelector('header a[href^="/"]');
      const author = headerLink && segOf(headerLink).length === 1 ? segOf(headerLink)[0] : '';
      out.push({ author, url, snippet: (art.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 220) });
      if (out.length >= lim) break;
    }
    return out;
  }, limit).catch(() => []);
  return { count: posts.length, posts };
}

export async function explorePosts({ limit = 15 } = {}) {
  const page = await getPage();
  await page.goto('https://www.instagram.com/explore/', { waitUntil: 'domcontentloaded' });
  await sleep(3000); await dismissDialogs(page);
  return { count: (await collectPostLinks(page, limit)).length, posts: await collectPostLinks(page, limit) };
}

export async function hashtagPosts({ tag, limit = 15 }) {
  const page = await getPage();
  const clean = String(tag).replace(/^#/, '');
  await page.goto(`https://www.instagram.com/explore/tags/${encodeURIComponent(clean)}/`, { waitUntil: 'domcontentloaded' });
  await sleep(3000); await dismissDialogs(page);
  const posts = await collectPostLinks(page, limit);
  return { tag: clean, count: posts.length, posts };
}

export async function mediaUrls({ url }) {
  const page = await getPage();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await sleep(2500);
  const media = await page.evaluate(() => {
    const art = document.querySelector('article') || document;
    return [...art.querySelectorAll('img, video')].map((m) => ({ type: m.tagName === 'VIDEO' ? 'video' : 'image', src: m.currentSrc || m.src || '' })).filter((m) => m.src.startsWith('http'));
  }).catch(() => []);
  return { url, count: media.length, media };
}

// ---------- SOSIAL: follow, followers, like-komen, save ----------
export async function userFollow({ username }) {
  const page = await getPage();
  await page.goto(`https://www.instagram.com/${username}/`, { waitUntil: 'domcontentloaded' });
  await sleep(2500); await dismissDialogs(page);
  const state = async () => {
    for (const label of ['Following', 'Requested', 'Follow', 'Follow back']) {
      if (await page.getByRole('button', { name: new RegExp(`^${label}$`, 'i') }).first().isVisible().catch(() => false)) return label;
    }
    return 'unknown';
  };
  const before = await state();
  if (before === 'Following' || before === 'Requested') return { username, following: true, already: before };
  if (env.dryRun) return { username, following: false, dryRun: true, wouldFollow: true, currentState: before };
  await page.getByRole('button', { name: /^follow( back)?$/i }).first().click();
  await sleep(1200);
  return { username, following: (await state()) !== 'Follow', state: await state() };
}

export async function userUnfollow({ username }) {
  const page = await getPage();
  await page.goto(`https://www.instagram.com/${username}/`, { waitUntil: 'domcontentloaded' });
  await sleep(2500); await dismissDialogs(page);
  const btn = page.getByRole('button', { name: /^(following|requested)$/i }).first();
  if (!(await btn.isVisible().catch(() => false))) return { username, following: false, already: true };
  if (env.dryRun) return { username, dryRun: true, wouldUnfollow: true };
  await btn.click(); await sleep(1200);
  const confirm = page.getByRole('button', { name: /^unfollow$/i }).first();
  if (await confirm.isVisible().catch(() => false)) await confirm.click();
  await sleep(1200);
  return { username, following: false, unfollowed: true };
}

// Mengumpulkan username dari baris user di dalam dialog followers/following.
// Fungsi ini berjalan di dalam halaman (page.evaluate) dan juga dipakai
// langsung oleh test fixture DOM (test/dom.test.mjs), jadi isinya harus
// mandiri: tanpa referensi ke variabel luar.
// Fakta terverifikasi 16 Nov 2026: baris dialog berisi link profil relatif
// "/<username>/"; href absolut juga diterima (dinormalisasi ke pathname).
// Link diterima sebagai baris user bila berisi avatar (img) atau teksnya
// persis username, supaya link lain di dialog tidak ikut terambil.
export function collectUsernamesFromDialog(limit) {
  const RESERVED = new Set(['p', 'reel', 'reels', 'explore', 'stories', 'accounts', 'direct', 'tv', 'about', 'legal', 'developer', 'help', 'privacy', 'terms', 'api', 'instagram', 'followers', 'following', 'web', 'blog', 'jobs', 'press', 'meta', 'oauth', 'auth', 'settings', 'saved', 'tagged', 'locations', 'directory', 'your_activity', 'emails', 'invite', 'challenge', 'graphql', 'ajax', 'static']);
  const root = document.querySelector('div[role="dialog"]') || document;
  const out = []; const seen = new Set();
  for (const a of root.querySelectorAll('a[href]')) {
    let href = a.getAttribute('href') || '';
    if (href.startsWith('http')) { try { href = new URL(href).pathname; } catch { continue; } }
    if (!href.startsWith('/')) continue;
    const seg = href.split('/').filter(Boolean);
    if (seg.length !== 1) continue;
    const name = seg[0];
    if (RESERVED.has(name.toLowerCase())) continue;
    if (!/^[A-Za-z0-9._]+$/.test(name)) continue;
    const hasAvatar = Boolean(a.querySelector('img'));
    if (!hasAvatar && (a.textContent || '').trim() !== name) continue;
    if (seen.has(name)) continue;
    seen.add(name); out.push(name);
    if (out.length >= limit) break;
  }
  return out;
}

// Membuka dialog followers/following dari header profil.
// Fakta terverifikasi 16 Nov 2026: statistik followers/following di header
// adalah link dengan href "#" persis (bukan "/<user>/followers/"); dialog
// dibuka oleh script saat statistik diklik, URL tidak berubah. Karena itu
// statistik dicari dari teksnya ("681M followers", "307 followers", dst),
// bukan dari href.
async function openUserListDialog(page, kind) {
  const byRole = page.getByRole('link', { name: new RegExp(kind, 'i') }).first();
  if (await byRole.isVisible().catch(() => false)) {
    await byRole.click().catch(() => {});
  } else {
    await page.evaluate((k) => {
      const re = new RegExp(k, 'i');
      const header = document.querySelector('header') || document;
      const el = [...header.querySelectorAll('a, button, [role="link"], [role="button"]')].find((e) => re.test(e.textContent || ''));
      if (el) el.click();
    }, kind).catch(() => {});
  }
  for (let i = 0; i < 16; i++) {
    const open = await page.evaluate((k) => {
      const dlg = document.querySelector('div[role="dialog"]');
      if (!dlg) return false;
      const h = dlg.querySelector('h2, h1');
      return (h?.textContent || '').trim().toLowerCase() === k;
    }, kind).catch(() => false);
    if (open) return true;
    await sleep(500);
  }
  return false;
}

async function userList(page, username, kind, limit) {
  await page.goto(`https://www.instagram.com/${username}/`, { waitUntil: 'domcontentloaded' });
  await sleep(2500); await dismissDialogs(page);
  const opened = await openUserListDialog(page, kind);
  if (!opened) {
    return { users: [], dialogOpened: false, reason: `Dialog ${kind} tidak terbuka di profil @${username} (statistik tidak ditemukan / UI berubah / daftar tidak bisa dilihat akun ini).` };
  }
  let users = await page.evaluate(collectUsernamesFromDialog, limit).catch(() => []);
  let rounds = 0; let stale = 0;
  while (users.length < limit && rounds < 8 && stale < 2) {
    const before = users.length;
    await page.evaluate(() => {
      const dlg = document.querySelector('div[role="dialog"]');
      if (!dlg) return;
      const sc = [...dlg.querySelectorAll('*')].find((e) => e.scrollHeight > e.clientHeight + 40 && /(auto|scroll)/.test(getComputedStyle(e).overflowY || ''));
      const target = sc || dlg;
      target.scrollTop = target.scrollHeight;
    }).catch(() => {});
    await sleep(1000);
    users = await page.evaluate(collectUsernamesFromDialog, limit).catch(() => users);
    stale = users.length > before ? 0 : stale + 1;
    rounds++;
  }
  await page.keyboard.press('Escape').catch(() => {});
  return { users, dialogOpened: true };
}
export async function followersList({ username, limit = 30 }) {
  const page = await getPage();
  const r = await userList(page, username, 'followers', limit);
  return { username, kind: 'followers', count: r.users.length, users: r.users, dialogOpened: r.dialogOpened, ...(r.reason ? { reason: r.reason } : {}) };
}
export async function followingList({ username, limit = 30 }) {
  const page = await getPage();
  const r = await userList(page, username, 'following', limit);
  return { username, kind: 'following', count: r.users.length, users: r.users, dialogOpened: r.dialogOpened, ...(r.reason ? { reason: r.reason } : {}) };
}

export async function commentLike({ url, match }) {
  const page = await getPage();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await sleep(3000); await dismissDialogs(page);
  // Tombol like komentar adalah tombol berlabel "Like" di kanan barisnya
  // (selalu terlihat, bukan hover). Barisnya ditandai dari dalam halaman
  // (baris terkecil yang memuat teks komentar) lalu diklik lewat locator,
  // supaya tombol like postingan utama tidak salah klik.
  const state = await page.evaluate(tagCommentLikeButton, match).catch(() => null);
  if (state === 'unlike') return { liked: true, alreadyLiked: true, match, url };
  if (!state) return { liked: false, reason: `Komentar memuat "${match}" / tombol like-nya tidak ditemukan di halaman ini.`, url, match };
  if (env.dryRun) return { liked: false, dryRun: true, likeButtonFound: true, match, url };
  await page.locator('[data-mcp-like-target="like"]').first().click();
  await sleep(800);
  const after = await page.evaluate(tagCommentLikeButton, match).catch(() => null);
  await page.evaluate(() => document.querySelectorAll('[data-mcp-like-target]').forEach((e) => e.removeAttribute('data-mcp-like-target'))).catch(() => {});
  return { liked: after === 'unlike', match, url };
}

export async function postSave({ url }) {
  const page = await getPage();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await sleep(2500); await dismissDialogs(page);
  const remove = page.locator('svg[aria-label="Remove"]').first();
  if (await remove.isVisible().catch(() => false)) return { saved: true, alreadySaved: true, url };
  if (env.dryRun) return { saved: false, dryRun: true, wouldSave: url };
  await page.locator('svg[aria-label="Save"]').first().click(); await sleep(1000);
  return { saved: true, url };
}

// Hapus post MILIK SENDIRI dari URL-nya. Menolak bila penulis post bukan akun yang login.
export async function postDelete({ url }) {
  const page = await getPage();
  const me = (await status()).signedInUser;
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await sleep(2500); await dismissDialogs(page);
  const author = await page.evaluate(() => {
    const segOf = (a) => (a?.getAttribute('href') || '').split('/').filter(Boolean);
    const headerLink = document.querySelector('article header a[href^="/"]');
    if (headerLink && segOf(headerLink).length === 1) return segOf(headerLink)[0];
    const seg = location.pathname.split('/').filter(Boolean);
    return seg.length >= 3 && (seg[1] === 'p' || seg[1] === 'reel') ? seg[0] : '';
  }).catch(() => '');
  if (me && author && author !== me) return { deleted: false, reason: `Post ini milik @${author}, bukan akun login @${me}. post_delete hanya untuk post sendiri.`, url };
  const more = page.locator('svg[aria-label="More options"], svg[aria-label="More Options"]').first();
  if (!(await more.isVisible().catch(() => false))) return { deleted: false, reason: 'Tombol opsi (titik tiga) tidak ditemukan di post ini.', url };
  await more.click(); await sleep(1200);
  const del = page.getByRole('button', { name: /^delete$/i }).first();
  if (!(await del.isVisible().catch(() => false))) return { deleted: false, reason: 'Menu Delete tidak muncul (mungkin bukan post sendiri / UI berubah).', url };
  if (env.dryRun) { await page.keyboard.press('Escape').catch(() => {}); return { deleted: false, dryRun: true, wouldDelete: url, author }; }
  await del.click(); await sleep(1500);
  const confirm = page.getByRole('button', { name: /^delete$/i }).first();
  if (await confirm.isVisible().catch(() => false)) { await confirm.click(); await sleep(2000); }
  return { deleted: true, url, author };
}

// ---------- STORY & NOTIFIKASI ----------
export async function notificationsList({ limit = 20 } = {}) {
  const page = await getPage();
  await page.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded' });
  await sleep(2500); await dismissDialogs(page);
  const btn = page.locator('svg[aria-label="Notifications"]').first();
  await btn.click(); await sleep(2500);
  const items = await page.evaluate((lim) => {
    const panel = [...document.querySelectorAll('div, section')].find((e) => /Notifications|Notifikasi/.test(e.querySelector('h2,h1,span')?.textContent || ''));
    const root = panel || document.body;
    return [...root.querySelectorAll('a[href^="/"], div[role="button"]')]
      .map((e) => (e.innerText || '').replace(/\s+/g, ' ').trim()).filter((t) => t.length > 8)
      .filter((v, i, a) => a.indexOf(v) === i).slice(0, lim).map((text) => ({ text: text.slice(0, 220) }));
  }, limit).catch(() => []);
  return { count: items.length, notifications: items, note: 'Panel notifikasi web; urutan & isi mengikuti tampilan IG saat dipanggil.' };
}

export async function storyView({ username }) {
  const page = await getPage();
  await page.goto(`https://www.instagram.com/stories/${username}/`, { waitUntil: 'domcontentloaded' });
  await sleep(3500); await dismissDialogs(page);
  const info = await page.evaluate(() => ({
    url: location.href,
    hasReplyBox: Boolean(document.querySelector('textarea, input[placeholder*="Reply" i], input[placeholder*="Balas" i]')),
    text: (document.body.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 300),
  })).catch(() => ({}));
  return { username, viewed: page.url().includes('/stories/'), ...info, note: 'Membuka story menandainya sebagai sudah dilihat.' };
}

export async function storyReply({ username, text }) {
  const page = await getPage();
  await page.goto(`https://www.instagram.com/stories/${username}/`, { waitUntil: 'domcontentloaded' });
  await sleep(3500); await dismissDialogs(page);
  const box = page.locator('textarea, input[placeholder*="Reply" i], input[placeholder*="Balas" i]').first();
  if (!(await box.isVisible().catch(() => false))) return { sent: false, reason: 'Kotak reply story tidak ditemukan (mungkin tidak ada story aktif).', username };
  if (env.dryRun) return { sent: false, dryRun: true, wouldSend: text, username };
  await box.click(); await box.pressSequentially(text, { delay: 40 }); await sleep(700);
  const send = page.getByRole('button', { name: /^(send|kirim)$/i }).first();
  if (await send.isVisible().catch(() => false)) await send.click(); else await box.press('Enter');
  await sleep(1200);
  return { sent: true, username, text, via: 'story reply (masuk sebagai DM)' };
}

export async function storiesTray({ limit = 20 } = {}) {
  const page = await getPage();
  await page.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded' });
  await sleep(3000); await dismissDialogs(page);
  const stories = await page.evaluate((lim) => {
    const out = []; const seen = new Set();
    for (const a of document.querySelectorAll('a[href^="/stories/"]')) {
      const seg = a.getAttribute('href').split('/').filter(Boolean);
      if (seg[1] && !seen.has(seg[1])) { seen.add(seg[1]); out.push({ username: seg[1], url: 'https://www.instagram.com' + a.getAttribute('href') }); if (out.length >= lim) break; }
    }
    return out;
  }, limit).catch(() => []);
  return { count: stories.length, stories, note: 'Daftar akun dengan story aktif di tray beranda saat ini (urut sesuai tampilan IG).' };
}

// Buka pembuat story: klik avatar story sendiri di tray (atau "Add to your story" bila story sudah ada).
async function openStoryCreator(page) {
  const me = (await status()).signedInUser;
  await page.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded' });
  await sleep(2500); await dismissDialogs(page);
  const own = page.locator(`a[href^="/stories/${me}/"]`).first();
  if (await own.isVisible().catch(() => false)) { await own.click(); await sleep(2500); }
  const addMore = page.getByText(/add to your story/i).first();
  if (await addMore.isVisible().catch(() => false)) { await addMore.click(); await sleep(2000); }
  return me;
}

async function shareStory(page) {
  const share = page.getByRole('button', { name: /^(your story|add to story|share)$/i }).first();
  if (await share.isVisible().catch(() => false)) { await share.click(); await sleep(3000); return true; }
  const byText = page.getByText(/^your story$/i).first();
  if (await byText.isVisible().catch(() => false)) { await byText.click(); await sleep(3000); return true; }
  return false;
}

// Buat story: dari file gambar, atau story teks (bila IG web akun ini mendukung editor teks).
export async function storyCreate({ file, text } = {}) {
  if (!file && !text) throw new Error('Beri file gambar, atau text untuk story teks.');
  const page = await getPage();
  await openStoryCreator(page);
  if (file) {
    const input = page.locator('input[type="file"]').first();
    if (!(await input.count().catch(() => 0))) return { created: false, reason: 'Input file story tidak muncul setelah membuka pembuat story (UI IG web berubah / fitur belum tersedia untuk akun ini).' };
    await input.setInputFiles(file); await sleep(3500);
  } else {
    const aa = page.locator('svg[aria-label*="text" i], button:has-text("Aa")').first();
    if (!(await aa.isVisible().catch(() => false))) return { created: false, reason: 'Editor story teks tidak ditemukan di IG web akun ini. Story teks mungkin hanya ada di aplikasi mobile; gunakan file gambar sebagai gantinya.' };
    await aa.click(); await sleep(1500);
    const box = page.locator('textarea, div[role="textbox"][contenteditable="true"]').first();
    await box.click(); await box.pressSequentially(text, { delay: 35 }); await sleep(800);
  }
  if (env.dryRun) return { created: false, dryRun: true, prepared: file || text, note: 'Editor story terbuka; berhenti sebelum dibagikan.' };
  const shared = await shareStory(page);
  return shared ? { created: true, via: file ? 'image' : 'text', content: file || text } : { created: false, reason: 'Tombol bagikan story ("Your story") tidak ditemukan di editor.' };
}

// Buat story dengan stiker POLLING: pertanyaan + 2 pilihan (bawaan IG), di atas gambar atau teks.
export async function storyCreatePoll({ file, text, question, options = ['Yes', 'No'] } = {}) {
  if (!question) throw new Error('question wajib diisi untuk polling.');
  const opts = (options.length >= 2 ? options : ['Yes', 'No']).slice(0, 2);
  const page = await getPage();
  await openStoryCreator(page);
  if (file) {
    const input = page.locator('input[type="file"]').first();
    if (!(await input.count().catch(() => 0))) return { created: false, reason: 'Input file story tidak muncul; polling butuh story gambar di IG web.' };
    await input.setInputFiles(file); await sleep(3500);
  } else if (text) {
    const base = await storyCreate({ text });
    if (base.created === false && base.reason) return { created: false, reason: base.reason };
    return { created: false, reason: 'Polling di atas story teks belum didukung alur ini; gunakan file gambar + question.' };
  } else {
    return { created: false, reason: 'Beri file gambar untuk story polling.' };
  }
  const sticker = page.locator('svg[aria-label="Sticker"], svg[aria-label="Stickers"]').first();
  if (!(await sticker.isVisible().catch(() => false))) return { created: false, reason: 'Tombol stiker tidak ditemukan di editor story web (fitur stiker IG web terbatas per akun). Story tidak dibagikan.' };
  await sticker.click(); await sleep(1500);
  const poll = page.getByText(/^poll$/i).first();
  if (!(await poll.isVisible().catch(() => false))) return { created: false, reason: 'Stiker POLL tidak tersedia di panel stiker web akun ini. Story tidak dibagikan.' };
  await poll.click(); await sleep(1500);
  const q = page.locator('textarea[placeholder*="question" i], input[placeholder*="question" i], div[role="textbox"]').first();
  if (await q.isVisible().catch(() => false)) { await q.click(); await q.pressSequentially(question, { delay: 35 }); }
  const optInputs = page.locator('input[placeholder*="option" i], textarea[placeholder*="option" i]');
  for (let i = 0; i < opts.length; i++) {
    const oi = optInputs.nth(i);
    if (await oi.isVisible().catch(() => false)) { await oi.click(); await oi.pressSequentially(opts[i], { delay: 35 }); }
  }
  const done = page.getByRole('button', { name: /^done$/i }).first();
  if (await done.isVisible().catch(() => false)) { await done.click(); await sleep(1000); }
  if (env.dryRun) return { created: false, dryRun: true, pollPlaced: true, question, options: opts, note: 'Polling terpasang di editor; berhenti sebelum dibagikan.' };
  const shared = await shareStory(page);
  return shared ? { created: true, via: 'poll', question, options: opts } : { created: false, reason: 'Tombol bagikan story tidak ditemukan setelah polling terpasang.' };
}

// Hapus story aktif MILIK SENDIRI (yang sedang tayang).
export async function storyDelete() {
  const page = await getPage();
  const me = (await status()).signedInUser;
  if (!me) throw new Error('Tidak bisa menentukan akun login.');
  await page.goto(`https://www.instagram.com/stories/${me}/`, { waitUntil: 'domcontentloaded' });
  await sleep(3500); await dismissDialogs(page);
  if (!page.url().includes('/stories/')) return { deleted: false, reason: 'Tidak ada story aktif milik sendiri saat ini.' };
  const more = page.locator('svg[aria-label="More options"], svg[aria-label="More Options"]').first();
  if (!(await more.isVisible().catch(() => false))) return { deleted: false, reason: 'Menu opsi story tidak ditemukan.' };
  await more.click(); await sleep(1200);
  const del = page.getByRole('button', { name: /^delete/i }).first();
  if (!(await del.isVisible().catch(() => false))) { await page.keyboard.press('Escape').catch(() => {}); return { deleted: false, reason: 'Opsi Delete tidak ada di menu story.' }; }
  if (env.dryRun) { await page.keyboard.press('Escape').catch(() => {}); return { deleted: false, dryRun: true, wouldDelete: 'story aktif milik sendiri' }; }
  await del.click(); await sleep(1500);
  const confirm = page.getByRole('button', { name: /^delete$/i }).first();
  if (await confirm.isVisible().catch(() => false)) { await confirm.click(); await sleep(2000); }
  return { deleted: true, username: me };
}

// ---------- CREATE POST ----------
export async function postCreate({ files, caption = '' }) {
  if (!files?.length) throw new Error('files kosong: beri minimal 1 path gambar.');
  const page = await getPage();
  await page.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded' });
  await sleep(2000); await dismissDialogs(page);
  await page.locator(S.post.newPostBtn).first().click();
  await sleep(2000);
  const input = page.locator(S.post.fileInput).first();
  await input.setInputFiles(files);
  await sleep(3000);
  // Lewati layar crop/filter dengan tombol Next (maks 2x), tanpa mengubah apa pun.
  for (let i = 0; i < 2; i++) {
    const next = page.getByRole('button', { name: /^next$/i }).first();
    if (await next.isVisible().catch(() => false)) { await next.click(); await sleep(2000); }
  }
  if (caption) {
    const cap = page.locator(S.post.captionBox).first();
    if (await cap.isVisible().catch(() => false)) { await cap.click(); await cap.fill(caption); await sleep(600); }
  }
  if (env.dryRun) return { posted: false, dryRun: true, prepared: files, caption, note: 'Berhenti sebelum Share. Set IG_DRY_RUN=false untuk benar-benar posting.' };
  const share = page.getByRole('button', { name: /^share$/i }).first();
  await share.click(); await sleep(4000);
  return { posted: true, files, caption };
}
