import { resolveCwd } from './context.mjs';
import { parsePluginActionTarget } from './schema.mjs';

export const UI_BUSY_CODE = 'ui_busy';

const DEFAULT_ATTEMPTS = 10;
const RETRY_DELAY_MS = 120;
const CLI_TIMEOUT_MS = 5_000;
const MAX_BUFFER_BYTES = 1_048_576;
const MAX_ERROR_STDOUT_BYTES = 16_384;

// Per-agent restart recipe, keyed by the agent kind herdr reports for the focused
// pane: the keypresses that quit it back to a shell prompt, and the flags that
// bring the same session back when it relaunches. A kind that is absent here is
// refused before anything is sent, so an agent is never quit unless we already
// know how to resume it.
export const AGENT_RESTART = Object.freeze({
  claude: Object.freeze({ quit: ['ctrl+c', 'ctrl+c'], resume: ['--continue'] }),
  codex: Object.freeze({ quit: ['ctrl+c', 'ctrl+c'], resume: ['resume', '--last'] }),
});
// Agents like Claude want two Ctrl+C presses with a beat between them; a beat too
// short and the "press again to exit" confirmation never registers.
const QUIT_KEY_GAP_MS = 150;
// A moment for the shell to repaint its prompt after the agent exits, before
// `agent start` — which itself requires an interactive prompt — is asked to run.
const SHELL_SETTLE_MS = 700;
// `agent start` blocks until the agent is detected and ready, defaulting to a
// 30s readiness wait, so its own budget is well above the ordinary CLI timeout.
const AGENT_START_TIMEOUT_MS = 40_000;

export class ExecutionError extends Error {
  constructor(message, { code = null } = {}) {
    super(message);
    this.name = 'ExecutionError';
    this.code = code;
  }
}

const defaultSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

export function buildShellSpawn(command, { cwd, shell } = {}) {
  // No implicit process.env read: bin/run.mjs passes the user's SHELL through, so
  // the fallback here stays deterministic and testable.
  const file = shell || '/bin/sh';
  return {
    file,
    // -lc matches herdr's own `type = "shell"` keybindings: a login shell so the
    // user's PATH and aliases from their profile are available.
    args: ['-lc', command.command],
    options: { cwd, detached: true, stdio: 'ignore', shell: false },
  };
}

// Single quotes are the only shell quoting with no escapes inside, so a path can
// be wrapped verbatim once its own single quotes are closed, escaped and reopened.
export function shellQuote(value) {
  return `'${String(value).split("'").join("'\\''")}'`;
}

// Typed input runs wherever that shell already is, so the command's own cwd would
// be ignored. A subshell honours it without leaving the user's shell somewhere
// they did not put it.
export function buildPaneLine(command, context) {
  return `(cd ${shellQuote(resolveCwd(command, context))} && ${command.command})`;
}

export function buildPluginActionArgs(command) {
  const { pluginId, actionId } = parsePluginActionTarget(command.command);
  return ['plugin', 'action', 'invoke', actionId, '--plugin', pluginId];
}

// Raw pane surface, not the agent surface: sending Ctrl+C to quit is intentional
// terminal control, and the pane id is the only unambiguous handle we hold — the
// agent kind alone would not pick one pane out of several running the same agent.
export function buildAgentQuitArgs(paneId, key) {
  return ['pane', 'send-keys', paneId, key];
}

// Native agent arguments (the resume flags) go after `--`; the kind doubles as
// the relaunched agent's name, which herdr only uses as a display label.
export function buildAgentStartArgs(paneId, kind, resume) {
  return ['agent', 'start', kind, '--kind', kind, '--pane', paneId, '--', ...resume];
}

function isUiBusy(error) {
  const stdout = error?.stdout;
  if (typeof stdout !== 'string' || stdout.length > MAX_ERROR_STDOUT_BYTES) return false;
  try {
    return JSON.parse(stdout)?.error?.code === UI_BUSY_CODE;
  } catch {
    return false;
  }
}

async function runShell(command, { context, shell, env, spawn, log }) {
  const cwd = resolveCwd(command, context);
  const { file, args, options } = buildShellSpawn(command, { cwd, shell });
  const child = spawn(file, args, { ...options, env });
  child?.unref?.();
  if (typeof log === 'function') await log('shell', { id: command.id, cwd, command: command.command });
  return { status: 'started' };
}

async function runInPane(command, { context, herdrBin, env, execFile, log, notify }) {
  const paneId = context?.focusedPaneId;
  const agent = context?.focusedPaneAgent;
  if (!paneId) {
    if (typeof log === 'function') await log('pane_no_target', { id: command.id });
    throw new ExecutionError('there is no focused pane to run this in');
  }
  // `herdr pane run` types the line into the pane and presses Enter. When an agent
  // owns that pane, the line would be submitted to the agent as a prompt instead
  // of to a shell, so refuse and say so rather than prompt someone's Claude.
  if (agent) {
    if (typeof log === 'function') await log('pane_busy_with_agent', { id: command.id, agent });
    if (typeof notify === 'function') {
      await notify(
        'Command Center',
        `"${command.label}" was not run: the focused pane is running ${agent}, and typing into it would prompt the agent. Focus a shell pane and try again.`,
      );
    }
    throw new ExecutionError(`the focused pane is running ${agent}, not a shell`);
  }
  await execFile(herdrBin, ['pane', 'run', paneId, buildPaneLine(command, context)], {
    env,
    encoding: 'utf8',
    timeout: CLI_TIMEOUT_MS,
    maxBuffer: MAX_BUFFER_BYTES,
    shell: false,
  });
  if (typeof log === 'function') {
    await log('pane', { id: command.id, paneId, cwd: resolveCwd(command, context) });
  }
  return { status: 'sent' };
}

