import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';

/**
 * A line per MCP tool call, appended to server/data/mcp-audit.log.
 *
 * The web UI leaves a trail a person can reconstruct — deployments are
 * recorded, variables show who wrote them, a terminal is something someone
 * sat in front of. A model working through MCP leaves none of that, and
 * "which of these fifty restarts was me and which was Claude" is a question
 * that only has an answer if it was written down at the time.
 *
 * Arguments are recorded with secrets stripped: a password, a token or a set
 * of variable values would otherwise sit in a log file in the clear, which is
 * exactly what the panel avoids everywhere else.
 */

const FILE = () => path.join(config.dataDir, 'mcp-audit.log');
const MAX_BYTES = 2 * 1024 * 1024;

/** Keys whose VALUE must never reach the log, at any depth. */
const SECRET = /pass|secret|token|key|credential/i;

function redact(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return depth > 3 ? `[${value.length} items]` : value.map((v) => redact(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET.test(k)) out[k] = '[redacted]';
      // Variable sets are the .env itself — the names are useful, the values
      // are the thing being protected.
      else if (k === 'variables' && v && typeof v === 'object') out[k] = `[${Object.keys(v).join(', ')}]`;
      else out[k] = depth > 3 ? '[…]' : redact(v, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 300) return `${value.slice(0, 300)}… (${value.length} chars)`;
  return value;
}

/** Keep the log from growing without bound; one generation back is plenty. */
function rotateIfBig(file) {
  try {
    if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, `${file}.1`);
  } catch {
    /* no file yet */
  }
}

export function record(entry) {
  const line = JSON.stringify({ at: new Date().toISOString(), ...entry, args: redact(entry.args) });
  const file = FILE();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    rotateIfBig(file);
    fs.appendFileSync(file, `${line}\n`);
  } catch {
    // Auditing must never be the reason a tool call fails.
  }
}

/** The last N calls, newest first — what the panel shows about its own MCP. */
export function recent(limit = 50) {
  try {
    const lines = fs.readFileSync(FILE(), 'utf8').trim().split('\n').filter(Boolean);
    return lines
      .slice(-Math.min(Math.max(limit, 1), 500))
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .reverse();
  } catch {
    return [];
  }
}
