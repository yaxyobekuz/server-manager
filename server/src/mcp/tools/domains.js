import { S, requireConfirm, createResolvers } from './helpers.js';

/**
 * Domains: nginx vhosts and their certificates.
 *
 * Two levels, as in the panel. A service's own domains are managed with the
 * Domains permission for that service; the whole-machine view — including
 * vhosts nobody here created — is the global Domains page and needs its own
 * permission.
 *
 * Certificates are where this goes wrong in practice, so `domain_status`
 * reports what nginx really has rather than what the panel meant to do, and
 * `repair_domain` is the one-press fix.
 */
export function domainTools(api) {
  const { resolveService } = createResolvers(api);

  return [
    {
      name: 'list_domains',
      title: 'Every domain on the box',
      description:
        'Every domain nginx serves on this server, what it points at, whether HTTPS is in place and when the certificate expires — panel-managed vhosts and hand-written ones alike.',
      inputSchema: {
        type: 'object',
        properties: { refresh: { type: 'boolean', description: 'Re-scan instead of using the cached scan.' } },
      },
      perm: 'domainsGlobal',
      readOnly: true,
      run: ({ refresh = false } = {}) => api('GET', `/system/domains${refresh ? '?refresh=1' : ''}`),
    },
    {
      name: 'domain_status',
      title: "Check a service's domains",
      description:
        "What nginx actually has for each domain attached to a service: whether the vhost exists and is enabled, whether TLS is really there, how many days the certificate has left, and whether the panel wrote the config or someone did by hand. This is how to catch a domain whose HTTPS silently failed.",
      inputSchema: { type: 'object', properties: { service: S.service }, required: ['service'] },
      perm: 'domainsService',
      readOnly: true,
      async run({ service: ref }) {
        const { project, service } = await resolveService(ref);
        const { statuses } = await api('GET', `/services/${service.id}/domains/status`);
        return { ref: `${project.name}/${service.name}`, domains: statuses };
      },
    },
    {
      name: 'add_domain',
      title: 'Attach a domain',
      description:
        'Point a domain at a service: writes the nginx vhost and issues HTTPS when this server terminates TLS itself. The DNS record must already exist and point here — without it the certificate step fails and the domain is left on plain HTTP, which repair_domain can finish later.',
      inputSchema: {
        type: 'object',
        properties: {
          service: S.service,
          host: { type: 'string', description: 'The hostname, e.g. api.example.com' },
          https: { type: 'boolean', description: 'Try to issue a certificate (default true).' },
          port: { type: 'number', description: "Override the service's port for this vhost." },
          email: { type: 'string', description: "Contact address for Let's Encrypt." },
        },
        required: ['service', 'host'],
      },
      perm: 'domainsService',
      async run({ service: ref, host, https = true, port, email }) {
        const { project, service } = await resolveService(ref);
        const res = await api('POST', `/services/${service.id}/domains`, { host, https, port, email });
        return { ref: `${project.name}/${service.name}`, host, ...res };
      },
    },
    {
      name: 'adopt_domain',
      title: 'Adopt an existing domain',
      description:
        'Attach a domain that nginx already serves to a service, without touching its working config or certificate. This is how a site that existed before the panel gets linked to the service that runs it.',
      inputSchema: {
        type: 'object',
        properties: { service: S.service, host: { type: 'string' } },
        required: ['service', 'host'],
      },
      perm: 'domainsService',
      async run({ service: ref, host }) {
        const { project, service } = await resolveService(ref);
        const res = await api('POST', `/services/${service.id}/domains/adopt`, { host });
        return { ref: `${project.name}/${service.name}`, adopted: res.entry };
      },
    },
    {
      name: 'repair_domain',
      title: 'Repair a domain',
      description:
        'Rewrite a domain\'s nginx config from what the panel has stored, put HTTPS back (reusing an existing certificate when there is one), reload nginx and probe the result. Fixes a lost 443 block, a missing symlink, or a vhost whose folder was deleted and redeployed.',
      inputSchema: {
        type: 'object',
        properties: { service: S.service, host: { type: 'string' }, email: { type: 'string' } },
        required: ['service', 'host'],
      },
      perm: 'domainsService',
      async run({ service: ref, host, email }) {
        const { project, service } = await resolveService(ref);
        const res = await api('POST', `/services/${service.id}/domains/${encodeURIComponent(host)}/repair`, { email });
        return { ref: `${project.name}/${service.name}`, host, ...res };
      },
    },
    {
      name: 'remove_domain',
      title: 'Detach a domain',
      description:
        "Take a domain off a service. By default its nginx vhost and certificate go with it; keepConfig: true detaches in the panel only and leaves what nginx has alone — right for a domain that was adopted rather than created here. Needs confirm: true: the site stops answering on that name.",
      inputSchema: {
        type: 'object',
        properties: {
          service: S.service,
          host: { type: 'string' },
          keepConfig: { type: 'boolean', description: 'Leave the nginx config and certificate in place.' },
          confirm: S.confirm,
        },
        required: ['service', 'host', 'confirm'],
      },
      perm: 'domainsService',
      destructive: true,
      async run({ service: ref, host, keepConfig = false, confirm }) {
        const { project, service } = await resolveService(ref);
        requireConfirm(confirm, `take ${host} off ${project.name}/${service.name}`);
        const q = keepConfig ? '?keep=1' : '';
        await api('DELETE', `/services/${service.id}/domains/${encodeURIComponent(host)}${q}`);
        return {
          ref: `${project.name}/${service.name}`,
          host,
          removed: true,
          nginx: keepConfig ? 'left in place' : 'vhost and certificate deleted',
        };
      },
    },
    {
      name: 'delete_domain_config',
      title: 'Delete a vhost or certificate',
      description:
        "Remove what the machine holds for a domain, whichever panel service it belongs to: its nginx vhost, its Let's Encrypt certificate, or both. This is the global Domains page's teardown — use it for leftovers from sites the panel never created. Needs confirm: true.",
      inputSchema: {
        type: 'object',
        properties: {
          host: { type: 'string' },
          nginx: { type: 'boolean', description: 'Delete the vhost (config + enabled symlink), then reload nginx.' },
          certificate: { type: 'boolean', description: "Delete the Let's Encrypt certificate." },
          confirm: S.confirm,
        },
        required: ['host', 'confirm'],
      },
      perm: 'domainsGlobal',
      destructive: true,
      async run({ host, nginx = true, certificate = false, confirm }) {
        requireConfirm(confirm, `delete the nginx/certificate setup for ${host}`);
        if (!nginx && !certificate) throw new Error('Nothing selected — pass nginx: true, certificate: true, or both.');
        const q = `?nginx=${nginx ? 1 : 0}&cert=${certificate ? 1 : 0}`;
        const res = await api('DELETE', `/system/domains/${encodeURIComponent(host)}${q}`);
        return { host, ...res };
      },
    },
  ].map((t) => ({ ...t, group: 'Domains' }));
}
