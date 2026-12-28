import { isAbsolute } from 'node:path';

import { COMMON_EDITORS } from './editor.mjs';

export const SCHEMA_VERSION = 1;
export const COMMAND_TYPES = Object.freeze(['shell', 'pane', 'plugin_action', 'agent_restart']);
export const CWD_MODES = Object.freeze(['focused', 'workspace']);

const MAX_LABEL_LENGTH = 80;
const MAX_COMMAND_LENGTH = 2_000;
const MAX_DESCRIPTION_LENGTH = 200;
const MAX_ID_LENGTH = 64;
// Digits first and starting at 1, so the first nine commands keep the numbers
// they had before slots existed. Lowercase only: uppercase is the action
// namespace in the list, so an uppercase slot would name a key that runs nothing.
export const SLOT_KEYS = '1234567890abcdefghijklmnopqrstuvwxyz';
export const MAX_COMMANDS = SLOT_KEYS.length;
// The seeded list already fills eight entries, so the cap has to leave room for
// the user to add their own on top of it.
const MAX_EDITOR_ARGS = 16;
// Unicode-aware so a Korean label yields a readable id instead of "command-7".
const ID_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u;

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

function requireText(value, field, maxLength) {
  if (typeof value !== 'string') throw new ConfigError(`${field} must be a string`);
  const text = value.trim();
  if (text.length === 0) throw new ConfigError(`${field} must not be empty`);
  if (text.length > maxLength) throw new ConfigError(`${field} must be at most ${maxLength} characters`);
  if (text.includes('\u0000')) throw new ConfigError(`${field} must not contain NUL bytes`);
  return text;
}

export function slugify(label) {
  const slug = String(label ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  return slug.length > 0 ? slug.slice(0, MAX_ID_LENGTH) : 'command';
}

export function uniqueId(base, existingIds = []) {
  const taken = new Set(existingIds);
  if (!taken.has(base)) return base;
  for (let suffix = 2; suffix < 1_000; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  throw new ConfigError(`could not derive a unique id for "${base}"`);
}

export function nextFreeSlot(usedSlots = []) {
  const taken = new Set(usedSlots);
  for (const slot of SLOT_KEYS) {
    if (!taken.has(slot)) return slot;
  }
  return null;
}

export function parsePluginActionTarget(target) {
  const text = typeof target === 'string' ? target.trim() : '';
  const lastDot = text.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === text.length - 1) {
    throw new ConfigError(
      `command "${text}" must be a plugin action target of the form plugin_id.action_id`,
    );
  }
  return { pluginId: text.slice(0, lastDot), actionId: text.slice(lastDot + 1) };
}

function normalizeCwd(value) {
  if (value === undefined || value === null || value === '') return 'focused';
  if (typeof value !== 'string') throw new ConfigError('cwd must be a string');
  const text = value.trim();
  if (CWD_MODES.includes(text)) return text;
  if (!isAbsolute(text) || text.includes('\u0000')) {
    throw new ConfigError(`cwd must be ${CWD_MODES.join(', ')}, or an absolute path`);
  }
  return text;
}

function normalizeDescription(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new ConfigError('description must be a string');
  const text = value.trim();
  if (text.length > MAX_DESCRIPTION_LENGTH) {
    throw new ConfigError(`description must be at most ${MAX_DESCRIPTION_LENGTH} characters`);
  }
  return text.replace(/[\u0000\r\n]/gu, ' ');
}

export function normalizeCommand(value, { existingIds = [], existingSlots = [] } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ConfigError('a command must be an object');
  }
  const label = requireText(value.label, 'label', MAX_LABEL_LENGTH);
  const type = value.type;
  if (!COMMAND_TYPES.includes(type)) {
    throw new ConfigError(`type must be one of ${COMMAND_TYPES.join(', ')}`);
  }
  // agent_restart acts on the focused agent pane itself, not on a command
  // string, so it carries none. Anything typed into the Command field is dropped
  // here rather than kept as dead text that would never run.
  let command = '';
  if (type !== 'agent_restart') {
    command = requireText(value.command, 'command', MAX_COMMAND_LENGTH);
    if (/[\r\n]/u.test(command)) throw new ConfigError('command must be a single line');
    if (type === 'plugin_action') parsePluginActionTarget(command);
  }
  let id;
  if (value.id === undefined || value.id === null || value.id === '') {
    id = uniqueId(slugify(label), existingIds);
  } else {
    id = requireText(value.id, 'id', MAX_ID_LENGTH);
    if (!ID_PATTERN.test(id)) {
      throw new ConfigError(`id "${id}" must contain only letters, digits, "-", and "_"`);
    }
  }
  let slot;
  if (value.slot === undefined || value.slot === null || value.slot === '') {
    slot = nextFreeSlot(existingSlots);
    if (slot === null) {
      throw new ConfigError(`there is no free slot left; at most ${MAX_COMMANDS} commands fit`);
    }
  } else {
    if (typeof value.slot !== 'string') throw new ConfigError('slot must be a string');
    slot = value.slot.toLowerCase();
    if ([...slot].length !== 1 || !SLOT_KEYS.includes(slot)) {
      throw new ConfigError(`slot must be one character from "${SLOT_KEYS}"`);
    }
  }
  return {
    id,
    slot,
    label,
    type,
    command,
    cwd: normalizeCwd(value.cwd),
    description: normalizeDescription(value.description),
  };
}

