import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

/**
 * Run one shell command and capture what it printed.
 *
 * This is the non-interactive half of the terminal: a caller that wants the
 * output of `git log -1` or `df -h` should not have to open a pty, type into
 * it and guess when the prompt came back. The interactive pty lives in
 * terminal.js; this is for "run it, tell me what it said".
 *
 * `bash -lc` on purpose, matching the `bash -i` the pty runs: a login shell
 * reads the same profile, so nvm, pyenv and anything else that only exists
 * because of a dotfile is on PATH here exactly as it is in the UI terminal.
 *
 * Output is capped and the child is killed when it goes over: an MCP caller
 * can ask for `yes` or `tail -f` by accident, and an unbounded buffer in a
 * long-lived panel process is how a server runs out of memory.
 */
export function execCapture(command, { cwd, env = process.env, timeoutMs = 60_000, maxBytes = 256 * 1024 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let child;
    try {
      child = spawn('bash', ['-lc', command], {
        cwd: cwd || process.cwd(),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      return resolve({
        code: -1,
        stdout: '',
        stderr: err.message,
        truncated: false,
        timedOut: false,
        killed: true,
        durationMs: 0,
      });
    }

    let stdout = '';
    let stderr = '';
    let bytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;

    // One decoder per stream so a multi-byte character split across two
    // chunks is not turned into replacement characters.
    const outDec = new StringDecoder('utf8');
    const errDec = new StringDecoder('utf8');

    const stop = (signal = 'SIGKILL') => {
      try {
        child.kill(signal);
      } catch {
        /* already gone */
      }
    };

    const take = (chunk, decoder, which) => {
      bytes += chunk.length;
      const text = decoder.write(chunk);
      if (which === 'out') stdout += text;
      else stderr += text;
      if (bytes > maxBytes && !truncated) {
        truncated = true;
        stop(); // the caller asked for output, not for a flood
      }
    };

    child.stdout.on('data', (c) => take(c, outDec, 'out'));
    child.stderr.on('data', (c) => take(c, errDec, 'err'));

    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, Math.max(1000, timeoutMs));
    timer.unref?.();

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code,
        stdout,
        stderr,
        truncated,
        timedOut,
        killed: timedOut || truncated,
        durationMs: Date.now() - started,
      });
    };

    child.on('error', (err) => {
      stderr += err.message;
      finish(-1);
    });
    child.on('close', (code) => finish(code ?? -1));
  });
}
