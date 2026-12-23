import { S, clamp, deploymentBrief, logTail, createResolvers } from './helpers.js';

/**
 * The deploy pipeline: starting one, following it, and reading why an old
 * one failed.
 *
 * `deploy_service` waits for the result by default and returns the tail of
 * the build log with it. A deploy that comes back as a bare "started" forces
 * the caller to poll and usually to guess; a deploy that comes back as
 * "failed, and here are the last 120 lines" can be acted on at once.
 */
export function deploymentTools(api) {
  const { resolveService, resolveProject } = createResolvers(api);

  /** Start a deploy and, unless told otherwise, wait for it to settle. */
  async function deployOne(service, { wait, timeoutSeconds, trigger = 'manual' }) {
    const { deployment } = await api('POST', `/services/${service.id}/deploy`, { trigger });
    if (!wait) {
      return { deploymentId: deployment.id, status: deployment.status, note: 'Started. Use get_deployment to follow it.' };
    }
    const deadline = Date.now() + clamp(timeoutSeconds, 10, 1800, 600) * 1000;
    let last = deployment;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2000));
      const res = await api('GET', `/services/${service.id}/deployments/${deployment.id}`);
      last = res.deployment;
      if (last.status !== 'building' && last.status !== 'deploying') break;
    }
    const running = last.status === 'building' || last.status === 'deploying';
    return {
      deploymentId: deployment.id,
      status: last.status,
      ...(running ? { note: 'Still running — it outlasted the wait, use get_deployment to follow it.' } : {}),
      commit: last.commit || null,
      log: logTail(last, last.status === 'success' ? 25 : 120),
    };
  }

  return [
    {
      name: 'deploy_service',
      title: 'Deploy a service',
      description:
        'Deploy a service: pull the branch, write .env, build, and start or restart it under pm2. Waits for the result by default and returns the final status with the tail of the build log, so a failure comes back explained.',
      inputSchema: {
        type: 'object',
        properties: {
          service: S.service,
          wait: { type: 'boolean', description: 'Wait for it to finish (default true).' },
          timeoutSeconds: { type: 'number', description: 'How long to wait (default 600).' },
        },
        required: ['service'],
      },
      perm: 'deploy',
      async run({ service: ref, wait = true, timeoutSeconds = 600 }) {
        const { project, service } = await resolveService(ref);
        const result = await deployOne(service, { wait, timeoutSeconds });
        return { ref: `${project.name}/${service.name}`, ...result };
      },
    },
    {
      name: 'deploy_project',
      title: 'Deploy a whole project',
      description:
        'Deploy every github-backed service in a project, one after another, and report each result. A service that fails does not stop the rest.',
      inputSchema: {
        type: 'object',
        properties: {
          project: S.project,
          wait: { type: 'boolean', description: 'Wait for each one (default true).' },
        },
        required: ['project'],
      },
      perm: 'deploy',
      async run({ project: ref, wait = true }) {
        const project = await resolveProject(ref);
        const services = (project.services || []).filter((s) => s.sourceType === 'github');
        if (!services.length) return { project: project.name, note: 'No github-backed services to deploy.' };
        const results = [];
        for (const s of services) {
          try {
            const r = await deployOne(s, { wait, timeoutSeconds: 600 });
            results.push({ service: s.name, status: r.status, deploymentId: r.deploymentId });
          } catch (err) {
            results.push({ service: s.name, status: 'error', error: err.message });
          }
        }
        return { project: project.name, results };
      },
    },
    {
      name: 'list_deployments',
      title: 'Deployment history',
      description: 'Recent deployments of a service: status, trigger, commit and timing. Newest first.',
      inputSchema: {
        type: 'object',
        properties: { service: S.service, limit: { type: 'number', description: 'How many (default 10, max 50).' } },
        required: ['service'],
      },
      readOnly: true,
      async run({ service: ref, limit = 10 }) {
        const { service } = await resolveService(ref);
        const { deployments } = await api('GET', `/services/${service.id}/deployments`);
        return deployments.slice(0, clamp(limit, 1, 50, 10)).map(deploymentBrief);
      },
    },
    {
      name: 'get_deployment',
      title: 'Read a build log',
      description:
        'One deployment with its build log — use this to find out why a deploy failed, or to follow one that is still running.',
      inputSchema: {
        type: 'object',
        properties: {
          service: S.service,
          deployment: { type: 'string', description: 'Deployment id, or "last" for the most recent.' },
          lines: { type: 'number', description: 'Log lines from the end (default 120, max 1000).' },
          grep: { type: 'string', description: 'Only lines containing this text (case-insensitive).' },
        },
        required: ['service'],
      },
      readOnly: true,
      async run({ service: ref, deployment = 'last', lines = 120, grep = '' }) {
        const { service } = await resolveService(ref);
        let depId = deployment;
        if (!depId || depId === 'last') {
          const { deployments } = await api('GET', `/services/${service.id}/deployments`);
          if (!deployments.length) throw new Error('This service has never been deployed.');
          depId = deployments[0].id;
        }
        const { deployment: d } = await api('GET', `/services/${service.id}/deployments/${depId}`);
        const needle = String(grep || '').toLowerCase();
        const rows = needle ? (d.logs || []).filter((l) => l.line.toLowerCase().includes(needle)) : d.logs || [];
        return {
          ...deploymentBrief(d),
          ...(needle ? { grep, matched: rows.length } : {}),
          log: logTail({ logs: rows }, clamp(lines, 1, 1000, 120)),
        };
      },
    },
    {
      name: 'git_status',
      title: 'What is checked out',
      description:
        "The git state of a service's folder on this server: the commit it actually has, its branch, the last commit message and whether anything was changed on the box by hand.",
      inputSchema: { type: 'object', properties: { service: S.service }, required: ['service'] },
      readOnly: true,
      async run({ service: ref }) {
        const { project, service } = await resolveService(ref);
        const { status } = await api('GET', `/services/${service.id}/git`);
        if (!status) return { ref: `${project.name}/${service.name}`, note: 'No git repository in this folder yet.' };
        return { ref: `${project.name}/${service.name}`, path: service.localPath, ...status };
      },
    },
  ].map((t) => ({ ...t, group: 'Deployments' }));
}
