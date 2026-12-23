import { S, requireConfirm, mb } from './helpers.js';

/**
 * Moving a project to another machine that runs this same panel.
 *
 * A transfer carries source code, `.env` files byte for byte and database
 * dumps, and ends by deleting the original — so every one of these is owner
 * only, and the one that actually starts a move asks for confirmation.
 *
 * The honest order of business is: link the server once, inspect (a dry run
 * that asks the destination whether it could take the plan), then start, then
 * follow the job. `inspect_transfer` is cheap and answers the questions that
 * matter — size, port clashes, missing database tools — before anything moves.
 */
export function transferTools(api) {
  /** A linked server by name, id or URL. */
  async function resolveServer(ref) {
    const raw = String(ref ?? '').trim();
    if (!raw) throw new Error('Which server? list_servers shows the linked ones.');
    const { servers } = await api('GET', '/transfer/servers');
    const hit =
      servers.find((s) => s.id === raw) ||
      servers.find((s) => (s.name || '').toLowerCase() === raw.toLowerCase()) ||
      servers.find((s) => (s.url || '').toLowerCase().includes(raw.toLowerCase()));
    if (!hit) throw new Error(`No linked server called "${raw}". list_servers shows what exists.`);
    return hit;
  }

  async function resolveLocalProject(ref) {
    const { projects } = await api('GET', '/projects');
    const hit =
      projects.find((p) => p.id === ref) ||
      projects.find((p) => p.name.toLowerCase() === String(ref).toLowerCase());
    if (!hit) throw new Error(`No project called "${ref}" on this server.`);
    return hit;
  }

  const OPTIONS = {
    type: 'object',
    description:
      'What travels. Defaults: databases, domains, deployment history, deploy on arrival, pause while copying and remove-from-source are all ON; dependencies and build caches are OFF because the deploy rebuilds them.',
    properties: {
      databases: { type: 'boolean' },
      domains: { type: 'boolean' },
      history: { type: 'boolean' },
      deploy: { type: 'boolean' },
      stopSource: { type: 'boolean' },
      removeSource: { type: 'boolean', description: 'false leaves a copy behind instead of moving.' },
      dependencies: { type: 'boolean' },
      caches: { type: 'boolean' },
      rename: { type: 'string', description: 'Name the project should take on the destination.' },
    },
  };

  const jobBrief = (j) => ({
    jobId: j.id,
    direction: j.direction,
    project: j.projectName,
    server: j.serverName || j.from,
    status: j.status,
    step: j.step,
    startedAt: j.startedAt,
    finishedAt: j.finishedAt,
    error: j.error || null,
  });

  return [
    {
      name: 'list_servers',
      title: 'Linked servers',
      description:
        'The other machines this panel can move projects to, with what each last reported about itself, plus this server\'s own identity for comparison.',
      inputSchema: { type: 'object', properties: {} },
      owner: true,
      readOnly: true,
      async run() {
        const { servers, here } = await api('GET', '/transfer/servers');
        return {
          here: { hostname: here.hostname, address: here.address, projectsRoot: here.projectsRoot, node: here.node },
          servers: (servers || []).map((s) => ({
            id: s.id,
            name: s.name,
            url: s.url,
            hostname: s.info?.hostname || null,
            lastSeenAt: s.lastSeenAt || null,
            lastError: s.lastError || null,
          })),
        };
      },
    },
    {
      name: 'link_server',
      title: 'Link a server',
      description:
        "Register another machine running this panel, by its address and the password you log into it with. The password is verified once, then stored encrypted and replayed for every later transfer.",
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: "The other panel's address, e.g. https://deploy.example.com" },
          password: { type: 'string', description: "That panel's admin password." },
          name: { type: 'string', description: 'What to call it here (defaults to its hostname).' },
          insecure: { type: 'boolean', description: 'Accept a self-signed certificate.' },
        },
        required: ['url', 'password'],
      },
      owner: true,
      async run({ url, password, name, insecure = false }) {
        const { server } = await api('POST', '/transfer/servers', { url, password, name, insecure });
        return { id: server.id, name: server.name, url: server.url, hostname: server.info?.hostname };
      },
    },
    {
      name: 'check_server',
      title: 'Check a linked server',
      description: 'Ask a linked server whether it is up, speaks the same transfer protocol, and still accepts the stored password.',
      inputSchema: { type: 'object', properties: { server: { type: 'string' } }, required: ['server'] },
      owner: true,
      async run({ server: ref }) {
        const row = await resolveServer(ref);
        const { server } = await api('POST', `/transfer/servers/${row.id}/check`);
        return { name: server.name, url: server.url, info: server.info, lastSeenAt: server.lastSeenAt };
      },
    },
    {
      name: 'unlink_server',
      title: 'Unlink a server',
      description: 'Forget a linked server and its stored password. Nothing on that machine is touched. Needs confirm: true.',
      inputSchema: {
        type: 'object',
        properties: { server: { type: 'string' }, confirm: S.confirm },
        required: ['server', 'confirm'],
      },
      owner: true,
      destructive: true,
      async run({ server: ref, confirm }) {
        const row = await resolveServer(ref);
        requireConfirm(confirm, `unlink ${row.name}`);
        await api('DELETE', `/transfer/servers/${row.id}`);
        return { unlinked: row.name };
      },
    },
    {
      name: 'remote_projects',
      title: "Another server's projects",
      description: 'The projects a linked server holds, with their services and domains — what an import would pick from.',
      inputSchema: { type: 'object', properties: { server: { type: 'string' } }, required: ['server'] },
      owner: true,
      readOnly: true,
      async run({ server: ref }) {
        const row = await resolveServer(ref);
        const data = await api('GET', `/transfer/servers/${row.id}/catalog`);
        return {
          server: row.name,
          hostname: data.server?.hostname,
          projects: (data.projects || []).map((p) => ({
            name: p.name,
            id: p.id,
            services: (p.services || []).map((s) => `${s.name} (${s.kind})`),
            domains: p.domains,
          })),
        };
      },
    },
    {
      name: 'inspect_transfer',
      title: 'Dry-run a move',
      description:
        'What would move and whether the other side could take it: sizes, databases found in the .env files, domains, port clashes on the destination, and any missing tool. Nothing is changed. Always worth doing before start_transfer.',
      inputSchema: {
        type: 'object',
        properties: {
          server: { type: 'string', description: 'The linked server at the other end.' },
          project: { type: 'string', description: 'Project name or id — on this server for push, on the other for pull.' },
          direction: { type: 'string', enum: ['push', 'pull'], description: 'push = send from here, pull = bring it here.' },
          options: OPTIONS,
        },
        required: ['server', 'project', 'direction'],
      },
      owner: true,
      readOnly: true,
      async run({ server: ref, project: pref, direction, options = {} }) {
        const row = await resolveServer(ref);
        let projectId = pref;
        if (direction === 'push') projectId = (await resolveLocalProject(pref)).id;
        else {
          const data = await api('GET', `/transfer/servers/${row.id}/catalog`);
          const hit =
            (data.projects || []).find((p) => p.id === pref) ||
            (data.projects || []).find((p) => p.name.toLowerCase() === String(pref).toLowerCase());
          if (!hit) throw new Error(`No project called "${pref}" on ${row.name}.`);
          projectId = hit.id;
        }
        const res = await api('POST', '/transfer/inspect', { direction, serverId: row.id, projectId, options });
        return {
          server: row.name,
          direction,
          project: res.plan?.project?.name,
          sizeMb: mb(res.plan?.totals?.bytes),
          services: (res.plan?.services || []).map((s) => ({
            name: s.name,
            sizeMb: mb(s.bytes),
            port: s.port || null,
            domains: s.domains || [],
          })),
          databases: (res.plan?.services || []).flatMap((s) => s.databases || []),
          warnings: res.plan?.warnings || [],
          notes: res.plan?.notes || [],
          destination: res.preflight || null,
        };
      },
    },
    {
      name: 'start_transfer',
      title: 'Move a project',
      description:
        'Actually move a project between the two servers: plan, check the destination, pause the project, bundle it, restore it there, deploy it, attach its domains and — unless removeSource is false — delete the original. The original is only removed after the other side reports the project up. Needs confirm: true, and only one transfer runs at a time. Follow it with get_transfer.',
      inputSchema: {
        type: 'object',
        properties: {
          server: { type: 'string' },
          project: { type: 'string' },
          direction: { type: 'string', enum: ['push', 'pull'] },
          options: OPTIONS,
          confirm: S.confirm,
        },
        required: ['server', 'project', 'direction', 'confirm'],
      },
      owner: true,
      destructive: true,
      async run({ server: ref, project: pref, direction, options = {}, confirm }) {
        const row = await resolveServer(ref);
        let projectId = pref;
        let projectName = String(pref);
        if (direction === 'push') {
          const p = await resolveLocalProject(pref);
          projectId = p.id;
          projectName = p.name;
        } else {
          const data = await api('GET', `/transfer/servers/${row.id}/catalog`);
          const hit =
            (data.projects || []).find((p) => p.id === pref) ||
            (data.projects || []).find((p) => p.name.toLowerCase() === String(pref).toLowerCase());
          if (!hit) throw new Error(`No project called "${pref}" on ${row.name}.`);
          projectId = hit.id;
          projectName = hit.name;
        }
        const move = options.removeSource !== false;
        requireConfirm(
          confirm,
          `${move ? 'move' : 'copy'} ${projectName} ${direction === 'push' ? 'to' : 'from'} ${row.name}`
        );
        const res = await api('POST', '/transfer/start', {
          direction,
          serverId: row.id,
          projectId,
          projectName,
          options,
        });
        return {
          jobId: res.jobId,
          project: projectName,
          server: row.name,
          direction,
          note: 'Running. Follow it with get_transfer; DNS for any domain still has to be repointed by you.',
        };
      },
    },
    {
      name: 'list_transfers',
      title: 'Transfer history',
      description: 'Transfers this panel has run or received, newest first.',
      inputSchema: { type: 'object', properties: {} },
      owner: true,
      readOnly: true,
      async run() {
        const { jobs } = await api('GET', '/transfer/jobs');
        return (jobs || []).map(jobBrief);
      },
    },
    {
      name: 'get_transfer',
      title: 'Follow a transfer',
      description: 'One transfer with its step-by-step log — what it is doing now, or where it stopped.',
      inputSchema: {
        type: 'object',
        properties: {
          jobId: { type: 'string' },
          lines: { type: 'number', description: 'Log lines from the end (default 60).' },
        },
        required: ['jobId'],
      },
      owner: true,
      readOnly: true,
      async run({ jobId, lines = 60 }) {
        const { job } = await api('GET', `/transfer/jobs/${encodeURIComponent(jobId)}`);
        const n = Math.min(Math.max(Number(lines) || 60, 1), 1000);
        const log = (job.logs || [])
          .slice(-n)
          .map((e) => `${e.level === 'error' ? '! ' : ''}${e.line}`)
          .join('\n');
        return {
          ...jobBrief(job),
          steps: job.steps || null,
          warnings: job.warnings || [],
          notes: job.notes || [],
          sourceReleased: job.released ?? null,
          log,
        };
      },
    },
    {
      name: 'release_transfer_source',
      title: 'Finish a move',
      description:
        "Delete the original of a project whose move deliberately left it in place — once you have checked the new copy yourself. Needs confirm: true.",
      inputSchema: {
        type: 'object',
        properties: { jobId: { type: 'string' }, confirm: S.confirm },
        required: ['jobId', 'confirm'],
      },
      owner: true,
      destructive: true,
      async run({ jobId, confirm }) {
        requireConfirm(confirm, 'delete the original project left behind by that transfer');
        return api('POST', `/transfer/jobs/${encodeURIComponent(jobId)}/release`);
      },
    },
    {
      name: 'forget_transfer',
      title: 'Clear a transfer',
      description: 'Remove a finished transfer from the list. Nothing on either server is touched.',
      inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'] },
      owner: true,
      async run({ jobId }) {
        await api('DELETE', `/transfer/jobs/${encodeURIComponent(jobId)}`);
        return { forgotten: jobId };
      },
    },
  ].map((t) => ({ ...t, group: 'Moving projects' }));
}
