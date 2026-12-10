// The server owns only the blank tab it creates, never an existing user tab.
export function createIdleTabController({ enabled = true } = {}) {
  let active = 0;
  let usedContext = null;
  let idle = null;
  let parkedContext = null;
  let parking = null;
  let restoring = null;

  async function park(context) {
    if (!idle || idle.context !== context || idle.page.isClosed() || idle.page.url() !== 'about:blank') {
      idle = { context, page: await context.newPage() };
    }
    if (idle.page.url() !== 'about:blank') return;
    await idle.page.bringToFront();
    parkedContext = context;
  }

  return {
    get running() { return active > 0; },
    async use(context, page) {
      if (!active) return;
      usedContext = context;
      if (parkedContext === context) {
        parkedContext = null;
        restoring = page.bringToFront().catch(() => {}).finally(() => { restoring = null; });
      }
      if (restoring) await restoring;
    },
    async run(operation) {
      if (!enabled) return operation();
      active++;
      try {
        if (parking) await parking;
        return await operation();
      } finally {
        if (--active === 0 && usedContext) {
          const context = usedContext;
          usedContext = null;
          // Best effort: a closed browser or tab must not replace the tool result/error.
          parking = park(context).catch(() => {});
          await parking;
          parking = null;
        }
      }
    },
  };
}