async function runPluginAction(command, { herdrBin, env, execFile, log, sleep, attempts }) {
  const args = buildPluginActionArgs(command);
  let lastBusy = false;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await execFile(herdrBin, args, {
        env,
        encoding: 'utf8',
        timeout: CLI_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER_BYTES,
        shell: false,
      });
      if (typeof log === 'function') await log('plugin_action', { id: command.id, attempt });
      return { status: 'invoked' };
    } catch (error) {
      lastBusy = isUiBusy(error);
      // herdr refuses UI work while a popup owns the screen. The popup process
      // has already exited by the time we get here, but herdr's teardown is not
      // instantaneous — so a bounded retry turns a millisecond race into a
      // reliable invocation instead of a silent no-op.
      if (attempt < attempts && lastBusy) {
        await sleep(RETRY_DELAY_MS);
        continue;
      }
      if (typeof log === 'function') {
        await log('plugin_action_failed', { id: command.id, attempt, busy: lastBusy });
      }
      throw new ExecutionError(
        `plugin action ${command.command} could not be invoked`,
        { code: lastBusy ? UI_BUSY_CODE : null },
      );
    }
  }
  throw new ExecutionError(`plugin action ${command.command} could not be invoked`, {
    code: lastBusy ? UI_BUSY_CODE : null,
  });
}

async function runAgentRestart(command, { context, herdrBin, env, execFile, log, sleep, notify }) {
  const paneId = context?.focusedPaneId;
  const agent = context?.focusedPaneAgent;
  if (!paneId) {
    if (typeof log === 'function') await log('agent_restart_no_target', { id: command.id });
    throw new ExecutionError('there is no focused pane to restart');
  }
  // Nothing to restart in a plain shell pane, and quitting one would just kill
  // whatever the user is doing there — so refuse and say why.
  if (!agent) {
    if (typeof log === 'function') await log('agent_restart_no_agent', { id: command.id });
    if (typeof notify === 'function') {
      await notify(
        'Command Center',
        `"${command.label}" was not run: the focused pane is not running an agent to restart. Focus an agent pane and try again.`,
      );
    }
    throw new ExecutionError('the focused pane is not running an agent');
  }
  const plan = AGENT_RESTART[agent];
  // Decide before sending anything: refusing an unknown kind here is what
  // guarantees we never quit an agent we would not know how to bring back.
  if (!plan) {
    if (typeof log === 'function') await log('agent_restart_unsupported', { id: command.id, agent });
    if (typeof notify === 'function') {
      await notify(
        'Command Center',
        `"${command.label}" was not run: Command Center does not know how to restart ${agent} yet, so the pane was left untouched.`,
      );
    }
    throw new ExecutionError(`restart is not supported for ${agent}`);
  }
  const cli = (args, timeout) => execFile(herdrBin, args, {
    env, encoding: 'utf8', timeout, maxBuffer: MAX_BUFFER_BYTES, shell: false,
  });
  // Quit one keypress at a time so a two-press "press again to exit" prompt has a
  // beat to register between the presses.
  for (let index = 0; index < plan.quit.length; index += 1) {
    if (index > 0) await sleep(QUIT_KEY_GAP_MS);
    await cli(buildAgentQuitArgs(paneId, plan.quit[index]), CLI_TIMEOUT_MS);
  }
  // Let the prompt come back before relaunching; agent start does its own
  // readiness wait once the agent is up.
  await sleep(SHELL_SETTLE_MS);
  await cli(buildAgentStartArgs(paneId, agent, plan.resume), AGENT_START_TIMEOUT_MS);
  if (typeof log === 'function') await log('agent_restart', { id: command.id, paneId, agent });
  return { status: 'restarted' };
}

export async function executeCommand(command, {
  context,
  herdrBin = 'herdr',
  shell,
  env = process.env,
  spawn,
  execFile,
  log,
  sleep = defaultSleep,
  attempts = DEFAULT_ATTEMPTS,
  notify,
} = {}) {
  if (typeof spawn !== 'function') throw new TypeError('spawn is required');
  if (typeof execFile !== 'function') throw new TypeError('execFile is required');
  if (command?.type === 'shell') {
    return runShell(command, { context, shell, env, spawn, log });
  }
  if (command?.type === 'pane') {
    return runInPane(command, { context, herdrBin, env, execFile, log, notify });
  }
  if (command?.type === 'plugin_action') {
    return runPluginAction(command, { herdrBin, env, execFile, log, sleep, attempts });
  }
  if (command?.type === 'agent_restart') {
    return runAgentRestart(command, { context, herdrBin, env, execFile, log, sleep, notify });
  }
  throw new ExecutionError(`unsupported command type ${JSON.stringify(command?.type)}`);
}
