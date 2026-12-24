// Instagram answers page loads with 429 when it sees too many of them, and
// more attempts prolong that. After a 429 every navigation is refused locally
// until a wait is over. The wait doubles with each further 429.
const BASE_MS = 2 * 60_000;
const MAX_MS = 60 * 60_000;
// A 429 this long after the previous wait ended starts from BASE_MS again.
const QUIET_MS = 60 * 60_000;
const MAX_RETRY_AFTER_MS = 24 * 60 * 60_000;

export class RateLimitError extends Error {
  constructor(until, now) {
    const retryAt = new Date(until).toISOString();
    super(`Instagram rate limit (429 Too Many Requests). Nothing is sent to Instagram until ${retryAt} (in ${Math.ceil((until - now) / 1000)} s). Do not retry before then.`);
    this.name = 'RateLimitError';
    this.retryAt = retryAt;
  }
}

export class RateLimit {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.until = 0;
    this.strikes = 0;
    this.blocked = false; // the last page load was refused with 429
  }

  // Throws while a wait is running.
  check() {
    const now = this.now();
    if (now < this.until) throw new RateLimitError(this.until, now);
  }

  hit(retryAfter) {
    const now = this.now();
    this.blocked = true;
    // Still waiting: this 429 belongs to the same refusal.
    if (now >= this.until) this.strikes = now - this.until < QUIET_MS ? this.strikes + 1 : 1;
    const seconds = Number(retryAfter);
    const asked = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - now;
    const wait = Math.min(BASE_MS * 2 ** (this.strikes - 1), MAX_MS);
    this.until = Math.max(this.until, now + Math.max(wait, Math.min(asked || 0, MAX_RETRY_AFTER_MS)));
    console.error(`[ratelimit] Instagram answered 429; next page load after ${new Date(this.until).toISOString()}`);
  }

  // Applies the limit to page.goto. Statuses come from the response event:
  // for a 429 without a body, goto throws and returns no response.
  guard(page) {
    page.on('response', (response) => {
      try {
        const request = response.request();
        if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
      } catch { return; } // the frame is already gone
      if (response.status() === 429) this.hit(response.headers()['retry-after']);
      else if (response.ok()) this.blocked = false;
    });
    const goto = page.goto.bind(page);
    page.goto = async (...args) => {
      this.check();
      try {
        return await goto(...args);
      } finally {
        this.check(); // a 429 replaces the result, or the browser's own error
      }
    };
  }
}

// One browser session, so one limit for all tools and the DM watcher.
export const rateLimit = new RateLimit();
