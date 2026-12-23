import { S, clamp, mb, createResolvers } from './helpers.js';

/**
 * What is running right now, and the controls for it: pm2 processes, the
 * apps' own output, and stop/start/restart at service, project and process
 * level.
 *
 * Logs are the reason most people open the panel at all, so they are trimmed
 * but never merged: stdout and stderr stay apart, because "it printed
 * something" and "it printed an error" are different answers.
 */
export function runtimeTools(api) {
  const { resolveService, resolveProject } = createResolvers(api);

  const grepLines = (lines, needle) =>
    needle ? lines.filter((l) => String(l).toLowerCase().includes(needle.toLowerCase())) : lines;

  return [
    {
      name: 'get_logs',
      title: 'Runtime logs',
      description:
        "A service's runtime logs as the app is writing them now, stdout and stderr kept apart. This is the app's own output, not the build log — use get_deployment for that.",
      inputSchema: {
        type: 'object',
        properties: {
          service: S.service,
          lines: { type: 'number', description: 'Lines per stream (default 60, max 500).' },
          grep: { type: 'string', description: 'Only lines containing this text (case-insensitive).' },
          stream: { type: 'string', enum: ['both', 'stdout', 'stderr'], description: 'Which stream (default both).' },
        },
        required: ['service'],
      },
      perm: 'logs',
      readOnly: true,
      async run({ service: ref, lines = 60, grep = '', stream = 'both' }) {
        const { project, service } = await resolveService(ref);
        const n = clamp(lines, 1, 500, 60);
        const data = await api('GET', `/services/${service.id}/logs?lines=${n}`);
        if (!data.found) {
          return { note: `No pm2 process "${data.pm2Name}" — the service has not been deployed.` };
        }
        const out = grepLines(data.out || [], grep);
        const err = grepLines(data.err || [], grep);
        return {
          ref: `${project.name}/${service.name}`,
          pm2: data.pm2Name,
          status: data.status,
          ...(grep ? { grep, matched: out.length + err.length } : {}),
          ...(stream !== 'stderr' ? { stdout: out.join('\n') } : {}),
          ...(stream !== 'stdout' ? { stderr: err.join('\n') } : {}),
        };
      },
    },
    {
      name: 'get_process_logs',
      title: 'Logs of any process',
      description:
        'The tail of any pm2 process on the box by its pm2 name — including processes this panel does not manage. For a panel service, get_logs is the one to use.',
      inputSchema: {
        type: 'object',
        properties: {
          pm2Name: { type: 'string', description: 'The pm2 process name, as list_processes shows it.' },
          lines: { type: 'number', description: 'Lines per stream (default 60, max 500).' },
          grep: { type: 'string', description: 'Only lines containing this text (case-insensitive).' },
        },
        required: ['pm2Name'],
      },
      perm: 'processes',
      readOnly: true,
      async run({ pm2Name, lines = 60, grep = '' }) {
        const n = clamp(lines, 1, 500, 60);
        const data = await api('GET', `/system/processes/${encodeURIComponent(pm2Name)}/logs?lines=${n}`);
        if (!data.found) return { note: `No pm2 process called "${pm2Name}".` };
        return {
          pm2: data.pm2Name,
          status: data.status,
          stdout: grepLines(data.out || [], grep).join('\n'),
          stderr: grepLines(data.err || [], grep).join('\n'),
        };
      },
    },
    {
      name: 'list_processes',
      title: 'All processes',
      description:
        'All pm2 processes on the server with status, cpu, memory, uptime and restart count. A high restart count with a short uptime is a process in a crash loop.',
      inputSchema: { type: 'object', properties: {} },
      perm: 'processes',
      readOnly: true,
      async run() {
        const { processes } = await api('GET', '/system/processes');
        return (processes || []).map((p) => ({
          name: p.name,
          status: p.status,
          pid: p.pid,
          cpu: p.cpu,
          memoryMb: mb(p.memory),
          // pm2 reports pm_uptime: the epoch ms it STARTED at, not a duration.
          startedAt: p.uptime ? new Date(p.uptime).toISOString() : null,
          uptimeSeconds: p.uptime ? Math.round((Date.now() - p.uptime) / 1000) : null,
          restarts: p.restarts,
        }));
      },
    },
    {
      name: 'restart_service',
      title: 'Restart a service',
      description:
        "Restart a service's pm2 process without rebuilding — the quickest way to pick up a variable change or clear a wedged process.",
      inputSchema: { type: 'object', properties: { service: S.service }, required: ['service'] },
      perm: 'processControl',
      async run({ service: ref }) {
        const { project, service } = await resolveService(ref);
        const name = service.pm2Name || service.name;
        await api('POST', `/system/processes/${encodeURIComponent(name)}/restart`);
        return { ref: `${project.name}/${service.name}`, pm2: name, action: 'restart', ok: true };
      },
    },
    {
      name: 'stop_service',
      title: 'Stop a service',
      description: "Stop a service's pm2 process. The state is saved, so it stays stopped across a reboot.",
      inputSchema: { type: 'object', properties: { service: S.service }, required: ['service'] },
      perm: 'deploy',
      async run({ service: ref }) {
        const { project, service } = await resolveService(ref);
        const res = await api('POST', `/services/${service.id}/stop`);
        return { ref: `${project.name}/${service.name}`, ...res };
      },
    },
    {
      name: 'start_service',
      title: 'Start a service',
      description: "Start a service's pm2 process again after it was stopped.",
      inputSchema: { type: 'object', properties: { service: S.service }, required: ['service'] },
      perm: 'deploy',
      async run({ service: ref }) {
        const { project, service } = await resolveService(ref);
        const res = await api('POST', `/services/${service.id}/start`);
        return { ref: `${project.name}/${service.name}`, ...res };
      },
    },
    {
      name: 'control_project',
      title: 'Stop or start a project',
      description:
        "Stop or start every process in a project at once — what the project header's buttons do. Static services have no process and are skipped.",
      inputSchema: {
        type: 'object',
        properties: { project: S.project, action: { type: 'string', enum: ['stop', 'start'] } },
        required: ['project', 'action'],
      },
      perm: 'deploy',
      async run({ project: ref, action }) {
        if (!['stop', 'start'].includes(action)) throw new Error('action must be stop or start');
        const project = await resolveProject(ref);
        const res = await api('POST', `/projects/${project.id}/${action}`);
        return { project: project.name, action, ok: res.ok, results: res.results };
      },
    },
    {
      name: 'control_process',
      title: 'Control any process',
      description:
        'Restart, stop or start any pm2 process on the box by name — including ones this panel does not manage.',
      inputSchema: {
        type: 'object',
        properties: {
          pm2Name: { type: 'string', description: 'The pm2 process name, as list_processes shows it.' },
          action: { type: 'string', enum: ['restart', 'stop', 'start'] },
        },
        required: ['pm2Name', 'action'],
      },
      perm: 'processControl',
      async run({ pm2Name, action }) {
        if (!['restart', 'stop', 'start'].includes(action)) {
          throw new Error('action must be restart, stop or start');
        }
        await api('POST', `/system/processes/${encodeURIComponent(pm2Name)}/${action}`);
        return { pm2: pm2Name, action, ok: true };
      },
    },
  ].map((t) => ({ ...t, group: 'Running services' }));
}
