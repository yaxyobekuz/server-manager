import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import * as store from '../store.js';
import * as terminal from '../services/terminal.js';
import { execCapture } from '../services/shell.js';
import { serviceEnv } from '../services/deploy.js';
import { canProject, requirePerm } from '../auth.js';
import { config } from '../config.js';

/**
 * The terminal over plain HTTP.
 *
 * The browser drives a shell over the WebSocket, which is right for a human
 * watching characters appear. A caller that is not a browser — a script, and
 * above all the MCP server — cannot hold a socket open across requests, so
 * the same shells are reachable here as a few ordinary endpoints:
 *
 *   POST   /exec                  run one command, get its output back
 *   GET    /sessions              the shells this identity owns
 *   POST   /sessions              open one
 *   GET    /sessions/:id          read output from a stream position
 *   POST   /sessions/:id/input    type into it
 *   POST   /sessions/:id/resize   change its size
 *   DELETE /sessions/:id          close it
 *
 * Sessions are the very same objects the WebSocket uses, keyed by the same
 * owner key, so a shell opened from Claude shows up in the browser's session
 * list and the other way round — one terminal, two ways in.
 *
 * Mounted behind the `terminal` permission in full: a shell is a shell, and
 * anyone who has one can already do everything the panel's other routes do.
 */
const router = Router();

router.use(requirePerm('terminal'));

const ownerKey = (req) => terminal.ownerKeyFor(req.auth);

/**
 * Where a command runs and with which environment.
 *
 * With a service: its folder (plus rootDirectory) and its env — the same
 * substitutions a deploy makes, panel-only secrets stripped. Without one:
 * the projects root, or any directory the caller names.
 */
function resolveContext(req) {
  const serviceId = String(req.body?.serviceId || req.query.serviceId || '').trim();
  if (serviceId) {
    const service = store.getService(serviceId);
    if (!service) return { error: 'Service not found', status: 404 };
    if (!canProject(req.auth, service.projectId)) return { error: 'No access to this project', status: 403 };
    const base = service.localPath || '';
    const withRoot = service.rootDirectory ? path.join(base, service.rootDirectory) : base;
    const dir = base && fs.existsSync(withRoot) ? withRoot : base && fs.existsSync(base) ? base : '';
    if (!dir) {
      return {
        error: `No folder on this server for "${service.name}" yet — deploy it first.`,
        status: 400,
      };
    }
    return { cwd: dir, env: serviceEnv(service), label: `service:${service.id}`, service };
  }

  const asked = String(req.body?.cwd || req.query.cwd || '').trim();
  if (asked) {
    const dir = path.resolve(asked);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      return { error: `No such directory: ${dir}`, status: 400 };
    }
    return { cwd: dir, env: serviceEnv({}), label: `dir:${dir}` };
  }
  return { cwd: config.projectsRoot, env: serviceEnv({}), label: 'server' };
}

/* ------------------------------------------------------------------ exec */

/**
 * One command, run to completion, output returned. No session is kept: this
 * is for `git status`, `df -h`, `npm ls` — the questions that have an answer
 * rather than a conversation.
 */
router.post('/exec', async (req, res) => {
  const command = String(req.body?.command || '').trim();
  if (!command) return res.status(400).json({ error: 'command is required' });

  const ctx = resolveContext(req);
  if (ctx.error) return res.status(ctx.status).json({ error: ctx.error });

  const seconds = Math.min(Math.max(Number(req.body?.timeoutSeconds) || 60, 1), 600);
  const result = await execCapture(command, {
    cwd: ctx.cwd,
    env: ctx.env,
    timeoutMs: seconds * 1000,
  });
  res.json({ command, cwd: ctx.cwd, ...result });
});

/* -------------------------------------------------------------- sessions */

router.get('/sessions', (req, res) => {
  res.json({ sessions: terminal.listSessions(ownerKey(req)) });
});

router.post('/sessions', (req, res) => {
  const ctx = resolveContext(req);
  if (ctx.error) return res.status(ctx.status).json({ error: ctx.error });

  const session = terminal.createSession({
    cwd: ctx.cwd,
    env: ctx.env,
    cols: req.body?.cols,
    rows: req.body?.rows,
    ownerKey: ownerKey(req),
    label: String(req.body?.label || ctx.label).slice(0, 60),
    // Nothing holds this shell open, so inactivity is what retires it.
    idleMs: terminal.API_IDLE_MS,
  });
  res.status(201).json({
    session: { id: session.id, cwd: session.cwd, label: session.label, createdAt: session.createdAt, total: session.total },
  });
});

/** The session, or a 404 — never someone else's, whatever the id. */
function mine(req, res) {
  const session = terminal.getSession(String(req.params.id || ''), ownerKey(req));
  if (!session) {
    res.status(404).json({ error: 'No such terminal session (it may have ended or been idle too long).' });
    return null;
  }
  return session;
}

router.get('/sessions/:id', (req, res) => {
  const session = mine(req, res);
  if (!session) return;
  const from = req.query.from === undefined ? undefined : Number(req.query.from);
  res.json({ id: session.id, cwd: session.cwd, ...session.read(from) });
});

/**
 * Type into the shell. `enter` (default true) appends a newline, so a caller
 * sends the command itself rather than remembering to end it — and can send
 * a bare control character (Ctrl-C as "\u0003") with enter: false.
 */
router.post('/sessions/:id/input', (req, res) => {
  const session = mine(req, res);
  if (!session) return;
  if (session.exited) return res.status(400).json({ error: 'That shell has ended.' });
  const data = String(req.body?.data ?? '');
  const enter = req.body?.enter === undefined ? true : Boolean(req.body.enter);
  const before = session.total;
  session.write(enter ? `${data}\n` : data);
  res.json({ ok: true, from: before });
});

router.post('/sessions/:id/resize', (req, res) => {
  const session = mine(req, res);
  if (!session) return;
  session.resize(req.body?.cols, req.body?.rows);
  res.json({ ok: true });
});

router.delete('/sessions/:id', (req, res) => {
  const session = mine(req, res);
  if (!session) return;
  session.kill();
  res.json({ ok: true });
});

export default router;
