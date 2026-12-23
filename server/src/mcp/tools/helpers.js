/**
 * Shared ground for every tool module: how a service is named, how a row is
 * trimmed down for a model to read, and the few argument shapes that repeat.
 *
 * Nothing here talks to the panel directly — every module is handed the same
 * `api(method, path, body)` and goes through the panel's own HTTP API, so a
 * tool can never reach past the permissions of the identity it runs as.
 */

/** Keep a number inside sane bounds, with a default for nonsense. */
export const clamp = (v, lo, hi, dflt) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : dflt;
};

/** Argument shapes used by more than one module. */
export const S = {
  service: {
    type: 'string',
    description: 'Service as "Project/service" (e.g. "E Murojaat/server"), or its id or pm2 name.',
  },
  project: { type: 'string', description: 'Project name or id.' },
  confirm: {
    type: 'boolean',
    description: 'Must be true. This cannot be undone, so it is not done by accident.',
  },
};

/**
 * Guard for anything that destroys something. The model has to say so
 * explicitly, which turns a misread instruction into an error message
 * instead of a deleted project.
 */
export function requireConfirm(confirm, what) {
  if (confirm !== true) {
    throw new Error(`Refusing to ${what} without confirm: true. Check with the person first, then pass confirm: true.`);
  }
}

/** Compact service row — the shape list_projects and friends return. */
export const serviceBrief = (p, s, procByName = {}) => ({
  ref: `${p.name}/${s.name}`,
  id: s.id,
  kind: s.serviceKind === 'static' ? 'static' : s.sourceType === 'github' ? 'github' : 'local',
  repo: s.repoFullName || s.repoUrl || null,
  branch: s.branch || null,
  port: s.port || null,
  pm2: s.pm2Name || s.name,
  status: procByName[s.pm2Name || s.name]?.status || null,
  autoDeploy: Boolean(s.autoDeploy),
  domains: (s.domains || []).map((d) => d.host || d),
  path: s.localPath || null,
});

export const deploymentBrief = (d) => ({
  id: d.id,
  status: d.status,
  trigger: d.trigger,
  commit: d.commit || null,
  startedAt: d.createdAt,
  finishedAt: d.finishedAt,
  lines: (d.logs || []).length,
});

/** The tail of a build log as plain text, stderr lines marked. */
export const logTail = (d, lines) =>
  (d.logs || [])
    .slice(-lines)
    .map((l) => `${l.stream === 'stderr' ? '! ' : ''}${l.line}`)
    .join('\n');

/** Bytes as something a sentence can use. */
export const mb = (bytes) => (bytes ? Math.round(bytes / 1048576) : 0);

/**
 * The lookups every module needs, bound to one `api`.
 *
 * Services are named the way a person would say them — "Project/service" —
 * because an id is not something anyone has in their head. An id and a pm2
 * name work too, and an ambiguous name comes back as an error that lists the
 * candidates rather than guessing one.
 */
export function createResolvers(api) {
  async function allServices() {
    const { projects } = await api('GET', '/projects');
    const all = [];
    for (const p of projects) {
      for (const s of p.services || []) all.push({ project: p, service: s, ref: `${p.name}/${s.name}` });
    }
    return { projects, all };
  }

  async function resolveService(ref) {
    const raw = String(ref ?? '').trim();
    if (!raw) throw new Error('Which service? Use "Project/service" — list_projects shows them all.');

    const { all } = await allServices();
    const byId = all.find((e) => e.service.id === raw);
    if (byId) return byId;

    const needle = raw.toLowerCase();
    const hits = all.filter(
      (e) =>
        e.ref.toLowerCase() === needle ||
        e.service.name.toLowerCase() === needle ||
        (e.service.pm2Name || '').toLowerCase() === needle
    );
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) {
      throw new Error(`"${raw}" matches ${hits.map((h) => h.ref).join(', ')} — name it as "Project/service".`);
    }
    throw new Error(`No service called "${raw}". list_projects shows what exists.`);
  }

  async function resolveProject(ref) {
    const raw = String(ref ?? '').trim();
    if (!raw) throw new Error('Which project? list_projects shows them all.');
    const { projects } = await api('GET', '/projects');
    const hit =
      projects.find((p) => p.id === raw) || projects.find((p) => p.name.toLowerCase() === raw.toLowerCase());
    if (!hit) throw new Error(`No project called "${raw}". list_projects shows what exists.`);
    return hit;
  }

  /** pm2 status for every process, or {} when this identity may not see them. */
  async function processMap() {
    try {
      const { processes } = await api('GET', '/system/processes');
      return Object.fromEntries((processes || []).map((p) => [p.name, p]));
    } catch {
      return {}; // no Processes permission — statuses stay null
    }
  }

  return { allServices, resolveService, resolveProject, processMap };
}
