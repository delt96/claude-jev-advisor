import fs from 'node:fs';
import path from 'node:path';
import { parseLines, type Entry } from '../context/transcript.js';
import { stripHeredocs } from './guard.js';
import { ICASE, runGit } from './git.js';

export const SESSION_LOG_MAX_BYTES = 32 * 1024 * 1024;
export const CALLS_PER_TARGET = 3;

export type CallKind = 'create' | 'change' | 'read' | 'shell';
export type ToolCall = { tool: string; file: string | null; text: string; kind: CallKind; cwd: string | null };
export type SessionLog = { startedAt: number; calls: ToolCall[] };
export type FileEntry = { name: string; bornAt: number };
export type Listing = { entries: FileEntry[]; more: boolean; repo: boolean };
export type FactProbe = {
  info(p: string): { folder: boolean; bornAt: number } | null;
  list(dir: string, limit: number): Listing | null;
  tracked(p: string): boolean;
  ignored(p: string): boolean;
};
export type TargetFacts = {
  path: string;
  folder: boolean;
  bornAt: number;
  listing: Listing | null;
  tracked: boolean;
  ignored: boolean;
  existedBefore: boolean;
  createdBy: ToolCall[];
};
export type Candidate = 'session' | 'ignored';

const win = path.win32;
const DELETING = /\b(?:rm|rmdir|del|erase|rd|ri|Remove-Item|xargs)\b/i;
const MOVES = ['cd', 'pushd', 'popd', 'chdir', 'set-location', 'sl', 'push-location', 'pop-location'];
const CHANGES_FOLDER = new RegExp(`(^|[\\s;&|(])(?:${MOVES.join('|')})(?=[\\s;&|)]|$)`, 'i');
const MOVING_TOOLS = new Set(['EnterWorktree', 'ExitWorktree']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function callOf(tool: string, input: Record<string, unknown>, result: string | undefined, cwd: string | null): ToolCall | null {
  const text = (key: string) => (typeof input[key] === 'string' ? (input[key] as string) : '');
  switch (tool) {
    case 'Write':
      return { tool, file: text('file_path'), text: text('content'), kind: result === 'create' ? 'create' : 'change', cwd };
    case 'Edit':
      return { tool, file: text('file_path'), text: text('new_string'), kind: 'change', cwd };
    case 'MultiEdit': {
      const edits = Array.isArray(input.edits) ? input.edits : [];
      return { tool, file: text('file_path'), text: edits.map((e) => (isRecord(e) && typeof e.new_string === 'string' ? e.new_string : '')).join('\n'), kind: 'change', cwd };
    }
    case 'NotebookEdit':
      return { tool, file: text('notebook_path'), text: text('new_source'), kind: 'change', cwd };
    case 'Read':
      return { tool, file: text('file_path'), text: '', kind: 'read', cwd };
    case 'Bash':
    case 'PowerShell':
      return { tool, file: null, text: text('command'), kind: 'shell', cwd };
    default:
      return null;
  }
}

function resultTypes(entries: Entry[]): Map<string, string> {
  const types = new Map<string, string>();
  for (const entry of entries) {
    if (entry.type !== 'user' || !isRecord(entry.toolUseResult) || typeof entry.toolUseResult.type !== 'string' || !isRecord(entry.message)) continue;
    const content = entry.message.content;
    const block = Array.isArray(content) ? content[0] : undefined;
    if (isRecord(block) && typeof block.tool_use_id === 'string') types.set(block.tool_use_id, entry.toolUseResult.type);
  }
  return types;
}

function toolCalls(entries: Entry[], ownSidechain: boolean): { call: ToolCall; at: number }[] {
  const results = resultTypes(entries);
  const calls: { call: ToolCall; at: number }[] = [];
  let message: unknown;
  let moved = false;
  let at = 0;
  for (const entry of entries) {
    const stamp = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : Number.NaN;
    if (!Number.isNaN(stamp)) at = stamp;
    if (entry.type !== 'assistant' || (entry.isSidechain === true && !ownSidechain) || !isRecord(entry.message) || !Array.isArray(entry.message.content)) continue;
    if (entry.message.id === undefined || entry.message.id !== message) moved = false;
    message = entry.message.id;
    // Every entry of one message carries the folder the message started in; after a cd in one of its calls, the
    // later calls ran somewhere else, so they count only by full paths.
    const cwd = typeof entry.cwd === 'string' ? entry.cwd : null;
    for (const block of entry.message.content) {
      if (!isRecord(block) || block.type !== 'tool_use' || typeof block.name !== 'string' || !isRecord(block.input)) continue;
      if (MOVING_TOOLS.has(block.name)) moved = true;
      const call = callOf(block.name, block.input, typeof block.id === 'string' ? results.get(block.id) : undefined, moved ? null : cwd);
      if (!call) continue;
      calls.push({ call, at });
      if (call.kind === 'shell' && CHANGES_FOLDER.test(call.text)) moved = true;
    }
  }
  return calls;
}

const AGENT_ID = /^[A-Za-z0-9_-]+$/;

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export function agentLogPath(transcript: string, agentId: string, deadline = Number.POSITIVE_INFINITY): string | null {
  if (!AGENT_ID.test(agentId)) return null;
  const subagents = path.join(transcript.replace(/\.jsonl$/i, ''), 'subagents');
  const name = `agent-${agentId}.jsonl`;
  const direct = path.join(subagents, name);
  if (isFile(direct)) return direct;
  let workflows: fs.Dirent[];
  try {
    workflows = fs.readdirSync(path.join(subagents, 'workflows'), { withFileTypes: true });
  } catch {
    return null;
  }
  for (const folder of workflows) {
    if (Date.now() > deadline) return null;
    if (!folder.isDirectory()) continue;
    const candidate = path.join(subagents, 'workflows', folder.name, name);
    if (isFile(candidate)) return candidate;
  }
  return null;
}

// Reads at most maxBytes + 1 from the open file, so a log another process keeps appending to cannot push the read
// past the limit between a size check and the read.
function readLimited(file: string, maxBytes: number): string | null {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    return length > maxBytes ? null : buffer.toString('utf8', 0, length);
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

export type SessionLogOptions = { agentId?: string | null; maxBytes?: number; deadline?: number };

export function readSessionLog(file: string, options: SessionLogOptions = {}): SessionLog | null {
  const maxBytes = options.maxBytes ?? SESSION_LOG_MAX_BYTES;
  const deadline = options.deadline ?? Number.POSITIVE_INFINITY;
  const text = readLimited(file, maxBytes);
  if (text === null || Date.now() > deadline) return null;
  const entries = parseLines(text);
  if (Date.now() > deadline) return null;
  const first = entries.find((e) => typeof e.timestamp === 'string' && !Number.isNaN(Date.parse(e.timestamp)));
  if (!first) return null;
  const startedAt = Date.parse(first.timestamp as string);
  const own = toolCalls(entries, false);
  const mainOnly = { startedAt, calls: own.map((c) => c.call) };
  if (!options.agentId || Date.now() > deadline) return mainOnly;
  const agentFile = agentLogPath(file, options.agentId, deadline);
  if (agentFile === null || Date.now() > deadline) return mainOnly;
  const agentText = readLimited(agentFile, maxBytes);
  if (agentText === null || Date.now() > deadline) return mainOnly;
  // Array.prototype.sort is stable, so calls at the same time keep the main log first.
  const merged = [...own, ...toolCalls(parseLines(agentText), true)].sort((a, b) => a.at - b.at);
  return { startedAt, calls: merged.map((c) => c.call) };
}

function normalized(text: string): string {
  return text
    .replace(/\\/g, '/')
    .replace(/(^|[\s"'=(>])\/([A-Za-z])\//g, '$1$2:/')
    .toLowerCase();
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function shellRefs(target: string, cwd: string | null): string[] {
  const refs = [`(?<![\\w.-])${escaped(normalized(target))}(?![\\w.-])`];
  const relative = cwd === null ? '' : win.relative(cwd, target);
  if (relative && !relative.startsWith('..') && !win.isAbsolute(relative)) {
    refs.push(`(?<![\\w.\\-/:])(?:\\./)?${escaped(normalized(relative))}(?![\\w.-])`);
  }
  return refs;
}

const textMatches = (refs: string[], text: string) => refs.some((ref) => new RegExp(ref).test(text));

// A relative name means a file in the folder the call ran in, which may not be the folder of the rm being checked.
export function namesTarget(call: ToolCall, target: string, folder: boolean): boolean {
  const wanted = normalized(target);
  if (call.file !== null) {
    const file = normalized(call.file);
    return file === wanted || (folder && file.startsWith(`${wanted}/`));
  }
  // The rm being checked is already in the transcript, and an earlier delete is no sign that Claude made the file.
  if (DELETING.test(call.text)) return false;
  const text = normalized(call.text);
  if (call.tool !== 'Bash') return textMatches(shellRefs(target, call.cwd), text);
  // A Bash call may cd or set variables first, so relative names are read only against the folder of each step.
  if (textMatches(shellRefs(target, null), text) || createsTarget(call, target)) return true;
  return walkShell(call).some((step) => {
    const refs = shellRefs(target, step.cwd).slice(1);
    return [step.command, ...step.prefixValues, ...step.args, ...step.writes, ...step.redirects].some((word) => word !== null && (matches(word, step.cwd, target, folder) || textMatches(refs, normalized(word))));
  });
}

export type ShellWord = { parts: { text: string; expand: boolean; quoted: boolean }[] };
export type ShellAfter = ';' | '&&' | '||' | '|' | '|&' | '&' | '(' | ')';
type ShellCommand = { words: ShellWord[]; writes: ShellWord[]; redirects: ShellWord[]; after: ShellAfter | null };

const wordText = (word: ShellWord) => word.parts.map((p) => p.text).join('');
const plain = (word: ShellWord) => word.parts.every((p) => p.expand && !p.quoted);

// PowerShell keeps backslashes inside double quotes, so its legacy reading passes posix = false.
export function shellCommands(text: string, posix = true): ShellCommand[] {
  const commands: ShellCommand[] = [];
  let current: ShellCommand = { words: [], writes: [], redirects: [], after: null };
  let word: ShellWord | null = null;
  let redirect: string | null = null;
  const add = (chars: string, expand: boolean, quoted: boolean) => {
    word ??= { parts: [] };
    if (chars === '') return;
    const last = word.parts[word.parts.length - 1];
    if (last && last.expand === expand && last.quoted === quoted) last.text += chars;
    else word.parts.push({ text: chars, expand, quoted });
  };
  const endWord = () => {
    if (word === null) return;
    if (redirect === null) current.words.push(word);
    else if (redirect === '>' || redirect === '&>') current.writes.push(word);
    else current.redirects.push(word);
    word = null;
    redirect = null;
  };
  const endCommand = (after: ShellAfter | null) => {
    endWord();
    redirect = null;
    current.after = after;
    commands.push(current);
    current = { words: [], writes: [], redirects: [], after: null };
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];
    if (c === '\\' && (next === '\n' || (next === '\r' && text[i + 2] === '\n'))) {
      i += next === '\r' ? 2 : 1;
    } else if (c === "'") {
      const close = text.indexOf(c, i + 1);
      const stop = close === -1 ? text.length : close;
      add(text.slice(i + 1, stop), false, false);
      i = stop;
    } else if (c === '"') {
      add('', true, true);
      i += 1;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\' && (text[i + 1] === '\n' || (text[i + 1] === '\r' && text[i + 2] === '\n'))) {
          i += text[i + 1] === '\r' ? 3 : 2;
        } else if (posix && text[i] === '\\' && '"\\$`'.includes(text[i + 1] ?? '\0')) {
          add(text[i + 1], false, true);
          i += 2;
        } else {
          add(text[i], true, true);
          i += 1;
        }
      }
    } else if (c === '\\') {
      add(next ?? '', false, false);
      i += 1;
    } else if (c === '#' && word === null) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i += 1;
    } else if (c === ' ' || c === '\t' || c === '\r') {
      endWord();
    } else if (c === '\n') {
      endWord();
      const empty = current.words.length === 0 && current.writes.length === 0 && current.redirects.length === 0 && redirect === null;
      const continues = ['&&', '||', '|', '|&'].includes(commands[commands.length - 1]?.after ?? '');
      // A newline right after &&, ||, | or |& continues the list in bash; it does not end a command.
      if (!(empty && continues)) endCommand(';');
    } else if (c === ';') {
      if (next === ';') i += 1;
      if (text[i + 1] === '&') i += 1;
      endCommand(';');
    } else if (c === '|') {
      if (next === '|' || next === '&') i += 1;
      endCommand(next === '|' ? '||' : next === '&' ? '|&' : '|');
    } else if (c === '&' && next === '&') {
      i += 1;
      endCommand('&&');
    } else if (c === '&' && next !== '>') {
      endCommand('&');
    } else if (c === '(' || c === ')') {
      endCommand(c);
    } else if (c === '>' || c === '<' || c === '&') {
      const w = word as ShellWord | null;
      if (w !== null && plain(w) && /^\d+$/.test(wordText(w))) word = null;
      endWord();
      let op = c;
      while (text[i + 1] === '>' || text[i + 1] === '&' || text[i + 1] === '|') op += text[++i];
      redirect = op;
    } else {
      add(c, true, false);
    }
  }
  endCommand(null);
  return commands;
}

export type ShellStep = { name: string; command: string | null; prefixValues: (string | null)[]; args: (string | null)[]; writes: (string | null)[]; redirects: (string | null)[]; cwd: string | null };

const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'for', 'select', 'case', 'esac', '{', '}', '!', 'time']);
const OPENS = new Set(['if', 'while', 'until', 'for', 'select', 'case', '{']);
const CLOSES = new Set(['fi', 'done', 'esac', '}']);
const DECLARERS = new Set(['export', 'readonly', 'declare', 'typeset', 'local']);
const NAMERS = new Set(['unset', 'read', 'mapfile', 'readarray', 'printf', ...DECLARERS]);
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?(\+?)=/;
const ELEMENT_START = new Set<ShellAfter | null>([null, ';', '&', '(', ')']);
const IN_LIST = new Set<ShellAfter | null>(['&&', '||', '|', '|&']);

