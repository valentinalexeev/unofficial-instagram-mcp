import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';

const EVENT = 'instagram.message.created';
const HOUR = 3600000;
const ACCOUNT = /^[a-zA-Z0-9._]{1,30}$/;
const THREAD = /^[0-9]{1,64}$/;
const random = () => randomBytes(24).toString('base64url');
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const string = (description) => ({ type: 'string', description });
const schema = (properties) => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
});

export const dmEventDefinition = {
  name: EVENT,
  description: 'A verified incoming Instagram DM in a specific thread. Verification can mark messages as read.',
  delivery: ['webhook'],
  inputSchema: schema({
    account: string('Signed-in Instagram username from ig_status.'),
    thread_id: string('Numeric conversation ID from dm_list_threads, as a string.'),
  }),
  payloadSchema: schema({
    account: string('Receiving Instagram account.'),
    thread_id: string('Instagram conversation ID.'),
    username: string('Sender username when available.'),
    text: string('Verified text or attachment summary.'),
    spam: { type: 'boolean' },
  }),
};

export class EventError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

const blocked = new BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(address, bits);
for (const [address, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  blocked.addSubnet(address, bits, 'ipv6');
}
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

export function publicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address);
  return family === 6 && !address.includes('%') && globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

function callbackURL(raw) {
  try {
    if (typeof raw !== 'string' || raw.length > 4096 || /[\x00-\x20\x7f#]/.test(raw)) throw new Error();
    const url = new URL(raw);
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    if (url.protocol !== 'https:' || url.port || url.username || url.password ||
        (isIP(hostname) && !publicAddress(hostname))) throw new Error();
    return url.href;
  } catch {
    throw new EventError(-32602, 'Expected a public HTTPS callback on port 443');
  }
}

function signingKey(secret) {
  if (typeof secret !== 'string' || !secret.startsWith('whsec_') || secret.length > 96) return null;
  const raw = secret.slice(6);
  const key = Buffer.from(raw, 'base64');
  return key.length >= 24 && key.length <= 64 && key.toString('base64') === raw ? raw : null;
}

export function signedHeaders(id, subscriptionID, body, keys, timestamp = Math.floor(Date.now() / 1000)) {
  const signatures = keys.map(key => {
    const hmac = createHmac('sha256', Buffer.from(key, 'base64'));
    return 'v1,' + hmac.update(id + '.' + timestamp + '.').update(body).digest('base64');
  });
  return {
    'Content-Type': 'application/json',
    'Webhook-Id': id,
    'Webhook-Timestamp': String(timestamp),
    'Webhook-Signature': signatures.join(' '),
    'X-MCP-Subscription-Id': subscriptionID,
  };
}

// HTTPS retains the callback hostname for certificate checks. Only addresses
// validated by this lookup can be used to open the socket.
function publicLookup(host, options, cb) {
  lookup(host, { all: true }, (err, records) => {
    if (err) return cb(err);
    if (!records.length || records.some(({ address }) => !publicAddress(address)))
      return cb(new Error('Callback address is not public'));
    if (options.all) return cb(null, records);
    return cb(null, records[0].address, records[0].family);
  });
}

function post(url, id, subscriptionID, body, keys, verification = false) {
  return new Promise((resolve, reject) => {
    const req = request(callbackURL(url), {
      method: 'POST', agent: false, lookup: publicLookup, signal: AbortSignal.timeout(10000),
      headers: { ...signedHeaders(id, subscriptionID, body, keys), 'Content-Length': body.length },
    }, res => {
      res.on('error', reject);
      if (!verification || res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        resolve({ status: res.statusCode });
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 4096) {
          res.destroy(new Error('Verification response too large'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, echo: JSON.parse(Buffer.concat(chunks).toString())?.challenge }); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

export class DmEventSubscriptions {
  constructor({ path, watcher, send = post, now = Date.now }) {
    this.path = path;
    this.watcher = watcher;
    this.send = send;
    this.now = now;
    this.managed = false;
    this.inFlight = new Set();
    this.mutations = Promise.resolve();
    try {
      this.rows = new Map(JSON.parse(readFileSync(path, 'utf8')));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      this.rows = new Map();
    }
  }

  save(rows) {
    const temp = this.path + '.' + random();
    try {
      writeFileSync(temp, JSON.stringify([...rows]), { flag: 'wx', mode: 0o600, flush: true });
      renameSync(temp, this.path);
    } finally {
      rmSync(temp, { force: true });
    }
    this.rows = rows;
  }

  change(id, row) {
    const rows = new Map(this.rows);
    if (row) rows.set(id, row);
    else rows.delete(id);
    this.save(rows);
  }

  serialize(fn) {
    const result = this.mutations.then(fn);
    this.mutations = result.catch(() => {});
    return result;
  }

  async ready() {
    let status = this.watcher.status();
    if (!status.running) {
      this.managed = true;
      status = await this.watcher.start();
    }
    return status;
  }

  async handle(method, params = {}) {
    if (method === 'events/list') {
      if (params.cursor != null) throw new EventError(-32602, 'Invalid event catalog cursor');
      return { events: [dmEventDefinition] };
    }
    if (params.name !== EVENT) throw new EventError(-32023, 'Unknown event name', { kind: 'event' });
    const { account, thread_id: thread } = params.arguments ?? {};
    if (typeof account !== 'string' || !ACCOUNT.test(account) ||
        typeof thread !== 'string' || !THREAD.test(thread) || Object.keys(params.arguments).length !== 2)
      throw new EventError(-32602, 'Expected account and thread_id');
    const unsubscribe = method === 'events/unsubscribe';
    const mode = params.delivery?.mode ?? (unsubscribe ? 'webhook' : null);
    if (mode !== 'webhook') throw new EventError(-32602, 'Expected webhook delivery');
    const url = callbackURL(params.delivery?.url);
    const scope = { account: account.toLowerCase(), thread_id: thread };
    const id = 'sub_ig_' + digest([EVENT, scope, url]); // The stdio process serves one owner.
    if (unsubscribe) return this.serialize(() => {
      if (this.rows.has(id)) this.change(id, null);
      return {};
    });
    const key = signingKey(params.delivery?.secret);
    const ttl = params.ttlMs ?? HOUR;
    if (params.cursor != null || !key || !Number.isSafeInteger(ttl) || ttl <= 0)
      throw new EventError(-32602, 'Expected a whsec_ signing key, a valid lifetime, and no replay cursor');

    return this.serialize(async () => {
      const status = await this.ready();
      if (!status.baselineDone || status.signedInUser?.toLowerCase() !== scope.account)
        throw new EventError(-32023, 'The requested Instagram account has no ready DM watcher', { kind: 'event' });
      let sub = this.rows.get(id);
      const refresh = sub?.expires > this.now();
      if (!refresh) {
        if ([...this.rows.values()].filter(row => row.expires > this.now()).length >= 50)
          throw new EventError(-32000, 'Instagram subscription limit reached');
        const challenge = random();
        const body = Buffer.from(JSON.stringify({ type: 'verification', challenge }));
        try {
          const { status, echo } = await this.send(url, 'msg_verification_' + random(), id, body, [key], true);
          if (status < 200 || status >= 300 || typeof echo !== 'string' ||
              Buffer.byteLength(echo) !== challenge.length || !timingSafeEqual(Buffer.from(echo), Buffer.from(challenge)))
            throw new Error('Callback challenge mismatch');
        } catch (err) {
          const reason = err.name === 'AbortError' || err.name === 'TimeoutError' ? 'timeout' : 'challenge_failed';
          throw new EventError(-32015, 'Callback verification failed', { reason });
        }
      }
      const now = this.now();
      if (!refresh || sub.expires <= now) sub = { scope, url, pending: [] };
      // Re-read pending deliveries after awaits. A watcher callback can have queued events.
      else sub = this.rows.get(id) ?? sub;
      const expires = now + Math.min(ttl, 24 * HOUR);
      const rotated = sub.key && sub.key !== key ? { oldKey: sub.key, rotateUntil: now + 300000 } : {};
      this.change(id, { ...sub, ...rotated, key, expires });
      return { id, refreshBefore: new Date(expires).toISOString(), cursor: null, truncated: false };
    });
  }

  record(event) {
    if (event.type !== 'dm_new_message' || !THREAD.test(event.threadId)) return;
    const account = this.watcher.status().signedInUser?.toLowerCase();
    const now = this.now();
    const rows = new Map(this.rows);
    const eventId = 'evt_ig_' + random();
    const data = {
      account, thread_id: event.threadId, username: event.username, text: event.text, spam: event.spam,
    };
    const body = { eventId, name: EVENT, timestamp: event.detectedAt, data, cursor: null };
    let changed = false;
    for (const [id, sub] of rows) {
      if (sub.expires <= now || sub.scope.account !== account || sub.scope.thread_id !== event.threadId) continue;
      if (sub.pending.length >= 32) {
        console.error('[events] Instagram delivery queue is full');
        continue;
      }
      rows.set(id, { ...sub, pending: [...sub.pending, { body, attempt: 0, next: now }] });
      changed = true;
    }
    if (changed) this.save(rows);
  }

  async deliver(id, sub) {
    this.inFlight.add(id);
    const item = sub.pending[0];
    const body = Buffer.from(JSON.stringify(item.body));
    const keys = [sub.key];
    if (sub.oldKey && sub.rotateUntil > this.now()) keys.push(sub.oldKey);
    try {
      let status;
      try {
        ({ status } = await this.send(sub.url, item.body.eventId, id, body, keys));
      } catch {
        status = 503;
      }
      const current = this.rows.get(id);
      if (current?.pending[0]?.body.eventId !== item.body.eventId) return;
      if (status === 410) {
        this.change(id, null);
        return;
      }
      const attempt = item.attempt + 1;
      const retry = (status === 408 || status === 429 || status >= 500) && attempt < 6;
      const pending = current.pending.slice(1);
      if (retry) pending.unshift({ ...item, attempt, next: this.now() + 5000 * 2 ** attempt });
      this.change(id, { ...current, pending });
    } finally {
      this.inFlight.delete(id);
    }
  }

  async tick() {
    const status = await this.serialize(async () => {
      const now = this.now();
      const rows = new Map([...this.rows].filter(([, row]) => row.expires > now));
      if (rows.size !== this.rows.size) this.save(rows);
      if (rows.size) return this.ready();
      if (this.managed) {
        this.watcher.stop();
        this.managed = false;
      }
      return null;
    });
    const account = status?.signedInUser?.toLowerCase();
    if (!status?.baselineDone || !account) return;
    const now = this.now();
    const ready = [...this.rows].filter(([id, sub]) => sub.scope.account === account &&
      sub.expires > now && sub.pending[0]?.next <= now && !this.inFlight.has(id))
      .slice(0, Math.max(0, 8 - this.inFlight.size));
    await Promise.all(ready.map(([id, sub]) => this.deliver(id, sub)));
  }
}
