import { S, clamp, mb, createResolvers } from './helpers.js';

/**
 * Numbers: CPU and memory per service, HTTP traffic per domain, and the
 * comparative views the Statistics page shows.
 *
 * Series are summarised rather than handed over whole. The panel keeps a
 * two-minute live window at two-second cadence and hourly aggregates per
 * month; dumping either as raw points would fill a reply with arithmetic a
 * model then has to do itself, so each one comes back as current / average /
 * peak, with the sample count so the shape of the window is still visible.
 */
export function metricTools(api) {
  const { resolveService } = createResolvers(api);

  /** current / average / peak over a series, in one line each. */
  const summarise = (points, pick) => {
    const values = points.map(pick).filter((v) => Number.isFinite(v));
    if (!values.length) return null;
    return {
      now: +values[values.length - 1].toFixed(1),
      avg: +(values.reduce((a, b) => a + b, 0) / values.length).toFixed(1),
      peak: +Math.max(...values).toFixed(1),
      samples: values.length,
    };
  };

  return [
    {
      name: 'get_metrics',
      title: 'CPU and memory',
      description:
        "A service's resource use: live CPU and memory from pm2, the last couple of minutes summarised as now/average/peak, how much disk its folder takes, and the machine's own load at the same moment.",
      inputSchema: { type: 'object', properties: { service: S.service }, required: ['service'] },
      perm: 'metrics',
      readOnly: true,
      async run({ service: ref }) {
        const { project, service } = await resolveService(ref);
        const d = await api('GET', `/services/${service.id}/metrics`);
        const hist = d.history || [];
        return {
          ref: `${project.name}/${service.name}`,
          pm2: service.pm2Name || service.name,
          status: d.live?.status || null,
          restarts: d.live?.restarts ?? null,
          cpuPercent: summarise(hist, (p) => p.cpu),
          memoryMb: summarise(hist, (p) => (p.memory ? p.memory / 1048576 : 0)),
          diskMb: mb(d.serviceDisk?.used),
          folder: d.serviceDisk?.path || null,
          server: {
            loadAvg: d.system?.load,
            cpus: d.system?.cpus,
            memoryUsedMb: mb(d.system?.memory?.used),
            memoryTotalMb: mb(d.system?.memory?.total),
            diskUsedPercent: d.system?.disk?.percent ?? null,
          },
          monthsAvailable: d.months || [],
        };
      },
    },
    {
      name: 'get_traffic',
      title: 'HTTP traffic',
      description:
        "The HTTP traffic through a service's domains, read from nginx's own access logs: requests and bytes over the last hour, the status-code mix, the busiest paths, and a probe of each domain from inside the box so a 502 shows up as a 502. This is also the only metric a static site has — it has no process.",
      inputSchema: { type: 'object', properties: { service: S.service }, required: ['service'] },
      perm: 'metrics',
      readOnly: true,
      async run({ service: ref }) {
        const { project, service } = await resolveService(ref);
        const d = await api('GET', `/services/${service.id}/traffic`);
        const points = d.points || [];
        const sum = (k) => points.reduce((a, p) => a + (p[k] || 0), 0);
        return {
          ref: `${project.name}/${service.name}`,
          hosts: d.hosts || [],
          window: {
            minutes: points.length,
            requests: sum('req'),
            megabytes: +(sum('bytes') / 1048576).toFixed(2),
            byStatus: { '2xx': sum('s2'), '3xx': sum('s3'), '4xx': sum('s4'), '5xx': sum('s5') },
          },
          topPaths: (d.topPaths || []).slice(0, 8),
          probes: d.probes || [],
          diskMb: mb(d.serviceDisk?.used),
        };
      },
    },
    {
      name: 'metrics_history',
      title: 'A month of history',
      description:
        "A service's hourly CPU and memory history for one month, and its domains' hourly request totals — for questions about last week rather than right now.",
      inputSchema: {
        type: 'object',
        properties: {
          service: S.service,
          month: { type: 'string', description: 'YYYY-MM. get_metrics lists the months that have data.' },
          hours: { type: 'number', description: 'Return only the last N hours of it (default 72).' },
        },
        required: ['service', 'month'],
      },
      perm: 'metrics',
      readOnly: true,
      async run({ service: ref, month, hours = 72 }) {
        const { project, service } = await resolveService(ref);
        const n = clamp(hours, 1, 744, 72);
        const [proc, traffic] = await Promise.all([
          api('GET', `/services/${service.id}/metrics/history?month=${encodeURIComponent(month)}`),
          api('GET', `/services/${service.id}/traffic/history?month=${encodeURIComponent(month)}`).catch(() => ({ points: [] })),
        ]);
        const series = (proc.points || proc.proc || []).slice(-n);
        return {
          ref: `${project.name}/${service.name}`,
          month,
          hours: series.length,
          cpuPercent: summarise(series, (p) => p.cpu),
          memoryMb: summarise(series, (p) => (p.mem ? p.mem / 1048576 : 0)),
          requests: (traffic.points || []).slice(-n).reduce((a, p) => a + (p.req || 0), 0),
          points: series.slice(-24), // the last day, hour by hour, for shape
        };
      },
    },
    {
      name: 'statistics_overview',
      title: 'Server statistics',
      description:
        'The whole machine at a glance: CPU, memory, disk and network, every pm2 process with a count of how many are online, errored or stopped, and how many projects and services the panel holds.',
      inputSchema: { type: 'object', properties: {} },
      perm: 'statistics',
      readOnly: true,
      async run() {
        const d = await api('GET', '/system/overview');
        return {
          host: d.system?.hostname,
          cpu: { model: d.system?.cpuModel, cores: d.system?.cpus, loadAvg: d.system?.load },
          memory: { usedMb: mb(d.system?.memory?.used), totalMb: mb(d.system?.memory?.total) },
          disk: d.system?.disk,
          network: d.system?.net,
          uptimeSeconds: d.system?.uptime,
          node: d.system?.nodeVersion,
          processes: d.summary,
          counts: d.counts,
          monthsAvailable: d.months || [],
          worst: (d.processes || [])
            .slice()
            .sort((a, b) => (b.memory || 0) - (a.memory || 0))
            .slice(0, 5)
            .map((p) => ({ name: p.name, status: p.status, cpu: p.cpu, memoryMb: mb(p.memory), restarts: p.restarts })),
        };
      },
    },
    {
      name: 'project_usage',
      title: 'Usage per project',
      description:
        'Which project eats the most: CPU, memory, disk and requests per project, side by side. Live by default, or averaged and peaked over a past month.',
      inputSchema: {
        type: 'object',
        properties: { month: { type: 'string', description: 'YYYY-MM for a past month; omit for live.' } },
      },
      perm: 'statistics',
      readOnly: true,
      async run({ month } = {}) {
        const q = month ? `?month=${encodeURIComponent(month)}` : '';
        const d = await api('GET', `/system/projects${q}`);
        return {
          period: d.period,
          projects: (d.projects || []).map((p) => ({
            project: p.name,
            services: p.services,
            online: p.online,
            domains: p.domains,
            cpuPercent: p.cpu,
            cpuPeak: p.cpuMax,
            memoryMb: mb(p.mem),
            memoryPeakMb: mb(p.memMax),
            diskMb: mb(p.disk),
            requests: p.req,
            megabytes: +((p.bytes || 0) / 1048576).toFixed(1),
          })),
        };
      },
    },
    {
      name: 'storage_usage',
      title: 'Disk by folder',
      description:
        'How much disk every top-level folder under the projects root takes, biggest first, and which of them the panel manages. The scan takes a while on a full box, so the first call may answer "pending" — ask again.',
      inputSchema: { type: 'object', properties: {} },
      perm: 'statistics',
      readOnly: true,
      async run() {
        const d = await api('GET', '/system/storage');
        if (d.pending) return { pending: true, note: 'The scan has just started — ask again in a few seconds.' };
        return {
          root: d.root,
          scannedAt: new Date(d.scannedAt).toISOString(),
          refreshing: Boolean(d.refreshing),
          folders: (d.folders || []).map((f) => ({ name: f.name, sizeMb: mb(f.bytes), managed: f.managed })),
        };
      },
    },
  ].map((t) => ({ ...t, group: 'Metrics & statistics' }));
}
