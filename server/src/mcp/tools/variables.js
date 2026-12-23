import { S, createResolvers } from './helpers.js';

/**
 * Environment variables.
 *
 * The service's `.env` file is the source of truth: a read parses the file,
 * a write patches it in place so comments and ordering survive. The app only
 * sees a change on its next deploy or restart, which every answer here says
 * out loud — a variable that was saved but not picked up is the most common
 * "I changed it and nothing happened".
 */
export function variableTools(api) {
  const { resolveService } = createResolvers(api);

  return [
    {
      name: 'get_variables',
      title: 'Read .env',
      description:
        "A service's environment variables from its .env file, values included. Needs the Variables permission.",
      inputSchema: { type: 'object', properties: { service: S.service }, required: ['service'] },
      perm: 'variables',
      readOnly: true,
      async run({ service: ref }) {
        const { project, service } = await resolveService(ref);
        const data = await api('GET', `/services/${service.id}/variables`);
        return { ref: `${project.name}/${service.name}`, ...data };
      },
    },
    {
      name: 'set_variables',
      title: 'Write .env',
      description:
        "Change environment variables in a service's .env. By default the given keys are merged into what is there; set replace: true to make the file exactly these keys. A null value deletes a key. The app only picks the change up on its next deploy or restart.",
      inputSchema: {
        type: 'object',
        properties: {
          service: S.service,
          variables: { type: 'object', description: 'KEY: value pairs. null deletes that key.' },
          replace: { type: 'boolean', description: 'Replace the whole set instead of merging (default false).' },
        },
        required: ['service', 'variables'],
      },
      perm: 'variables',
      async run({ service: ref, variables, replace = false }) {
        if (!variables || typeof variables !== 'object' || Array.isArray(variables)) {
          throw new Error('variables must be an object of KEY: value');
        }
        const { project, service } = await resolveService(ref);
        let next = { ...variables };
        if (!replace) {
          const current = await api('GET', `/services/${service.id}/variables`);
          next = { ...(current.variables || {}), ...variables };
        }
        for (const [k, v] of Object.entries(next)) {
          if (v === null) delete next[k];
          else next[k] = String(v);
        }
        const saved = await api('PUT', `/services/${service.id}/variables`, { variables: next });
        return {
          ref: `${project.name}/${service.name}`,
          keys: Object.keys(saved.variables || {}),
          changed: Object.keys(variables),
          writtenTo: saved.path || saved.source,
          note: 'Deploy or restart the service for the app to see this.',
        };
      },
    },
  ].map((t) => ({ ...t, group: 'Variables' }));
}