function normalizeEditor(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_EDITOR_ARGS) {
    throw new ConfigError(`editor must be an array of at most ${MAX_EDITOR_ARGS} command lines`);
  }
  // Each entry is one candidate command line. An empty list means "auto-detect",
  // which is why it is allowed here.
  return value.map((entry, index) => requireText(entry, `editor[${index}]`, 512));
}

export function normalizeConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ConfigError('commands.toml must contain a TOML table');
  }
  const version = value.schema_version ?? SCHEMA_VERSION;
  if (version !== SCHEMA_VERSION) {
    throw new ConfigError(`schema_version must be ${SCHEMA_VERSION} (found ${JSON.stringify(version)})`);
  }
  const rawCommands = value.commands ?? [];
  if (!Array.isArray(rawCommands)) throw new ConfigError('commands must be an array');
  if (rawCommands.length > MAX_COMMANDS) {
    throw new ConfigError(`commands must contain at most ${MAX_COMMANDS} entries`);
  }
  const commands = [];
  const existingIds = [];
  const existingSlots = [];
  rawCommands.forEach((entry, index) => {
    let normalized;
    try {
      normalized = normalizeCommand(entry, { existingIds, existingSlots });
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      throw new ConfigError(`commands[${index}]: ${error.message}`);
    }
    if (existingIds.includes(normalized.id)) {
      throw new ConfigError(`commands[${index}]: duplicate id "${normalized.id}"`);
    }
    if (existingSlots.includes(normalized.slot)) {
      throw new ConfigError(`commands[${index}]: duplicate slot "${normalized.slot}"`);
    }
    existingIds.push(normalized.id);
    existingSlots.push(normalized.slot);
    commands.push(normalized);
  });
  return { schema_version: SCHEMA_VERSION, editor: normalizeEditor(value.editor), commands };
}

export function defaultConfig() {
  return {
    schema_version: SCHEMA_VERSION,
    // Seeded with every editor the plugin knows about, in preference order, so
    // the choice is visible and editable in the file rather than hidden in a
    // PATH lookup. Whatever is not installed is filtered out before the picker
    // ever sees it — see resolveEditors.
    editor: [...COMMON_EDITORS],
    commands: [
      {
        id: 'open-in-vs-code',
        slot: '1',
        label: 'Open in VS Code',
        type: 'shell',
        command: 'code .',
        cwd: 'focused',
        description: "Open the focused pane's directory in VS Code",
      },
      {
        id: 'open-repo-on-github',
        slot: '2',
        label: 'Open repo on GitHub',
        type: 'shell',
        command: 'gh browse',
        cwd: 'focused',
        description: 'Open the current repository in the browser',
      },
      {
        id: 'open-pull-request',
        slot: '3',
        label: 'Open pull request',
        type: 'shell',
        command: 'gh pr view --web',
        cwd: 'focused',
        description: "Open this branch's pull request in the browser",
      },
    ],
  };
}
