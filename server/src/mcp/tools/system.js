import { mb } from './helpers.js';

/**
 * The machine itself, and the one piece of GitHub wiring the panel needs a
 * human to paste somewhere.
 */
export function systemTools(api) {
  return [
    {
      name: 'server_info',
      title: 'About this server',
      description:
        "The machine: CPU, memory, disk, OS, network addresses, installed runtime versions (node, npm, git, nginx, pm2, databases) and the panel's own counts. Start here when something needs a version check.",
      inputSchema: { type: 'object', properties: {} },
      perm: 'serverInfo',
      readOnly: true,
      run: () => api('GET', '/system/info'),
    },
    {
      name: 'server_stats',
      title: 'Load right now',
      description:
        'A quick read of load, memory, disk and network — cheaper than server_info and safe to call repeatedly while watching something.',
      inputSchema: { type: 'object', properties: {} },
      perm: 'metrics',
      readOnly: true,
      async run() {
        const { system } = await api('GET', '/system/stats');
        return {
          host: system.hostname,
          loadAvg: system.load,
          cpus: system.cpus,
          uptimeSeconds: system.uptime,
          memoryUsedMb: mb(system.memory?.used),
          memoryTotalMb: mb(system.memory?.total),
          disk: system.disk,
          network: system.net,
        };
      },
    },
    {
      name: 'speedtest',
      title: 'Measure the connection',
      description:
        "Measure this server's internet connection, one phase at a time: ping, then download, then upload. It uses real bandwidth, so run it when that is actually the question.",
      inputSchema: {
        type: 'object',
        properties: { phase: { type: 'string', enum: ['ping', 'download', 'upload'] } },
        required: ['phase'],
      },
      perm: 'serverInfo',
      run: ({ phase }) => api('POST', `/system/speedtest/${encodeURIComponent(phase)}`),
    },
    {
      name: 'github_webhook_info',
      title: 'GitHub webhook setup',
      description:
        'Everything GitHub\'s "Add webhook" form asks for — URL, secret, content type, event — plus every repo this panel deploys from, with a link to its webhook settings and whether auto-deploy is on for the services behind it. Owner only: the secret is what makes a push trusted.',
      inputSchema: { type: 'object', properties: {} },
      owner: true,
      readOnly: true,
      run: () => api('GET', '/system/webhook'),
    },
  ].map((t) => ({ ...t, group: 'Server' }));
}
