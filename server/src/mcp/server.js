import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ReadResourceRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { createTools } from './tools/index.js';
import { INSTRUCTIONS } from './instructions.js';
import { PROMPTS, renderPrompt } from './prompts.js';
import { can } from '../auth.js';
import * as audit from './audit.js';

/**
 * An MCP server instance wired to one `api` function and one identity.
 *
 * A fresh instance per HTTP request: the Streamable HTTP transport runs
 * stateless here, so there is no session to keep and nothing to leak between
 * callers.
 *
 * The identity matters for more than permissions: the tool LIST is filtered
 * by what this login may actually do. An admin with only Logs and Metrics
 * sees the reading tools and nothing else, which is better than offering
 * sixty tools and letting fifty of them come back 403 — a model that is told
 * "deploy" exists will keep trying to deploy.
 */

/** Does this identity have what the tool's endpoints require? */
export function allowed(tool, auth) {
  if (!auth) return true; // no identity to check against (counting tools)
  if (tool.owner && auth.role !== 'owner') return false;
  if (tool.perm && !can(auth, tool.perm)) return false;
  return true;
}

export function buildMcpServer(api, { auth = null, name = 'deploy', version = '2.0.0', client = '' } = {}) {
  const all = createTools(api);
  const tools = all.filter((t) => allowed(t, auth));
  const byName = new Map(tools.map((t) => [t.name, t]));

  const server = new Server(
    { name, version },
    {
      capabilities: { tools: {}, resources: {}, prompts: {} },
      instructions: INSTRUCTIONS,
    }
  );

  /* ------------------------------------------------------------- tools */

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: {
        title: t.title || t.name,
        readOnlyHint: Boolean(t.readOnly),
        destructiveHint: Boolean(t.destructive),
        // Deploying the same commit twice is not the same as deploying it
        // once, so only the pure reads claim idempotence.
        idempotentHint: Boolean(t.readOnly),
        // Everything here acts on this one machine — no outside world.
        openWorldHint: false,
      },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name: toolName, arguments: args = {} } = req.params;
    const tool = byName.get(toolName);

    if (!tool) {
      // Distinguish "does not exist" from "not yours": a model that is told a
      // tool is missing will invent a workaround; one that is told it lacks a
      // permission can say so to the person.
      const hidden = all.find((t) => t.name === toolName);
      const text = hidden
        ? `This login may not use ${toolName} — it needs the "${hidden.owner ? 'owner' : hidden.perm}" permission in the panel. Ask the owner to grant it, or use a tool you can see.`
        : `Unknown tool: ${toolName}`;
      return { isError: true, content: [{ type: 'text', text }] };
    }

    const started = Date.now();
    try {
      const result = await tool.run(args);
      const text = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
      audit.record({
        who: auth?.name || auth?.role || 'unknown',
        role: auth?.role || null,
        client,
        tool: toolName,
        args,
        ok: true,
        ms: Date.now() - started,
      });
      return { content: [{ type: 'text', text }] };
    } catch (err) {
      audit.record({
        who: auth?.name || auth?.role || 'unknown',
        role: auth?.role || null,
        client,
        tool: toolName,
        args,
        ok: false,
        error: err.message,
        ms: Date.now() - started,
      });
      // Reported as tool output rather than a protocol error, so the model
      // reads the reason and can act on it instead of seeing a bare failure.
      return { isError: true, content: [{ type: 'text', text: err.message }] };
    }
  });

  /* --------------------------------------------------------- resources
   * The same answers as the reading tools, addressable by URI — for a client
   * that attaches context to a conversation instead of calling a tool for it.
   * Each one is backed by the tool it mirrors, so there is no second
   * implementation to drift.
   */

  const RESOURCES = [
    {
      uri: 'deploy://projects',
      name: 'Projects and services',
      description: 'Every project on this server with its services, status and domains.',
      tool: 'list_projects',
      args: {},
    },
    {
      uri: 'deploy://processes',
      name: 'Processes',
      description: 'Every pm2 process with status, cpu, memory, uptime and restarts.',
      tool: 'list_processes',
      args: {},
    },
    {
      uri: 'deploy://server',
      name: 'This server',
      description: 'CPU, memory, disk, OS and installed runtime versions.',
      tool: 'server_info',
      args: {},
    },
    {
      uri: 'deploy://domains',
      name: 'Domains',
      description: 'Every domain nginx serves here, with its certificate state.',
      tool: 'list_domains',
      args: {},
    },
  ].filter((r) => byName.has(r.tool));

  const TEMPLATES = [
    {
      uriTemplate: 'deploy://service/{ref}',
      name: 'A service',
      description: 'One service in full: settings, domains, pm2 status, last deployment. {ref} is "Project/service".',
      tool: 'get_service',
      args: (ref) => ({ service: ref }),
    },
    {
      uriTemplate: 'deploy://service/{ref}/logs',
      name: "A service's runtime logs",
      description: "The tail of the app's own output, stdout and stderr apart.",
      tool: 'get_logs',
      args: (ref) => ({ service: ref, lines: 120 }),
    },
    {
      uriTemplate: 'deploy://service/{ref}/deployment',
      name: "A service's last build log",
      description: 'The most recent deployment with its build log.',
      tool: 'get_deployment',
      args: (ref) => ({ service: ref, deployment: 'last' }),
    },
  ].filter((t) => byName.has(t.tool));

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: RESOURCES.map(({ uri, name: n, description }) => ({
      uri,
      name: n,
      description,
      mimeType: 'application/json',
    })),
  }));

  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
    resourceTemplates: TEMPLATES.map(({ uriTemplate, name: n, description }) => ({
      uriTemplate,
      name: n,
      description,
      mimeType: 'application/json',
    })),
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
    const uri = String(req.params.uri || '');
    const json = (data) => ({
      contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }],
    });

    const fixed = RESOURCES.find((r) => r.uri === uri);
    if (fixed) return json(await byName.get(fixed.tool).run(fixed.args));

    // deploy://service/<ref>[/logs|/deployment] — the ref may contain a slash
    // ("Project/service"), so match the suffix first and keep the rest.
    const m = uri.match(/^deploy:\/\/service\/(.+?)(?:\/(logs|deployment))?$/);
    if (m) {
      const ref = decodeURIComponent(m[1]);
      const suffix = m[2] ? `/${m[2]}` : '';
      const template = TEMPLATES.find((t) => t.uriTemplate === `deploy://service/{ref}${suffix}`);
      if (template) return json(await byName.get(template.tool).run(template.args(ref)));
    }
    throw new Error(`Unknown resource: ${uri}`);
  });

  /* ----------------------------------------------------------- prompts */

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: PROMPTS.map((p) => ({
      name: p.name,
      title: p.title,
      description: p.description,
      arguments: p.arguments || [],
    })),
  }));

  server.setRequestHandler(GetPromptRequestSchema, async (req) => {
    const prompt = PROMPTS.find((p) => p.name === req.params.name);
    if (!prompt) throw new Error(`Unknown prompt: ${req.params.name}`);
    return {
      description: prompt.description,
      messages: [
        { role: 'user', content: { type: 'text', text: renderPrompt(prompt, req.params.arguments || {}) } },
      ],
    };
  });

  return { server, tools };
}

/** How many tools exist, for the UI — without standing up a server. */
export const toolCount = () => createTools(async () => ({})).length;

/** How many of them this identity may use. */
export const toolCountFor = (auth) => createTools(async () => ({})).filter((t) => allowed(t, auth)).length;
