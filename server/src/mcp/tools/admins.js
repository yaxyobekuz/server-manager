import { S, requireConfirm } from './helpers.js';

/**
 * The other people who can log in.
 *
 * The password IS the identity here — there are no usernames — so creating
 * an admin means choosing a password that nobody else already has, and the
 * panel refuses a clash rather than making logins ambiguous.
 *
 * Owner only, all of it: an admin who could edit admins could grant
 * themselves everything.
 */
export function adminTools(api) {
  return [
    {
      name: 'list_admins',
      title: 'List admins',
      description:
        'Every admin besides the owner: what they are allowed to do, which projects they can see, and whether they are currently disabled. Passwords are never returned.',
      inputSchema: { type: 'object', properties: {} },
      owner: true,
      readOnly: true,
      async run() {
        const [{ admins }, { permissions }] = await Promise.all([
          api('GET', '/admins'),
          api('GET', '/admins/permissions'),
        ]);
        const labels = Object.fromEntries(permissions.map((p) => [p.key, p.label]));
        return admins.map((a) => ({
          id: a.id,
          name: a.name,
          disabled: Boolean(a.disabled),
          projects: a.projects === 'all' ? 'all' : a.projects,
          allowed: Object.entries(a.permissions || {})
            .filter(([, on]) => on)
            .map(([k]) => labels[k] || k),
          createdAt: a.createdAt,
        }));
      },
    },
    {
      name: 'list_permissions',
      title: 'What can be granted',
      description:
        'The catalog of permissions an admin can be given, with the key to use when creating or changing one.',
      inputSchema: { type: 'object', properties: {} },
      owner: true,
      readOnly: true,
      run: () => api('GET', '/admins/permissions'),
    },
    {
      name: 'create_admin',
      title: 'Add an admin',
      description:
        'Create an admin with their own login password, a set of permissions (keys from list_permissions) and the projects they may see ("all", or a list of project names). The password is their whole identity, so it must be at least 6 characters and not already in use.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Who they are — shown in the panel.' },
          password: { type: 'string', description: 'Their login password. At least 6 characters, unique.' },
          permissions: {
            type: 'object',
            description: 'Permission keys set to true, e.g. { "logs": true, "metrics": true }.',
          },
          projects: {
            description: '"all", or an array of project names/ids they may see.',
            type: ['string', 'array'],
            items: { type: 'string' },
          },
        },
        required: ['name', 'password'],
      },
      owner: true,
      async run({ name, password, permissions = {}, projects = [] }) {
        let scope = projects;
        if (Array.isArray(projects) && projects.length) {
          const { projects: all } = await api('GET', '/projects');
          scope = projects.map((ref) => {
            const hit =
              all.find((p) => p.id === ref) || all.find((p) => p.name.toLowerCase() === String(ref).toLowerCase());
            if (!hit) throw new Error(`No project called "${ref}".`);
            return hit.id;
          });
        }
        const { admin } = await api('POST', '/admins', { name, password, permissions, projects: scope });
        return { id: admin.id, name: admin.name, projects: admin.projects, allowed: Object.keys(admin.permissions || {}) };
      },
    },
    {
      name: 'update_admin',
      title: 'Change an admin',
      description:
        "Change an admin's name, password, permissions, project scope, or disable them. Only the fields given are touched; a permissions object replaces the whole set, so send the full set you want.",
      inputSchema: {
        type: 'object',
        properties: {
          admin: { type: 'string', description: 'Admin id or name, as list_admins shows it.' },
          name: { type: 'string' },
          password: { type: 'string', description: 'A new login password.' },
          permissions: { type: 'object', description: 'The complete permission set to apply.' },
          projects: { description: '"all", or an array of project names/ids.', type: ['string', 'array'], items: { type: 'string' } },
          disabled: { type: 'boolean', description: 'true locks them out without deleting them.' },
        },
        required: ['admin'],
      },
      owner: true,
      async run({ admin: ref, ...patch }) {
        const { admins } = await api('GET', '/admins');
        const hit =
          admins.find((a) => a.id === ref) || admins.find((a) => a.name.toLowerCase() === String(ref).toLowerCase());
        if (!hit) throw new Error(`No admin called "${ref}". list_admins shows who exists.`);
        if (Array.isArray(patch.projects) && patch.projects.length) {
          const { projects: all } = await api('GET', '/projects');
          patch.projects = patch.projects.map((r) => {
            const p = all.find((x) => x.id === r) || all.find((x) => x.name.toLowerCase() === String(r).toLowerCase());
            if (!p) throw new Error(`No project called "${r}".`);
            return p.id;
          });
        }
        const { admin } = await api('PATCH', `/admins/${hit.id}`, patch);
        return { id: admin.id, name: admin.name, disabled: Boolean(admin.disabled), changed: Object.keys(patch) };
      },
    },
    {
      name: 'delete_admin',
      title: 'Remove an admin',
      description: 'Delete an admin, so their password stops working. Needs confirm: true.',
      inputSchema: {
        type: 'object',
        properties: { admin: { type: 'string' }, confirm: S.confirm },
        required: ['admin', 'confirm'],
      },
      owner: true,
      destructive: true,
      async run({ admin: ref, confirm }) {
        const { admins } = await api('GET', '/admins');
        const hit =
          admins.find((a) => a.id === ref) || admins.find((a) => a.name.toLowerCase() === String(ref).toLowerCase());
        if (!hit) throw new Error(`No admin called "${ref}".`);
        requireConfirm(confirm, `delete the admin ${hit.name}`);
        await api('DELETE', `/admins/${hit.id}`);
        return { deleted: hit.name };
      },
    },
  ].map((t) => ({ ...t, group: 'Admins' }));
}
