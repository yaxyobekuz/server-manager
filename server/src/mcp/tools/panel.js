/**
 * The panel managing itself.
 *
 * Owner only: an update replaces the code that enforces every permission,
 * including that one.
 */
export function panelTools(api) {
  return [
    {
      name: 'panel_status',
      title: 'Panel status',
      description:
        "The Deploy panel itself: the commit it runs, whether its repo has moved on, whether auto-update is on, and how the last self-update went.",
      inputSchema: { type: 'object', properties: {} },
      owner: true,
      readOnly: true,
      async run() {
        const [state, check] = await Promise.all([
          api('GET', '/panel?logLines=0'),
          api('GET', '/panel/check').catch((e) => ({ error: e.message })),
        ]);
        return {
          version: state.repo.version,
          branch: state.repo.branch,
          repo: state.repo.repoFullName,
          commit: state.repo.commit,
          localChanges: state.repo.localChanges,
          autoUpdate: state.settings.selfUpdateAuto,
          remote: check,
          lastUpdate: state.job
            ? { status: state.job.status, step: state.job.step, trigger: state.job.trigger, error: state.job.error }
            : null,
        };
      },
    },
    {
      name: 'update_panel',
      title: 'Update the panel',
      description:
        'Update the Deploy panel itself to the latest commit of its own repo and restart it. The panel goes away for a few seconds — including this MCP endpoint — and it rolls itself back if the new version fails to come up.',
      inputSchema: {
        type: 'object',
        properties: {
          force: { type: 'boolean', description: 'Rebuild and restart even with nothing new to pull.' },
          wait: { type: 'boolean', description: 'Wait for the result (default true).' },
        },
      },
      owner: true,
      async run({ force = false, wait = true }) {
        await api('POST', '/panel/update', { force });
        if (!wait) return { started: true, note: 'Use panel_status to see how it went.' };
        const deadline = Date.now() + 300_000;
        let job = null;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 3000));
          try {
            const state = await api('GET', '/panel?logLines=0');
            job = state.job;
            if (job && job.status !== 'running') break;
          } catch {
            /* the panel is restarting — that is expected here */
          }
        }
        if (!job) return { note: 'Started, but the panel did not report back in time. Check panel_status.' };
        return {
          status: job.status,
          from: job.from?.slice(0, 7) || null,
          to: job.to?.slice(0, 7) || null,
          upToDate: Boolean(job.upToDate),
          rebuilt: Boolean(job.rebuilt),
          restarted: Boolean(job.restarted),
          rolledBack: Boolean(job.rolledBack),
          error: job.error || null,
        };
      },
    },
    {
      name: 'panel_update_log',
      title: 'Self-update log',
      description: "The log of the panel's own last update, step by step — for when an update went wrong.",
      inputSchema: {
        type: 'object',
        properties: { lines: { type: 'number', description: 'Lines from the end (default 200).' } },
      },
      owner: true,
      readOnly: true,
      async run({ lines = 200 } = {}) {
        const n = Math.min(Math.max(Number(lines) || 200, 1), 2000);
        const state = await api('GET', `/panel?logLines=${n}`);
        return { job: state.job || null, log: state.log || state.logs || '' };
      },
    },
    {
      name: 'set_panel_settings',
      title: 'Panel settings',
      description:
        'Turn the panel\'s own auto-update on or off. With it on, a push to the panel\'s repo updates the panel the same way a push updates a service.',
      inputSchema: {
        type: 'object',
        properties: { autoUpdate: { type: 'boolean', description: 'Update the panel on every push to its repo.' } },
        required: ['autoUpdate'],
      },
      owner: true,
      async run({ autoUpdate }) {
        const { settings } = await api('PATCH', '/panel/settings', { selfUpdateAuto: Boolean(autoUpdate) });
        return { autoUpdate: settings.selfUpdateAuto };
      },
    },
  ].map((t) => ({ ...t, group: 'The panel' }));
}
