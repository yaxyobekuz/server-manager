import { projectTools } from './projects.js';
import { deploymentTools } from './deployments.js';
import { runtimeTools } from './runtime.js';
import { variableTools } from './variables.js';
import { domainTools } from './domains.js';
import { terminalTools } from './terminal.js';
import { metricTools } from './metrics.js';
import { systemTools } from './system.js';
import { adminTools } from './admins.js';
import { panelTools } from './panel.js';
import { transferTools } from './transfer.js';

/**
 * Every tool the panel offers over MCP.
 *
 * The rule the whole set is built on: anything a person can do in the web UI,
 * a model can do here, through the same HTTP API, with the same identity and
 * therefore the same permissions. There is no second copy of the rules and no
 * back door past them — a tool that calls `/services/:id/variables` is
 * refused for an admin without the Variables permission exactly as the page
 * would be.
 *
 * Each tool carries, besides its schema:
 *   perm        the panel permission its endpoints require, so the tool list
 *               a caller sees is the one it can actually use;
 *   owner       true for the owner-only corners (admins, transfers, the
 *               panel's own update);
 *   readOnly    it only looks;
 *   destructive it takes something away, and asks for confirm: true;
 *   group       which part of the panel it belongs to, for the UI.
 */
export function createTools(api) {
  return [
    ...projectTools(api),
    ...deploymentTools(api),
    ...runtimeTools(api),
    ...variableTools(api),
    ...domainTools(api),
    ...terminalTools(api),
    ...metricTools(api),
    ...systemTools(api),
    ...adminTools(api),
    ...panelTools(api),
    ...transferTools(api),
  ];
}

/** The groups in the order they are introduced, for the Settings page. */
export function toolGroups() {
  const groups = new Map();
  for (const t of createTools(async () => ({}))) {
    if (!groups.has(t.group)) groups.set(t.group, []);
    groups.get(t.group).push(t.name);
  }
  return [...groups].map(([group, tools]) => ({ group, tools }));
}
