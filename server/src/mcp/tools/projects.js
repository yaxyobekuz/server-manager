import { S, clamp, requireConfirm, serviceBrief, deploymentBrief, createResolvers } from './helpers.js';

/**
 * Projects and services: seeing them, creating them, changing their settings
 * and taking them away again.
 *
 * This is the shape of the panel itself — a project is a folder with a group
 * of services in it, and a service is one deployable app — so these tools are
 * where an agent starts and what every other module names things by.
 */
export function projectTools(api) {
  const { resolveService, resolveProject, processMap } = createResolvers(api);

  return [
    {
      name: 'list_projects',
      title: 'List projects',
      description:
        'Every project on the server with its services: repo, branch, port, pm2 name, live process status, domains and whether auto-deploy is on. Start here — other tools name services as "Project/service".',
      inputSchema: { type: 'object', properties: {} },
      readOnly: true,
      async run() {
        const [{ projects }, procByName] = await Promise.all([api('GET', '/projects'), processMap()]);
        return projects.map((p) => ({
          project: p.name,
          id: p.id,
          path: p.path,
          createdAt: p.createdAt,
          services: (p.services || []).map((s) => serviceBrief(p, s, procByName)),
        }));
      },
    },
    {
      name: 'get_project',
      title: 'Get a project',
      description:
        'One project: its folder, its services with live status, every domain it serves and how many deployments each service has.',
      inputSchema: { type: 'object', properties: { project: S.project }, required: ['project'] },
      readOnly: true,
      async run({ project: ref }) {
        const project = await resolveProject(ref);
        const procByName = await processMap();
        return {
          project: project.name,
          id: project.id,
          path: project.path,
          description: project.description || '',
          createdAt: project.createdAt,
          services: (project.services || []).map((s) => ({
            ...serviceBrief(project, s, procByName),
            deployments: s.deploymentCount ?? null,
            lastDeployment: s.latestDeployment ? deploymentBrief(s.latestDeployment) : null,
          })),
        };
      },
    },
    {
      name: 'get_service',
      title: 'Get a service',
      description:
        'Everything about one service: build/start commands, port, env var NAMES (not values), domains, pm2 status, the last deployment and the checked-out commit.',
      inputSchema: { type: 'object', properties: { service: S.service }, required: ['service'] },
      readOnly: true,
      async run({ service: ref }) {
        const { project, service } = await resolveService(ref);
        const [detail, git] = await Promise.all([
          api('GET', `/services/${service.id}`),
          api('GET', `/services/${service.id}/git`).catch(() => ({ status: null })),
        ]);
        const s = detail.service;
        return {
          ref: `${project.name}/${s.name}`,
          id: s.id,
          project: project.name,
          kind: s.serviceKind || 'auto',
          source:
            s.sourceType === 'github'
              ? { repo: s.repoFullName || s.repoUrl, branch: s.branch }
              : { localPath: s.localPath },
          rootDirectory: s.rootDirectory || null,
          buildCommand: s.buildCommand || null,
          startCommand: s.startCommand || null,
          staticOutputDir: s.staticOutputDir || null,
          port: s.port || null,
          pm2: s.pm2Name || s.name,
          pm2Status: detail.pm2Status,
          autoDeploy: Boolean(s.autoDeploy),
          domains: (s.domains || []).map((d) => ({ host: d.host || d, ssl: d.ssl ?? d.https ?? null })),
          variableNames: Object.keys(s.variables || {}),
          checkedOut: git.status || null,
          lastDeployment: s.latestDeployment ? deploymentBrief(s.latestDeployment) : null,
          deploymentCount: s.deploymentCount ?? null,
        };
      },
    },

    /* --------------------------------------------------------------- make */
    {
      name: 'create_project',
      title: 'Create a project',
      description:
        'Make a new, empty project — a folder under the projects root and a card in the panel. Services go in it with create_service.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'What to call it. The folder is named after it.' },
          description: { type: 'string', description: 'Optional one-liner shown on the card.' },
        },
        required: ['name'],
      },
      perm: 'editServices',
      async run({ name, description = '' }) {
        const { project } = await api('POST', '/projects', { name, description });
        return { project: project.name, id: project.id, path: project.path };
      },
    },
    {
      name: 'create_service',
      title: 'Create a service',
      description:
        'Add a service to a project. A github service clones the repo on its first deploy; a local service points at a folder that is already on the server; a static service is built and then served by nginx straight off disk, with no process. Build and start commands are detected from the code when left out — deploy_service afterwards is what actually brings it up.',
      inputSchema: {
        type: 'object',
        properties: {
          project: S.project,
          name: { type: 'string', description: 'Service name, unique inside the project.' },
          sourceType: { type: 'string', enum: ['github', 'local'], description: 'Where the code comes from (default github).' },
          repoUrl: { type: 'string', description: 'For github: the clone URL, e.g. https://github.com/me/app.git' },
          branch: { type: 'string', description: 'Branch to deploy (default main).' },
          localPath: { type: 'string', description: 'For local: the existing folder on this server.' },
          rootDirectory: { type: 'string', description: 'Subfolder inside the repo to build from (monorepos).' },
          serviceKind: { type: 'string', enum: ['auto', 'node', 'static'], description: 'Leave as auto to detect it.' },
          buildCommand: { type: 'string', description: 'Override the detected build command.' },
          startCommand: { type: 'string', description: 'Override the detected start command.' },
          staticOutputDir: { type: 'string', description: 'For static: the build output folder, e.g. dist' },
          port: { type: 'number', description: 'Port the app listens on; also passed to it as PORT.' },
          autoDeploy: { type: 'boolean', description: 'Deploy on every push to the branch (needs the GitHub webhook).' },
          variables: { type: 'object', description: 'Initial .env contents as KEY: value.' },
        },
        required: ['project', 'name'],
      },
      perm: 'editServices',
      async run({ project: ref, ...body }) {
        const project = await resolveProject(ref);
        const { service } = await api('POST', '/services', { projectId: project.id, ...body });
        return {
          ref: `${project.name}/${service.name}`,
          id: service.id,
          path: service.localPath,
          pm2: service.pm2Name,
          note: 'Created. Nothing is running yet — deploy_service builds and starts it.',
        };
      },
    },
    {
      name: 'update_service',
      title: 'Change a service',
      description:
        "A service's settings: source, branch, root directory, build/start commands, port, static output folder, auto-deploy, or its name. Only the fields given are touched. Variables and domains have their own tools. Most changes only take effect on the next deploy; renaming also retires the old pm2 process.",
      inputSchema: {
        type: 'object',
        properties: {
          service: S.service,
          name: { type: 'string' },
          sourceType: { type: 'string', enum: ['github', 'local'] },
          repoUrl: { type: 'string' },
          branch: { type: 'string' },
          localPath: { type: 'string' },
          rootDirectory: { type: 'string' },
          serviceKind: { type: 'string', enum: ['auto', 'node', 'static'] },
          buildCommand: { type: 'string' },
          startCommand: { type: 'string' },
          staticOutputDir: { type: 'string' },
          port: { type: 'number' },
          autoDeploy: { type: 'boolean' },
        },
        required: ['service'],
      },
      perm: 'editServices',
      async run({ service: ref, ...patch }) {
        if (!Object.keys(patch).length) throw new Error('Nothing to change — pass at least one field.');
        const { project, service } = await resolveService(ref);
        const { service: saved } = await api('PATCH', `/services/${service.id}`, patch);
        return {
          ref: `${project.name}/${saved.name}`,
          changed: Object.keys(patch),
          pm2: saved.pm2Name,
          note: 'Saved. Deploy the service for build/start changes to take effect.',
        };
      },
    },
    {
      name: 'update_project',
      title: 'Change a project',
      description: "A project's name or description.",
      inputSchema: {
        type: 'object',
        properties: { project: S.project, name: { type: 'string' }, description: { type: 'string' } },
        required: ['project'],
      },
      perm: 'editServices',
      async run({ project: ref, ...patch }) {
        if (!Object.keys(patch).length) throw new Error('Nothing to change — pass a name or a description.');
        const project = await resolveProject(ref);
        const saved = await api('PATCH', `/projects/${project.id}`, patch);
        return { project: saved.project.name, id: saved.project.id, changed: Object.keys(patch) };
      },
    },
    {
      name: 'copy_project',
      title: 'Duplicate a project',
      description:
        'Copy a project: every service is recreated with the same settings and variables under a new name and a fresh folder. Domains are never copied — two services cannot answer on one host. Name the services to deploy right away, or leave them to be deployed later.',
      inputSchema: {
        type: 'object',
        properties: {
          project: S.project,
          name: { type: 'string', description: 'Name for the copy.' },
          deployServices: {
            type: 'array',
            items: { type: 'string' },
            description: 'Service names in the source project to deploy immediately after copying.',
          },
        },
        required: ['project', 'name'],
      },
      perm: 'editServices',
      async run({ project: ref, name, deployServices = [] }) {
        const project = await resolveProject(ref);
        const wanted = new Set(deployServices.map((n) => String(n).toLowerCase()));
        const deployServiceIds = (project.services || [])
          .filter((s) => wanted.has(s.name.toLowerCase()))
          .map((s) => s.id);
        const res = await api('POST', `/projects/${project.id}/copy`, { name, deployServiceIds });
        return {
          project: res.project.name,
          id: res.project.id,
          services: (res.project.services || []).map((s) => s.name),
          deploying: res.deployed || [],
        };
      },
    },
    {
      name: 'set_created_at',
      title: 'Correct a creation date',
      description:
        "Set the creation date the panel shows for a project or a service — for work that existed before it was registered here. Every change is kept with its note.",
      inputSchema: {
        type: 'object',
        properties: {
          project: S.project,
          service: S.service,
          createdAt: { type: 'string', description: 'The date, ISO 8601 (e.g. 2024-03-01).' },
          note: { type: 'string', description: 'Why — kept in the history.' },
        },
        required: ['createdAt'],
      },
      perm: 'editServices',
      async run({ project: ref, service: sref, createdAt, note = '' }) {
        if (sref) {
          const { project, service } = await resolveService(sref);
          await api('PUT', `/services/${service.id}/created-at`, { createdAt, note });
          return { ref: `${project.name}/${service.name}`, createdAt };
        }
        if (!ref) throw new Error('Name a project or a service.');
        const project = await resolveProject(ref);
        await api('PUT', `/projects/${project.id}/created-at`, { createdAt, note });
        return { project: project.name, createdAt };
      },
    },

    /* -------------------------------------------------------------- unmake */
    {
      name: 'delete_service',
      title: 'Delete a service',
      description:
        'Remove a service and everything it owns: its pm2 process, its domains (nginx config and certificate) and its folder on disk. The code is gone from this server afterwards — only the git remote still has it. Irreversible, so it needs confirm: true.',
      inputSchema: {
        type: 'object',
        properties: { service: S.service, confirm: S.confirm },
        required: ['service', 'confirm'],
      },
      perm: 'deleteServices',
      destructive: true,
      async run({ service: ref, confirm }) {
        const { project, service } = await resolveService(ref);
        requireConfirm(confirm, `delete ${project.name}/${service.name} and its folder`);
        const res = await api('DELETE', `/services/${service.id}`);
        return { deleted: `${project.name}/${service.name}`, cleanup: res.cleanup };
      },
    },
    {
      name: 'delete_project',
      title: 'Delete a project',
      description:
        'Remove a whole project: every service is torn down (processes, domains, certificates, folders) and the project folder itself is deleted. Irreversible, so it needs confirm: true.',
      inputSchema: {
        type: 'object',
        properties: { project: S.project, confirm: S.confirm },
        required: ['project', 'confirm'],
      },
      perm: 'deleteServices',
      destructive: true,
      async run({ project: ref, confirm }) {
        const project = await resolveProject(ref);
        requireConfirm(
          confirm,
          `delete the project ${project.name} with its ${(project.services || []).length} service(s) and folder`
        );
        const res = await api('DELETE', `/projects/${project.id}`);
        return { deleted: project.name, folder: res.folder, cleanup: res.cleanup };
      },
    },
  ].map((t) => ({ ...t, group: 'Projects & services' }));
}

/** Used by list_deployments-style limits in more than one module. */
export const pageSize = (limit, dflt = 10, max = 50) => clamp(limit, 1, max, dflt);
