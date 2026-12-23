import { S, clamp, createResolvers } from './helpers.js';

/**
 * The terminal, for a caller that cannot hold a socket open.
 *
 * Two ways in, because the two questions are different:
 *
 *  - `run_command` is for anything with an answer — `df -h`, `git log -1`,
 *    `npm ls`. It runs the command, waits, and hands back exit code, stdout
 *    and stderr. Nothing is left behind.
 *  - `open_terminal` + `terminal_send` is for anything with a conversation:
 *    a REPL, an interactive installer, `top`, a migration that asks
 *    questions, a long tail you come back to. The shell outlives the call
 *    and keeps its directory, its exports and whatever is running in it.
 *
 * Those shells are the very same sessions the panel's own terminal uses, so
 * one opened here appears in the browser's list and can be taken over from
 * there — and the reverse. They belong to the identity that opened them and
 * to nobody else, whoever learns the id.
 *
 * Output comes back with the terminal's escape codes stripped, because a
 * model reading `[1;32m` learns nothing from it; `raw: true` keeps them for
 * the rare case where the colors are the point.
 */

/** Control sequences, so the text reads as text. */
const stripAnsi = (s) =>
  String(s)
    // CSI / OSC / single-character escapes
    .replace(/\u001B\][\s\S]*?(?:\u0007|\u001B\\)/g, '')
    .replace(/\u001B[[\]()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-PR-Za-z]/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');

export function terminalTools(api) {
  const { resolveService } = createResolvers(api);

  /** The serviceId to run in, if a service was named. */
  async function contextOf(ref) {
    if (!ref) return {};
    const { project, service } = await resolveService(ref);
    return { serviceId: service.id, ref: `${project.name}/${service.name}` };
  }

  /**
   * Read a session until it goes quiet.
   *
   * A shell answers in bursts: the command echoes, output arrives, the prompt
   * comes back. Returning after the first burst would cut the answer in half,
   * and waiting the full timeout every time would make every call slow — so
   * this polls until nothing new has arrived for `settleMs`, then stops.
   */
  async function collect(id, from, { waitSeconds, settleMs = 700 }) {
    const deadline = Date.now() + clamp(waitSeconds, 0, 300, 10) * 1000;
    let at = from;
    let text = '';
    let last = Date.now();
    let state = null;
    while (Date.now() < deadline) {
      state = await api('GET', `/terminal/sessions/${id}?from=${at}`);
      if (state.to > at) {
        text += state.data;
        at = state.to;
        last = Date.now();
      } else if (Date.now() - last >= settleMs) {
        break; // quiet long enough to call it finished
      }
      if (state.exited) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    return { at, text, state: state || {} };
  }

  return [
    {
      name: 'run_command',
      title: 'Run a command',
      description:
        "Run one shell command on the server and get its exit code, stdout and stderr back. With a service it runs in that service's folder with that service's environment (the same one a deploy builds with); otherwise in the projects root, or in any directory given as cwd. This is a real root shell on the machine — the same power the panel's Terminal page has.",
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'The command line, e.g. "git log --oneline -5" or "df -h".' },
          service: S.service,
          cwd: { type: 'string', description: 'Directory to run in, when no service is named.' },
          timeoutSeconds: { type: 'number', description: 'Kill it after this long (default 60, max 600).' },
        },
        required: ['command'],
      },
      perm: 'terminal',
      async run({ command, service: ref, cwd, timeoutSeconds = 60 }) {
        const ctx = await contextOf(ref);
        const res = await api('POST', '/terminal/exec', {
          command,
          serviceId: ctx.serviceId,
          cwd,
          timeoutSeconds,
        });
        return {
          ...(ctx.ref ? { ref: ctx.ref } : {}),
          cwd: res.cwd,
          exitCode: res.code,
          stdout: res.stdout,
          stderr: res.stderr,
          ...(res.timedOut ? { note: `Killed after ${timeoutSeconds}s.` } : {}),
          ...(res.truncated ? { truncated: 'Output passed the size cap and the command was stopped.' } : {}),
          durationMs: res.durationMs,
        };
      },
    },
    {
      name: 'open_terminal',
      title: 'Open a shell',
      description:
        "Start an interactive shell that stays alive between calls, for anything a single command cannot do: a REPL, an installer that asks questions, a long-running watch. With a service it starts in that service's folder with its environment. Type into it with terminal_send; it is retired after an hour with nothing typed.",
      inputSchema: {
        type: 'object',
        properties: {
          service: S.service,
          cwd: { type: 'string', description: 'Directory to start in, when no service is named.' },
          label: { type: 'string', description: 'A name for it in the session list.' },
          cols: { type: 'number', description: 'Width in characters (default 120).' },
          rows: { type: 'number', description: 'Height in lines (default 30).' },
        },
      },
      perm: 'terminal',
      async run({ service: ref, cwd, label, cols = 120, rows = 30 }) {
        const ctx = await contextOf(ref);
        const { session } = await api('POST', '/terminal/sessions', {
          serviceId: ctx.serviceId,
          cwd,
          label,
          cols,
          rows,
        });
        // The shell prints its prompt before anyone types — hand that back so
        // the caller sees where it landed.
        const first = await collect(session.id, 0, { waitSeconds: 5, settleMs: 400 });
        return {
          sessionId: session.id,
          ...(ctx.ref ? { ref: ctx.ref } : {}),
          cwd: session.cwd,
          cursor: first.at,
          output: stripAnsi(first.text),
          note: 'Use terminal_send with this sessionId. close_terminal when done.',
        };
      },
    },
    {
      name: 'terminal_send',
      title: 'Type into a shell',
      description:
        'Send a line to an open shell and return what it printed back, waiting until the output goes quiet. Set enter: false to send a bare control character — "\\u0003" is Ctrl-C, "\\u0004" is Ctrl-D — or to answer a prompt that takes a single keypress.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'From open_terminal or list_terminals.' },
          input: { type: 'string', description: 'What to type.' },
          enter: { type: 'boolean', description: 'Append a newline (default true).' },
          waitSeconds: { type: 'number', description: 'How long to wait for output (default 15, max 300).' },
          raw: { type: 'boolean', description: 'Keep the terminal escape codes.' },
        },
        required: ['sessionId', 'input'],
      },
      perm: 'terminal',
      async run({ sessionId, input, enter = true, waitSeconds = 15, raw = false }) {
        const { from } = await api('POST', `/terminal/sessions/${sessionId}/input`, { data: input, enter });
        const got = await collect(sessionId, from, { waitSeconds });
        return {
          sessionId,
          cursor: got.at,
          output: raw ? got.text : stripAnsi(got.text),
          ...(got.state.exited ? { exited: true, exitCode: got.state.exitCode } : {}),
          ...(got.state.to > got.at ? { note: 'More output is still arriving — read it with terminal_read.' } : {}),
        };
      },
    },
    {
      name: 'terminal_read',
      title: 'Read a shell',
      description:
        'Read what an open shell has printed since a cursor, without typing anything — for following something long-running. Pass the cursor from the previous call; leave it out for everything still buffered.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          cursor: { type: 'number', description: 'Stream position to read from (the "cursor" of the last call).' },
          waitSeconds: { type: 'number', description: 'Wait up to this long for new output (default 0).' },
          raw: { type: 'boolean', description: 'Keep the terminal escape codes.' },
        },
        required: ['sessionId'],
      },
      perm: 'terminal',
      readOnly: true,
      async run({ sessionId, cursor, waitSeconds = 0, raw = false }) {
        const from = Number.isFinite(Number(cursor)) ? Number(cursor) : undefined;
        if (!waitSeconds) {
          const q = from === undefined ? '' : `?from=${from}`;
          const state = await api('GET', `/terminal/sessions/${sessionId}${q}`);
          return {
            sessionId,
            cursor: state.to,
            output: raw ? state.data : stripAnsi(state.data),
            ...(state.missed ? { missed: `${state.missed} characters scrolled out of the buffer` } : {}),
            ...(state.exited ? { exited: true, exitCode: state.exitCode } : {}),
          };
        }
        const got = await collect(sessionId, from ?? 0, { waitSeconds });
        return {
          sessionId,
          cursor: got.at,
          output: raw ? got.text : stripAnsi(got.text),
          ...(got.state.exited ? { exited: true, exitCode: got.state.exitCode } : {}),
        };
      },
    },
    {
      name: 'list_terminals',
      title: 'Open shells',
      description:
        'Every shell this login owns, whether it was opened from here or from the panel in a browser: where it is, when it was last used, whether a browser is attached to it right now, and the cursor its output has reached.',
      inputSchema: { type: 'object', properties: {} },
      perm: 'terminal',
      readOnly: true,
      async run() {
        const { sessions } = await api('GET', '/terminal/sessions');
        return sessions.map((s) => ({
          sessionId: s.id,
          label: s.label,
          cwd: s.cwd,
          openedAt: s.createdAt,
          lastUsedAt: s.lastSeenAt,
          attachedInBrowser: s.attached,
          exited: s.exited,
          cursor: s.total,
        }));
      },
    },
    {
      name: 'resize_terminal',
      title: 'Resize a shell',
      description:
        'Change an open shell\'s width and height. Full-screen programs (top, vim, less) lay themselves out to this, so a wide window makes their output readable.',
      inputSchema: {
        type: 'object',
        properties: { sessionId: { type: 'string' }, cols: { type: 'number' }, rows: { type: 'number' } },
        required: ['sessionId', 'cols', 'rows'],
      },
      perm: 'terminal',
      async run({ sessionId, cols, rows }) {
        await api('POST', `/terminal/sessions/${sessionId}/resize`, { cols, rows });
        return { sessionId, cols, rows, ok: true };
      },
    },
    {
      name: 'close_terminal',
      title: 'Close a shell',
      description:
        'End an open shell and whatever is running in it. Shells also retire themselves after an hour of nothing typed, but closing one you are finished with keeps the list honest.',
      inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] },
      perm: 'terminal',
      async run({ sessionId }) {
        await api('DELETE', `/terminal/sessions/${sessionId}`);
        return { sessionId, closed: true };
      },
    },
  ].map((t) => ({ ...t, group: 'Terminal' }));
}