const commandName = (word: string | null) => win.basename((word ?? '').replace(/\//g, '\\')).replace(/\.exe$/i, '').toLowerCase();

function expandWord(word: ShellWord, vars: Map<string, string>, ifs: boolean | null): string | null {
  let out = '';
  for (const part of word.parts) {
    if (!part.expand) {
      out += part.text;
      continue;
    }
    if (part.text.includes('`')) return null;
    for (let k = 0; k < part.text.length; ) {
      if (part.text[k] !== '$') {
        out += part.text[k++];
        continue;
      }
      const rest = part.text.slice(k);
      const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(rest) ?? /^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(rest);
      const value = m ? vars.get(m[1]) : undefined;
      if (m === null || value === undefined) return null;
      // Bash skips field splitting and glob expansion in assignment values.
      if (ifs !== null && !part.quoted && (ifs || value === '' || /[\s*?[]/.test(value))) return null;
      out += value;
      k += m[0].length;
    }
  }
  return out;
}

function literalValue(word: ShellWord, nameLength: number): string | null {
  let value = '';
  let skip = nameLength;
  for (const part of word.parts) {
    const text = part.text.slice(Math.min(skip, part.text.length));
    skip -= part.text.length - text.length;
    if (part.expand && /[$`~]/.test(text)) return null;
    value += text;
  }
  return /[*?[]/.test(value) ? null : value;
}

function cdTarget(arg: string, cwd: string | null): string | null {
  if (/^[A-Za-z]:[\\/]/.test(arg)) return win.resolve(arg);
  const drive = /^\/([A-Za-z])(?=\/|$)(.*)$/.exec(arg);
  if (drive) return win.resolve(`${drive[1]}:\\`, `.${drive[2] || '\\'}`);
  if (arg === '' || arg === '-' || arg.startsWith('~') || arg.startsWith('/') || arg.startsWith('\\') || /^[A-Za-z]:/.test(arg)) return null;
  return cwd === null ? null : win.resolve(cwd, arg);
}

const walked = new WeakMap<ToolCall, ShellStep[]>();

export function walkShell(call: ToolCall): ShellStep[] {
  const known = walked.get(call);
  if (known) return known;
  const commands = shellCommands(stripHeredocs(call.text));
  const ends = new Array<number>(commands.length);
  for (let i = commands.length - 1; i >= 0; i--) {
    ends[i] = i < commands.length - 1 && IN_LIST.has(commands[i].after) ? ends[i + 1] : i;
  }
  const ifs = /\bIFS\b/.test(call.text);
  const steps: ShellStep[] = [];
  const stack: { cwd: string | null; vars: Map<string, string>; dirty: boolean }[] = [];
  let cwd = call.cwd;
  let vars = new Map<string, string>();
  // A cd ran in this element: it may have failed, so once the element ends the folder is unknown.
  let dirty = false;
  let depth = 0;
  let chain = true;
  let caseSeen = false;
  commands.forEach(({ words, writes, redirects, after }, i) => {
    const prev = i === 0 ? null : commands[i - 1].after;
    const first = ELEMENT_START.has(prev);
    chain = first || (chain && prev === '&&');
    const piped = prev === '|' || prev === '|&' || after === '|' || after === '|&';
    const background = commands[ends[i]].after === '&';
    let k = 0;
    let negated = false;
    let opened = false;
    for (; k < words.length && plain(words[k]) && KEYWORDS.has(wordText(words[k])); k++) {
      const keyword = wordText(words[k]);
      if (OPENS.has(keyword)) depth += 1;
      if (CLOSES.has(keyword)) depth = Math.max(0, depth - 1);
      if (keyword === '!') negated = true;
      if (keyword === 'case') caseSeen = true;
      if ((keyword === 'for' || keyword === 'select') && k + 1 < words.length) vars.delete(wordText(words[k + 1]));
    }
    // `function f {` or `f() {` opens a body that may never run.
    if (words.slice(k).some((w) => plain(w) && wordText(w) === '{')) {
      depth += 1;
      opened = true;
    }
    // The patterns of a case read as subshells and pipelines here, so nothing after it is followed.
    if (caseSeen) {
      cwd = null;
      vars.clear();
    }
    const stays = first && depth === 0 && !opened && !piped && !background && !caseSeen;
    let m = k;
    while (m < words.length && plain({ parts: words[m].parts.slice(0, 1) }) && ASSIGNMENT.test(words[m].parts[0]?.text ?? '')) m += 1;
    const expand = (w: ShellWord) => expandWord(w, vars, ifs);
    const command = m < words.length ? expand(words[m]) : null;
    const name = commandName(command);
    const prefixValues = m < words.length ? words.slice(k, m).map((w) => {
      const length = ASSIGNMENT.exec(w.parts[0].text)![0].length;
      const [first, ...rest] = w.parts;
      return expandWord({ parts: [{ ...first, text: first.text.slice(length) }, ...rest] }, vars, null);
    }) : [];
    const args = words.slice(m + 1).map(expand);
    steps.push({ name, command, prefixValues, args, writes: writes.map(expand), redirects: redirects.map(expand), cwd });
    for (const w of words.slice(k, m)) {
      const [whole, variable, index, append] = ASSIGNMENT.exec(w.parts[0].text) as RegExpExecArray;
      const value = m === words.length && stays && after !== '(' && !index && !append ? literalValue(w, whole.length) : null;
      if (value === null) vars.delete(variable);
      else vars.set(variable, value);
    }
    for (const w of words.slice(m + 1)) {
      const assigned = ASSIGNMENT.exec(wordText(w));
      if (assigned) vars.delete(assigned[1]);
    }
    const inner = (name === 'builtin' || name === 'command') && args.length > 0 ? commandName(args[0]) : name;
    if (NAMERS.has(inner)) {
      if (args.some((a) => a === null)) vars.clear();
      for (const arg of args) {
        const named = /^(?:-v)?([A-Za-z_][A-Za-z0-9_]*)/.exec(arg ?? '');
        if (named) vars.delete(named[1]);
      }
    }
    if (inner === 'eval' || inner === 'source' || inner === '.' || inner === 'let') {
      vars.clear();
      cwd = null;
      dirty = true;
    }
    if (MOVES.includes(inner)) {
      const ok = name === 'cd' && !negated && chain && depth === 0 && !opened && !piped && !background && !caseSeen && args.length === 1 && args[0] !== null;
      cwd = ok ? cdTarget(args[0] as string, cwd) : null;
      dirty = true;
    }
    if (after === null || after === ';' || after === '&' || after === '||') {
      if (dirty) cwd = null;
      dirty = false;
    } else if (after === '(') {
      stack.push({ cwd, vars: new Map(vars), dirty });
      dirty = false;
    } else if (after === ')') {
      const outer = stack.pop();
      cwd = outer ? outer.cwd : null;
      vars = outer ? outer.vars : new Map();
      dirty = outer ? outer.dirty : false;
    }
  });
  walked.set(call, steps);
  return steps;
}

const pathWord = (word: string) =>
  word
    .replace(/\\/g, '/')
    .replace(/^\/([A-Za-z])\//, '$1:/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '')
    .toLowerCase();

function matches(word: string | null | undefined, cwd: string | null, target: string, folder = false): boolean {
  if (word === null || word === undefined) return false;
  const said = pathWord(word);
  const names = [pathWord(target)];
  const relative = cwd === null ? '' : win.relative(cwd, target);
  if (relative && !relative.startsWith('..') && !win.isAbsolute(relative)) names.push(pathWord(relative));
  return names.some((n) => said === n || (folder && said.startsWith(`${n}/`)));
}

const CP_FLAGS = new Set(['--recursive', '--archive', '--force', '--verbose', '--dereference', '--no-dereference', '--remove-destination']);
const CP_MAYBE_VALUE = new Set(['--preserve', '--backup', '--reflink']);
const CP_VALUE = new Set(['--no-preserve', '--sparse']);

function insideFolder(source: string, folder: string): string | null {
  const name = source.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
  if (name === '' || name === '.' || name === '..') return null;
  return `${folder.replace(/[\\/]+$/, '')}/${name}`;
}

export function cpMade(args: (string | null)[]): (string | null)[] {
  if (args.some((a) => a === null)) return [];
  const words = args as string[];
  const operands: string[] = [];
  let folder: string | null = null;
  let noFolder = false;
  let onlyOperands = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (onlyOperands || word === '-' || !word.startsWith('-')) {
      operands.push(word);
    } else if (word === '--') {
      onlyOperands = true;
    } else if (word.startsWith('--')) {
      const eq = word.indexOf('=');
      const option = eq === -1 ? word : word.slice(0, eq);
      const value = eq === -1 ? null : word.slice(eq + 1);
      if (option === '--target-directory' || option === '--suffix') {
        const given = value ?? (i + 1 < words.length ? words[++i] : null);
        if (given === null) return [];
        if (option === '--target-directory') folder = given;
      } else if (option === '--no-target-directory' && value === null) {
        noFolder = true;
      } else if (!((CP_FLAGS.has(option) && value === null) || CP_MAYBE_VALUE.has(option) || (CP_VALUE.has(option) && value !== null))) {
        return [];
      }
    } else {
      for (let j = 1; j < word.length; j++) {
        const flag = word[j];
        if (flag === 't' || flag === 'S') {
          const given = j + 1 < word.length ? word.slice(j + 1) : i + 1 < words.length ? words[++i] : null;
          if (given === null) return [];
          if (flag === 't') folder = given;
          break;
        }
        if (flag === 'T') noFolder = true;
        else if (!'abdfHLPpRrvx'.includes(flag)) return [];
      }
    }
  }
  if (folder !== null) return noFolder || folder === '' ? [] : operands.map((source) => insideFolder(source, folder as string)).filter((p) => p !== null);
  if (operands.length < 2) return [];
  const destination = operands[operands.length - 1];
  if (noFolder) return operands.length === 2 ? [destination.replace(/(?<=[^\\/])[\\/]+$/, '')] : [];
  const intoFolder = operands.length > 2 || /[\\/]$/.test(destination);
  if (!intoFolder) return [];
  return operands.slice(0, -1).map((source) => insideFolder(source, destination)).filter((p) => p !== null);
}

const MAKERS = new Set(['touch', 'mkdir']);

export function createsTarget(call: ToolCall, target: string): boolean {
  if (call.kind !== 'shell') return call.kind === 'create';
  if (call.tool !== 'Bash') return createsByText(call, target);
  return walkShell(call).some(({ name, args, writes, cwd }) => {
    const hit = (word: string | null | undefined) => matches(word, cwd, target);
    if (writes.some(hit)) return true;
    if (MAKERS.has(name)) return args.some(hit);
    if (name === 'curl') return args.some((w, i) => (w === '-o' || w === '--output') && hit(args[i + 1]));
    if (name === 'cp') return cpMade(args).some(hit);
    return false;
  });
}

function createsByText(call: ToolCall, target: string): boolean {
  const full = pathWord(target);
  const relative = call.cwd === null ? '' : win.relative(call.cwd, target);
  const short = relative && !relative.startsWith('..') && !win.isAbsolute(relative) ? pathWord(relative) : null;
  let moved = false;
  // Only steps that visibly make the target count; after a cd, a relative name may mean another file.
  const isTarget = (word: string | undefined) => word !== undefined && (pathWord(word) === full || (!moved && pathWord(word) === short));
  for (const command of shellCommands(stripHeredocs(call.text), false)) {
    const words = command.words.map(wordText);
    const writes = command.writes.map(wordText);
    if (writes.some(isTarget)) return true;
    const start = words.findIndex((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
    const args = start === -1 ? [] : words.slice(start);
    const name = commandName(args[0] ?? null);
    if (MAKERS.has(name) && args.slice(1).some(isTarget)) return true;
    if (name === 'curl' && args.some((w, i) => (w === '-o' || w === '--output') && isTarget(args[i + 1]))) return true;
    if (MOVES.includes(name)) moved = true;
  }
  return false;
}

export function gatherFacts(target: string, session: SessionLog, probe: FactProbe, maxFiles: number, deadline = Number.POSITIVE_INFINITY): TargetFacts | null {
  if (Date.now() > deadline) return null;
  const info = probe.info(target);
  if (!info) return null;
  const naming: ToolCall[] = [];
  for (const call of session.calls) {
    if (Date.now() > deadline) return null;
    if (namesTarget(call, target, info.folder)) naming.push(call);
  }
  if (Date.now() > deadline) return null;
  const facts = {
    path: target,
    folder: info.folder,
    bornAt: info.bornAt,
    listing: info.folder ? probe.list(target, maxFiles) : null,
    tracked: probe.tracked(target),
    ignored: info.folder && probe.ignored(target),
    // Write, Edit and sed -i replace a file, which resets its Windows birth time, so the birth time alone cannot tell
    // a new file from an edited one: the first call that named the target must be the one that visibly created it.
    existedBefore: naming.length === 0 || !createsTarget(naming[0], target),
    createdBy: naming.length <= CALLS_PER_TARGET ? naming : [naming[0], ...naming.slice(1 - CALLS_PER_TARGET)],
  };
  return Date.now() > deadline ? null : facts;
}

export function candidateKind(facts: TargetFacts, startedAt: number): Candidate | null {
  const fresh = (bornAt: number) => bornAt >= startedAt;
  const freshInside = !facts.folder || (facts.listing !== null && !facts.listing.more && facts.listing.entries.every((e) => fresh(e.bornAt)));
  // A listing that could not be read may hide a repository, so it counts as holding one.
  const repo = facts.folder && (facts.listing === null || facts.listing.repo);
  if (!facts.tracked && !facts.existedBefore && facts.createdBy.length > 0 && fresh(facts.bornAt) && freshInside && !repo) return 'session';
  if (facts.folder && facts.ignored && !repo) return 'ignored';
  return null;
}

const bornAt = (stat: fs.Stats) => (stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs);

export const realFactProbe: FactProbe = {
  info(p) {
    try {
      const stat = fs.lstatSync(p);
      return { folder: stat.isDirectory(), bornAt: bornAt(stat) };
    } catch {
      return null;
    }
  },
  list(dir, limit) {
    const entries: FileEntry[] = [];
    let seen = 0;
    let more = false;
    let repo = false;
    // Folders count toward the limit too, so a tree of many empty folders cannot hold the hook past its time.
    const walk = (folder: string, prefix: string): void => {
      for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
        if (more) return;
        if (seen >= limit) {
          more = true;
          return;
        }
        seen += 1;
        if (item.name === '.git') repo = true;
        const full = path.join(folder, item.name);
        const name = prefix ? `${prefix}/${item.name}` : item.name;
        if (item.isDirectory()) walk(full, name);
        else entries.push({ name, bornAt: bornAt(fs.lstatSync(full)) });
      }
    };
    try {
      walk(dir, '');
      // The walk goes depth first and stops at the limit, so a repository right under the folder can lie past it.
      if (!repo) {
        repo = fs.readdirSync(dir, { withFileTypes: true }).some((item) => item.name === '.git' || (item.isDirectory() && fs.existsSync(path.join(dir, item.name, '.git'))));
      }
      return { entries, more, repo };
    } catch {
      return null;
    }
  },
  tracked(p) {
    // A repository of its own inside the target is never a throwaway, and git asked from the parent cannot see it.
    if (fs.existsSync(path.join(p, '.git'))) return true;
    // Windows paths are case-insensitive but git pathspecs are not; check-ignore refuses this setting, ls-files needs it.
    const r = runGit(['-C', win.dirname(p), 'ls-files', '--', p], ICASE);
    if (r.status === 0) return r.stdout.trim() !== '';
    // Only "not a git repository" is a clear no; git missing, a timeout or any other failure leaves it unknown, and unknown counts as tracked.
    return !(r.status === 128 && /not a git repository/i.test(r.stderr));
  },
  ignored(p) {
    if (fs.existsSync(path.join(p, '.git'))) return false;
    return runGit(['-C', win.dirname(p), 'check-ignore', '-q', '--', p]).status === 0;
  },
};
