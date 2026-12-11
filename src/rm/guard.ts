import path from 'node:path';
import { DELETE_WORDS, decisionOf, denyReason, emptyRead, isInside, judgePath, splitWindowsPattern, type Probe, type ReadCtx, type ReadResult, type RmDecision, type RmTarget, type Skipped } from './targets.js';

export { hookOutput, realProbe, type Probe, type RmDecision, type RmTarget } from './targets.js';

const win = path.win32;
const SEPARATORS = new Set([';', ';;', ';&', ';;&', '&&', '||', '|', '|&', '&', '(', ')']);
const OPERATORS = [';;&', '&&', '||', '|&', ';;', ';&', ';', '|', '&', '(', ')'];
// bash reads the next line as part of the same list after these.
const CONTINUING = new Set(['&&', '||', '|', '|&']);
const PIPES = new Set(['|', '|&']);
const LIST_ENDS = new Set([';', ';;', ';&', ';;&', '&']);
const ARM_ENDS = new Set([';;', ';&', ';;&']);
const SKIP_WORDS = new Set(['then', 'else', 'elif', 'do', 'while', 'until', 'if', '!', '{', 'time']);
const KEYWORDS = new Set(['!', 'time', 'then', 'elif', 'else', 'do', 'if', 'while', 'until', 'for', 'select', 'case', '{', 'fi', 'done', 'esac', '}']);
const OPENERS = new Set(['if', 'while', 'until', 'for', 'select', 'case', '{']);
const CLOSERS = new Set(['fi', 'done', 'esac', '}']);
const LOOPS = new Set(['while', 'until', 'for', 'select']);
const CWD = ' cwd';
const MAX_CHOICES = 8;
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=/;
const DECLARERS = new Set(['export', 'readonly', 'declare', 'typeset', 'local']);
const KNOWN_ENV = ['TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'LOCALAPPDATA'];
const SHELLS = new Set(['sh', 'bash', 'cmd', 'powershell', 'pwsh']);
const NATIVE_SHELLS = new Set(['cmd', 'powershell', 'pwsh']);
const SHELL_WORDS = /\b(?:sh|bash|cmd|powershell|pwsh)(?:\.exe)?\b/i;
// Marks an expansion inside double quotes, which bash neither splits into more words nor expands as a wildcard.
const QUOTED = '\u0002';
const plain = (value: string) => value.split(QUOTED).join('');
const NAME_SETTERS = new Set(['declare', 'typeset', 'local', 'export', 'readonly', 'let', 'unset']);
const NAME_READERS = new Set(['read', 'mapfile', 'readarray']);
// Options of read and mapfile that take a value rather than a variable name.
const VALUE_OPTIONS = /^-[pdntuNCOs]$/;
// Stands for the new name mktemp makes: < and > never occur in a Windows file name, so it matches no real file.
export const MKTEMP_NAME = '<mktemp>';
const MKTEMP = /^\u0002?\$\(mktemp((?:[ \t]+[A-Za-z0-9._=-]+)*)[ \t]*\)\u0002?$/;

// literal: a $ that bash keeps as text (quoted, escaped or alone), which expand must not read as a variable.
type Word = { value: string; dynamic: boolean; glob: boolean; tilde: boolean; brace: boolean; literal: boolean };
type Expandable = Pick<Word, 'value' | 'dynamic'> & Partial<Pick<Word, 'literal'>>;
type WordToken = Word & { type: 'word' };
// arith: the expression of the arithmetic command `((…))` this `(` opens.
type Token = WordToken | { type: 'op'; value: string; arith?: string } | { type: 'here' };
type Command = { words: WordToken[]; after: string | null; here: boolean; arith?: string };
// null: a value that cannot be worked out; otherwise every value the variable or folder may hold.
type Values = string[] | null;
type Vars = Map<string, Values>;
type State = { vars: Vars; cwds: Values };
// plain: the first command of a list element; and: reached from it through && only; maybe: it may or may not run.
type Mode = 'plain' | 'and' | 'maybe';
// had false: the name was unset before the element, and values holds the values it took between changes in it.
type Before = { had: boolean; values: Values };
type Element = { before: Map<string, Before>; broken: boolean };
// start, mode: the state and mode where the block sits in the enclosing element; fn: a function body, which runs later.
type Opened = { outer: Element; start: State; mode: Mode; fn: boolean };
type Frame = Opened & (
  | { kind: 'subshell'; writes: string[] }
  | { kind: 'if'; pre: State | null; ends: State[]; hasElse: boolean }
  | { kind: 'case'; ends: State[] }
  | { kind: 'group' }
  | { kind: 'loop'; entry: State }
);
// words: the command left after its leading keywords, none for case patterns, which never run;
// maybe: an assignment or cd here may or may not stay (pipeline, background list, `!`);
// func: which opener starts a function body, by its index in keywords or 'subshell' for `f() ( … )`.
type Step = Command & { keywords: string[]; header: string | null; negated: boolean; pattern: boolean; opens: boolean; closes: boolean; maybe: boolean; func: number | 'subshell' | null };
type BashPath = { path?: string; unknown?: string; unresolvable?: string };
type Classified = { real: RmTarget[]; unresolvable?: string };
type Candidate = { path: string; pattern: string | null } | { unknown: true };

export type DecideInput = {
  command: string;
  cwd: string | null;
  home: string;
  tmpdirs: string[];
  env?: Record<string, string | undefined>;
  probe: Probe;
};
// cdpath: CDPATH is set or named, so a cd to a bare relative name may go to a folder under one of its entries.
type Ctx = { cwds: Values; home: string; tmpdirs: string[]; probe: Probe; skipped?: Skipped[]; vars: Vars; ifs: boolean; cdpath: boolean };

export function stripHeredocs(text: string): string {
  const out: string[] = [];
  const pending: { dash: boolean; word: string }[] = [];
  for (const line of text.split('\n')) {
    if (pending.length) {
      const { dash, word } = pending[0];
      if ((dash ? line.replace(/^\t+/, '') : line).trimEnd() === word) pending.shift();
      continue;
    }
    out.push(line);
    for (const m of line.matchAll(/(?<!<)<<(?!<)(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/g)) pending.push({ dash: m[1] === '-', word: m[3] });
  }
  return out.join('\n');
}

function tokenize(text: string, arithmetic: string[]): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let arithmeticEnd = 0;
  let arithmeticCommand = { at: -1, expression: '' };
  let word = null as Word | null;
  let skipNextWord = false;
  const start = (): Word => (word ??= { value: '', dynamic: false, glob: false, tilde: false, brace: false, literal: false });
  const finish = () => {
    if (word === null) return;
    if (skipNextWord) skipNextWord = false;
    else tokens.push({ type: 'word', ...word });
    word = null;
  };
  const readBalanced = (open: string, close: string): string => {
    let depth = 0;
    const from = i;
    for (; i < text.length; i++) {
      if (text[i] === open) depth++;
      else if (text[i] === close && --depth === 0) { i++; return text.slice(from, i); }
    }
    return text.slice(from);
  };
  const readDollar = (quoted: boolean) => {
    const w = start();
    const was = w.dynamic;
    const mark = quoted ? QUOTED : '';
    w.dynamic = true;
    if (text[i + 1] === '(') {
      i++;
      const expression = readBalanced('(', ')');
      if (expression.startsWith('((')) arithmetic.push(expression);
      w.value += mark + '$' + expression;
      return;
    }
    if (text[i + 1] === '{') { w.value += `${mark}$`; i++; w.value += readBalanced('{', '}'); return; }
    const m = /^\$([A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])/.exec(text.slice(i));
    if (m) { w.value += mark + m[0]; i += m[0].length; return; }
    // $'...' and $"..." are quoting forms whose text this reader does not decode, so the word stays unreadable.
    if (!quoted && (text[i + 1] === "'" || text[i + 1] === '"')) { w.literal = true; w.value += '$'; i++; return; }
    w.dynamic = was;
    w.literal = true;
    w.value += '$';
    i++;
  };
  while (i < text.length) {
    const c = text[i];
    if (c === ' ' || c === '\t' || c === '\r') { finish(); i++; continue; }
    if (c === '\n') {
      finish();
      const last = tokens[tokens.length - 1];
      if (!(last?.type === 'op' && CONTINUING.has(last.value))) tokens.push({ type: 'op', value: ';' });
      i++;
      continue;
    }
    if (c === '#' && word === null) { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      const quoted = text.slice(i + 1, end === -1 ? text.length : end);
      const w = start();
      w.value += quoted;
      if (quoted.includes('$')) w.literal = true;
      i = end === -1 ? text.length : end + 1;
      continue;
    }
    if (c === '"') {
      const w = start();
      i++;
      while (i < text.length && text[i] !== '"') {
        const continued = /^\\\r?\n/.exec(text.slice(i, i + 3));
        if (continued) { i += continued[0].length; continue; }
        if (text[i] === '\\' && '"\\$`'.includes(text[i + 1] ?? '')) { if (text[i + 1] === '$') w.literal = true; w.value += text[i + 1]; i += 2; continue; }
        if (text[i] === '$') { readDollar(true); continue; }
        if (text[i] === '`') { w.dynamic = true; const end = text.indexOf('`', i + 1); w.value += text.slice(i, end === -1 ? text.length : end + 1); i = end === -1 ? text.length : end + 1; continue; }
        w.value += text[i++];
      }
      i++;
      continue;
    }
    if (c === '\\') {
      const continued = /^\\\r?\n/.exec(text.slice(i, i + 3));
      if (continued) { i += continued[0].length; continue; }
      const w = start();
      if (text[i + 1] === '$') w.literal = true;
      w.value += text[i + 1] ?? '';
      i += 2;
      continue;
    }
    if (c === '$') { readDollar(false); continue; }
    if (c === '`') {
      const w = start();
      w.dynamic = true;
      const end = text.indexOf('`', i + 1);
      w.value += text.slice(i, end === -1 ? text.length : end + 1);
      i = end === -1 ? text.length : end + 1;
      continue;
    }
    if (c === '>' || c === '<' || (c === '&' && text[i + 1] === '>')) {
      if (word !== null && /^\d+$/.test(word.value) && !word.dynamic) word = null;
      else finish();
      const m = /^(&>>?|\d*[<>]+[&|]?)/.exec(text.slice(i))!;
      if (/^\d*<<<?$/.test(m[0])) tokens.push({ type: 'here' });
      i += m[0].length;
      if (/&$/.test(m[0]) && /^\d|^-/.test(text[i] ?? '')) { while (i < text.length && /[\d-]/.test(text[i])) i++; continue; }
      skipNextWord = true;
      continue;
    }
    // `;&>file` is a `;` and then a redirection, not the case terminator `;&`.
    const op = OPERATORS.find((o) => text.startsWith(o, i) && !(o.startsWith(';') && o.endsWith('&') && text[i + o.length] === '>'));
    if (op === '(' && text[i + 1] === '(' && i >= arithmeticEnd) {
      const start = i;
      const expression = readBalanced('(', ')');
      arithmetic.push(expression);
      arithmeticEnd = i;
      arithmeticCommand = { at: start, expression };
      i = start;
    }
    if (op) {
      finish();
      tokens.push({ type: 'op', value: op, ...(i === arithmeticCommand.at ? { arith: arithmeticCommand.expression } : {}) });
      i += op.length;
      continue;
    }
    const w = start();
    if (c === '~' && w.value === '') w.tilde = true;
    if ('*?['.includes(c)) w.glob = true;
    if (c === '{' && /^\{[^}]*,[^}]*\}/.test(text.slice(i))) w.brace = true;
    w.value += c;
    i++;
  }
  finish();
  return tokens;
}

function splitCommands(tokens: Token[]): Command[] {
  const commands: Command[] = [];
  let current: WordToken[] = [];
  let here = false;
  for (const t of tokens) {
    if (t.type === 'op' && SEPARATORS.has(t.value)) {
      commands.push({ words: current, after: t.value, here, ...(t.arith !== undefined ? { arith: t.arith } : {}) });
      current = [];
      here = false;
    } else if (t.type === 'word') current.push(t);
    else if (t.type === 'here') here = true;
  }
  commands.push({ words: current, after: null, here });
  return commands;
}

function union(...all: Values[]): Values {
  const out = new Set<string>();
  for (const values of all) {
    if (values === null) return null;
    for (const v of values) out.add(v);
  }
  return out.size === 0 || out.size > MAX_CHOICES ? null : [...out];
}

// A name one state lacks is unset there, which reads as an empty value.
function merge(states: State[]): State {
  const vars: Vars = new Map();
  for (const name of new Set(states.flatMap((s) => [...s.vars.keys()]))) {
    vars.set(name, union(...states.map((s) => (s.vars.has(name) ? s.vars.get(name)! : ['']))));
  }
  return { vars, cwds: union(...states.map((s) => s.cwds)) };
}

const REFERENCE = /(\u0002?)\$\{([A-Za-z_][A-Za-z0-9_]*)\}|(\u0002?)\$([A-Za-z_][A-Za-z0-9_]*)/g;

// ifs null: an assignment, which bash neither splits nor expands as a wildcard; true: the command may change IFS, so an
// expansion outside double quotes may split anywhere. A name used twice in one word holds the same value both times.
function expandAll(word: Expandable, vars: Vars, ifs: boolean | null): Values {
  if (!word.dynamic) return [word.value];
  if (word.literal) return null;
  let choices: Map<string, string>[] = [new Map()];
  for (const name of new Set([...word.value.matchAll(REFERENCE)].map((m) => m[2] ?? m[4]))) {
    const values = vars.get(name);
    if (!values?.length || choices.length * values.length > MAX_CHOICES) return null;
    choices = choices.flatMap((c) => values.map((v) => new Map(c).set(name, v)));
  }
  const out = new Set<string>();
  for (const choice of choices) {
    let known = true;
    const value = word.value.replace(REFERENCE, (m: string, q1: string, braced: string | undefined, q2: string | undefined, bare: string | undefined) => {
      const v = choice.get(braced ?? bare ?? '')!;
      const unquoted = ifs !== null && !(q1 || q2);
      if (unquoted && (ifs || /[\s*?[]/.test(v))) { known = false; return m; }
      return v;
    });
    if (!known || /[$`\u0002]/.test(value)) return null;
    out.add(value);
  }
  return [...out];
}

// GNU mktemp reads TMPDIR, and a function, alias, PATH change or hashed path may run another program as mktemp.
function mktempDir(command: string, commands: Command[], env: Record<string, string | undefined>, home: string, tmpdirs: string[]): string | null {
  const text = command.replace(/['"\\]/g, '');
  if (/\b(?:TMPDIR|PATH|hash|enable|BASH_CMDS|BASH_ALIASES)\b/.test(text)) return null;
  if (/\bmktemp\s*\(\s*\)|\bfunction\s+mktemp\b|\bmktemp\s*=/.test(text)) return null;
  if (setsBuiltName(commands) || !tmpdirs.length) return null;
  if (env.TMPDIR === undefined) return tmpdirs[0];
  const dir = toWindowsPath({ value: env.TMPDIR, dynamic: false, glob: false, tilde: false, brace: false, literal: false }, null, home, tmpdirs[0]).path;
  if (dir === undefined) return null;
  return tmpdirs.some((t) => isInside(dir, t) || dir.toLowerCase().replace(/\\+$/, '') === t.toLowerCase().replace(/\\+$/, '')) ? dir : null;
}

// The name stays out of the placeholder, so only names that need no quoting are taken. A template without -t is made
// in the current folder; GNU mktemp fails on fewer than three X's before the suffix, and on a template that does not
// end in X when --suffix is given.
function mktempValue(word: Word, rawValue: string, dir: string | null): Values | undefined {
  if (!word.dynamic || word.literal) return undefined;
  const m = MKTEMP.exec(rawValue);
  if (!m) return undefined;
  let tmpdir = false;
  let suffix = false;
  let template: string | null = null;
  for (const arg of m[1].split(/[ \t]+/).filter(Boolean)) {
    if (/^(?:-[dqu]+|--directory|--quiet|--dry-run)$/.test(arg)) continue;
    if (/^(?:-[dqut]+|--tmpdir)$/.test(arg)) tmpdir = true;
    else if (/^--suffix=[A-Za-z0-9._-]*$/.test(arg)) suffix = true;
    else if (template === null && /^[A-Za-z0-9._][A-Za-z0-9._-]*$/.test(arg)) template = arg;
    else return null;
  }
  if (template !== null && (!tmpdir || !/X{3}[^X]*$/.test(template) || (suffix && !template.endsWith('X')))) return null;
  return dir === null ? null : [win.join(dir, MKTEMP_NAME)];
}

function assignValues(word: Word, vars: Vars, home: string, made: Values | undefined): Values {
  const name = ASSIGNMENT.exec(word.value)![1];
  const raw = word.value.slice(name.length + 1);
  if (made !== undefined) return made;
  const values = expandAll({ value: raw, dynamic: word.dynamic, literal: word.literal }, vars, null);
  return values && union(values.map((v) => (/^~(?:[\\/]|$)/.test(v) ? home + v.slice(1) : v)));
}

function commandName(word: Word): string | null {
  if (word.dynamic) return null;
  return win.basename(word.value.replace(/\//g, '\\')).replace(/\.exe$/i, '').toLowerCase();
}

function stripPrefixes(words: WordToken[]): WordToken[] {
  let rest = words;
  for (;;) {
    while (rest.length && ASSIGNMENT.test(rest[0].value)) rest = rest.slice(1);
    if (!rest.length) return rest;
    const name = commandName(rest[0]);
    if (SKIP_WORDS.has(rest[0].value) || name === 'command' || name === 'builtin' || name === 'exec' || name === 'nohup') { rest = rest.slice(1); continue; }
    if (name === 'sudo' || name === 'env') {
      rest = rest.slice(1);
      while (rest.length && !rest[0].dynamic && rest[0].value.startsWith('-')) rest = rest.slice(1);
      continue;
    }
    if (name === 'timeout') {
      rest = rest.slice(1);
      while (rest.length && !rest[0].dynamic && rest[0].value.startsWith('-')) rest = rest.slice(1);
      rest = rest.slice(1);
      continue;
    }
    return rest;
  }
}

function toWindowsPath(word: Word, cwd: string | null, home: string, tmpdir: string): BashPath {
  const v = word.value;
  if (word.tilde && (v === '~' || v.startsWith('~/') || v.startsWith('~\\'))) return { path: win.resolve(home, v.slice(2) || '.') };
  if (/^[A-Za-z]:[\\/]/.test(v)) return { path: win.normalize(v) };
  const drive = /^\/([A-Za-z])(?:\/(.*))?$/.exec(v);
  if (drive) return { path: win.normalize(`${drive[1].toUpperCase()}:\\${drive[2] ?? ''}`) };
  const tmp = /^\/tmp(?:\/(.*))?$/.exec(v);
  if (tmp) return { path: win.resolve(tmpdir, tmp[1] ?? '.') };
  if (v.startsWith('/')) return { unknown: v };
  if (cwd === null) return { unresolvable: 'a relative path after cd to a path that cannot be worked out' };
  return { path: win.resolve(cwd, v) };
}

// Git Bash rewrites an argument that looks like a POSIX path before it starts a Windows program such as cmd or
// powershell: /c/x becomes C:/x, /s becomes S:/, /tmp/x the temp folder and //c becomes /c, while //host/share and /?
// pass unchanged; any other absolute path points into Git's own folder.
function nativeArg(value: string | null, tmpdir: string): string | null {
  if (value === null || !value.startsWith('/') || value === '/?') return value;
  if (value.startsWith('//')) return /^\/\/[^/]*$/.test(value) ? value.slice(1) : value;
  const drive = /^\/([A-Za-z])(\/.*)?$/.exec(value);
  if (drive) return `${drive[1].toUpperCase()}:${drive[2] ?? '/'}`;
  const tmp = /^\/tmp(\/.*)?$/.exec(value);
  if (tmp) return `${tmpdir}${(tmp[1] ?? '').replace(/\//g, '\\')}`;
  return null;
}

const ASSUME_REAL: Probe = { exists: () => true, isIgnored: () => false };

// $$ and the read-only PPID always hold digits and are never empty, so inside double quotes they cannot add a folder
// step, a `..` or a second word. RANDOM and BASHPID lose that once unset, which a command can do by a name it builds.
const DIGITS = /\u0002(?:\$\$|\$\{\$\}|\$\{(PPID)\}|\$(PPID)(?![A-Za-z0-9_]))/g;
// Stands in for the digits: it occurs in no real folder name, so the digits can never make up the temp folder itself.
const NO_FOLDER_CHAR = '\u0001';

function classify(target: WordToken, ctx: Ctx): Classified {
  if (target.brace) return { real: [], unresolvable: `brace expansion (${plain(target.value)})` };
  const values = expandAll(target, ctx.vars, ctx.ifs);
  if (values === null) {
    const digits = target.value.replace(DIGITS, (m: string, braced?: string, bare?: string) => (ctx.vars.has(braced ?? bare ?? '') ? m : NO_FOLDER_CHAR));
    const guesses = digits === target.value ? null : expandAll({ ...target, value: digits }, ctx.vars, ctx.ifs);
    if (guesses !== null) {
      const c = locateAll(target, guesses, { ...ctx, probe: ASSUME_REAL });
      if (!c.unresolvable && !c.real.length) return { real: [] };
    }
    return { real: [], unresolvable: `a shell variable or command substitution that cannot be worked out (${plain(target.value)})` };
  }
  return locateAll(target, values, ctx);
}

function locateAll(target: WordToken, values: string[], ctx: Ctx): Classified {
  const candidates: Candidate[] = [];
  for (const value of values) {
    // rm '' removes nothing.
    if (value === '') continue;
    const found = locate(target, value, ctx);
    if ('unresolvable' in found) return { real: [], unresolvable: found.unresolvable };
    candidates.push(...found);
  }
  if (candidates.length > MAX_CHOICES) return { real: [], unresolvable: `more than ${MAX_CHOICES} paths it may stand for (${plain(target.value)})` };
  const real: RmTarget[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    const t = 'unknown' in c ? { shown: plain(target.value), path: null } : judgePath(c.path, c.pattern, ctx);
    if (t === null || seen.has(t.path ?? t.shown)) continue;
    seen.add(t.path ?? t.shown);
    real.push(t);
  }
  return { real };
}

function locate(target: WordToken, value: string, ctx: Ctx): Candidate[] | { unresolvable: string } {
  if (misplacedMktemp(value, ctx.tmpdirs)) return { unresolvable: `a path built by prefixing a mktemp result (${plain(target.value)})` };
  let w: Word = { ...target, value, dynamic: false };
  let pattern: string | null = null;
  if (target.glob) {
    const split = splitWindowsPattern(value, /[*?[]/);
    if (split === null) return { unresolvable: `a wildcard in a folder name (${plain(target.value)})` };
    pattern = split.pattern;
    w = { ...w, value: split.dir };
  }
  const at = (cwd: string | null) => toWindowsPath(w, cwd, ctx.home, ctx.tmpdirs[0]);
  const resolved = at(null);
  if (resolved.unknown) return [{ unknown: true }];
  if (resolved.path) return [{ path: resolved.path, pattern }];
  if (ctx.cwds === null) return { unresolvable: resolved.unresolvable! };
  return ctx.cwds.map((cwd) => ({ path: at(cwd).path!, pattern }));
}

function misplacedMktemp(value: string, tmpdirs: string[]): boolean {
  return value.includes(MKTEMP_NAME) && !tmpdirs.some((dir) => {
    const prefix = dir.toLowerCase().replace(/[\\/]+$/, '') + '\\';
    return value.replace(/\//g, '\\').toLowerCase().startsWith(prefix);
  });
}

function cdValues(arg: WordToken | undefined, name: string, ctx: Ctx, values: Values): Values {
  if (name === 'popd' || (name === 'pushd' && !arg)) return null;
  if (!arg) return [ctx.home];
  if (values === null || values.includes('-')) return null;
  const out: string[] = [];
  for (const value of values) {
    if (misplacedMktemp(value, ctx.tmpdirs)) return null;
    const at = (cwd: string | null) => toWindowsPath({ ...arg, value }, cwd, ctx.home, ctx.tmpdirs[0]);
    const resolved = at(null);
    if (resolved.path) out.push(resolved.path);
    else if (resolved.unknown || ctx.cwds === null || (ctx.cdpath && !/^\.\.?(?:[\\/]|$)/.test(value))) return null;
    else for (const cwd of ctx.cwds) out.push(at(cwd).path!);
  }
  return union(out);
}

const isKeyword = (w: WordToken | undefined, value: string) => w !== undefined && !w.dynamic && w.value === value;

// Reads where each command's leading keywords open or close a block, which words are case patterns, which openers
// start a function body, and which commands run in a pipeline or a background list, in one pass that needs no values.
function structure(commands: Command[]): Step[] {
  const steps: Step[] = [];
  const kinds: ('case' | 'subshell')[] = [];
  let inPattern = false;
  let funcNext = false;
  let headerClose = false;
  commands.forEach((command, index) => {
    const { words, after } = command;
    if (headerClose) {
      headerClose = false;
      steps.push({ ...command, words: [], keywords: [], header: null, negated: false, pattern: false, opens: false, closes: false, maybe: false, func: null });
      return;
    }
    const keywords: string[] = [];
    let header: string | null = null;
    let negated = false;
    let pattern = false;
    let func: number | 'subshell' | null = null;
    let k = 0;
    for (;;) {
      if (inPattern) {
        if (isKeyword(words[k], 'esac')) {
          keywords.push('esac');
          if (kinds[kinds.length - 1] === 'case') kinds.pop();
          inPattern = false;
          k++;
          continue;
        }
        pattern = true;
        k = words.length;
        break;
      }
      const w = words[k];
      if (isKeyword(w, 'function') && words[k + 1] !== undefined && isKeyword(words[k + 2], '{')) { k += 2; funcNext = true; continue; }
      if (w === undefined || w.dynamic || !KEYWORDS.has(w.value)) break;
      k++;
      if (w.value === '!') { negated = true; continue; }
      keywords.push(w.value);
      if (funcNext && OPENERS.has(w.value)) { func = keywords.length - 1; funcNext = false; }
      if (w.value === 'case') {
        kinds.push('case');
        k++;
        if (isKeyword(words[k], 'in')) k++;
        inPattern = true;
      } else if (w.value === 'esac') {
        if (kinds[kinds.length - 1] === 'case') kinds.pop();
      } else if (w.value === 'for' || w.value === 'select') {
        header = words[k]?.value ?? null;
        k = words.length;
        break;
      }
    }
    const rest = pattern ? [] : words.slice(k);
    const named = (rest.length === 1 && !rest[0].dynamic && !ASSIGNMENT.test(rest[0].value)) || (rest.length === 2 && isKeyword(rest[0], 'function') && !rest[1].dynamic);
    const next = commands[index + 1];
    if (named && after === '(' && next?.words.length === 0 && next.after === ')') {
      funcNext = true;
      headerClose = true;
      steps.push({ ...command, words: [], keywords, header, negated, pattern, opens: false, closes: false, maybe: negated, func });
      return;
    }
    if (named && rest.length === 2 && after === ';') {
      funcNext = true;
      steps.push({ ...command, words: [], keywords, header, negated, pattern, opens: false, closes: false, maybe: negated, func });
      return;
    }
    let opens = false;
    let closes = false;
    if (pattern) {
      if (after === ')') inPattern = false;
    } else if (after === '(') {
      opens = true;
      kinds.push('subshell');
      if (funcNext && func === null && !rest.length) { func = 'subshell'; funcNext = false; }
    } else if (after === ')' && kinds[kinds.length - 1] === 'subshell') {
      closes = true;
      kinds.pop();
    } else if (after !== null && ARM_ENDS.has(after) && kinds[kinds.length - 1] === 'case') inPattern = true;
    if (rest.length && func === null) funcNext = false;
    steps.push({ ...command, words: rest, keywords, header, negated, pattern, opens, closes, maybe: negated, func });
  });
  markMaybe(steps);
  return steps;
}

// A pipeline runs each command in its own subshell, and `a && b & c` runs the whole `a && b` list, blocks included,
// in the background; under `shopt -s lastpipe` the last command of a pipeline stays, so either value may hold.
function markMaybe(steps: Step[]): void {
  type Level = { all: number[]; current: number[]; piped: boolean };
  const levels: Level[] = [{ all: [], current: [], piped: false }];
  const mark = (indexes: number[]) => { for (const i of indexes) steps[i].maybe = true; };
  const close = (pipedAfter: boolean) => {
    if (levels.length < 2) return;
    const inner = levels.pop()!;
    if (inner.piped || pipedAfter) mark(inner.all);
    const outer = levels[levels.length - 1];
    outer.all.push(...inner.all);
    outer.current.push(...inner.all);
  };
  steps.forEach((step, i) => {
    const pipedBefore = i > 0 && !steps[i - 1].pattern && PIPES.has(steps[i - 1].after ?? '');
    const pipedAfter = !step.pattern && PIPES.has(step.after ?? '');
    if (pipedBefore || pipedAfter) step.maybe = true;
    for (const kw of step.keywords) {
      if (OPENERS.has(kw)) levels.push({ all: [], current: [], piped: pipedBefore });
      else if (CLOSERS.has(kw)) close(pipedAfter);
    }
    const level = levels[levels.length - 1];
    level.all.push(i);
    level.current.push(i);
    if (step.opens) levels.push({ all: [], current: [], piped: pipedBefore });
    else if (step.closes) close(pipedAfter);
    else if (!step.pattern && step.after !== null && LIST_ENDS.has(step.after)) {
      if (step.after === '&') mark(level.current);
      level.current = [];
    }
  });
}

// A command that sets a variable by a name built while it runs, or runs code the reader does not see, may set IFS.
function setsBuiltName(commands: Command[]): boolean {
  const built = (w: WordToken) => w.dynamic && /[$`]/.test(w.value.split('=')[0]);
  for (const { words } of commands) {
    const rest = stripPrefixes(words);
    if (!rest.length) continue;
    const name = commandName(rest[0]);
    const args = rest.slice(1);
    if (name === null || name === 'eval' || name === 'source' || name === '.') return true;
    if (NAME_SETTERS.has(name) && args.some(built)) return true;
    if (NAME_READERS.has(name)) {
      for (let k = 0; k < args.length; k++) {
        if (!args[k].dynamic && VALUE_OPTIONS.test(args[k].value)) k++;
        else if (!(!args[k].dynamic && args[k].value.startsWith('-')) && built(args[k])) return true;
      }
    }
    if (name === 'printf') {
      const v = args.findIndex((w) => !w.dynamic && w.value === '-v');
      if (v >= 0 && args[v + 1] && built(args[v + 1])) return true;
    }
  }
  return false;
}

// The names an arithmetic expression assigns, with `=`, an operator and `=`, `++` or `--`.
function arithmeticWrites(expression: string): string[] {
  const writes = /(?:\b([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*(?:[+\-]{2}|(?:<<|>>|[+\-*/%&^|])?=(?!=))|(?:\+\+|--)\s*([A-Za-z_]\w*))/g;
  return [...expression.matchAll(writes)].map((match) => match[1] ?? match[2]);
}

function unsupportedWrites(commands: Command[], arithmetic: string[]): { names: Set<string>; changesMktemp: boolean } {
  const names = new Set<string>();
  let changesMktemp = false;
  const add = (value: string) => {
    const name = /^([A-Za-z_]\w*)(?:\[.*\])?$/.exec(value)?.[1];
    if (name !== undefined) names.add(name);
  };
  const addArithmetic = (expression: string) => { for (const name of arithmeticWrites(expression)) names.add(name); };
  const compoundAssignment = /^([A-Za-z_]\w*)(?:\[[^\]]*\]\+?|\+)=/;
  for (const expression of arithmetic) addArithmetic(expression);
  for (const { words } of commands) {
    for (const { value } of words) {
      // `exec {T}>file` stores a descriptor number, `${T:=x}` and `${T=x}` a default; a subscript is arithmetic.
      const descriptor = /^\{([A-Za-z_]\w*)\}$/.exec(value);
      if (descriptor) names.add(descriptor[1]);
      for (const m of value.matchAll(/\$\{([A-Za-z_]\w*):?=/g)) names.add(m[1]);
      for (const m of value.matchAll(/\[([^\]]*)\]/g)) addArithmetic(m[1]);
    }
    const command = stripPrefixes(words);
    for (const word of command) {
      const changed = compoundAssignment.exec(word.value);
      if (changed) names.add(changed[1]);
      else if (!ASSIGNMENT.test(word.value)) break;
    }
    const [head, ...rest] = command;
    if (!head) continue;
    const name = commandName(head);
    const args = rest.map((w) => plain(w.value));
    if (name === 'let') {
      args.forEach(addArithmetic);
    } else if (name === 'getopts') {
      add(args[1] ?? '');
    } else if (name === 'wait') {
      args.forEach((arg, k) => { if (/^-[a-z]*p$/.test(arg)) add(args[k + 1] ?? ''); });
    } else if (name === 'coproc') {
      add(args[0] ?? '');
      add('COPROC');
    } else if (name !== null && NAME_READERS.has(name)) {
      const valueOptions = name === 'read' ? 'adinNptu' : 'cCnOsu';
      let i = 0;
      let array = false;
      while (i < args.length && args[i].startsWith('-')) {
        const option = args[i++];
        if (option === '--') break;
        const takingValue = [...option.slice(1)].findIndex((flag) => valueOptions.includes(flag));
        if (takingValue < 0) continue;
        const value = option.slice(takingValue + 2) || args[i++] || '';
        if (name === 'read' && option[takingValue + 1] === 'a') {
          array = true;
          add(value);
        }
      }
      if (!array && i >= args.length) add(name === 'read' ? 'REPLY' : 'MAPFILE');
      else args.slice(i).forEach(add);
    } else if (name === 'printf') {
      if (args[0] === '-v') add(args[1] ?? '');
      else if (args[0]?.startsWith('-v')) add(args[0].slice(2));
    } else if (name !== null && (DECLARERS.has(name) || name === 'unset')) {
      let i = 0;
      let nameref = false;
      let functions = false;
      while (i < args.length && /^[+-][A-Za-z]+$/.test(args[i])) {
        const flag = args[i++];
        if (flag.startsWith('-') && flag.includes('n')) nameref = true;
        if (flag.startsWith('-') && /[fF]/.test(flag)) functions = true;
      }
      if (args[i] === '--') i++;
      for (const arg of args.slice(i)) {
        if (functions) {
          if ((name === 'export' || name === 'unset') && arg === 'mktemp') changesMktemp = true;
          continue;
        }
        const changed = compoundAssignment.exec(arg);
        if (changed && DECLARERS.has(name)) names.add(changed[1]);
        const equal = arg.indexOf('=');
        if (equal === -1) {
          add(arg);
          // A nameref with no target yet can be pointed at TMPDIR by a later assignment.
          if (nameref && (name === 'declare' || name === 'typeset' || name === 'local')) changesMktemp = true;
        } else if (nameref && (name === 'declare' || name === 'typeset' || name === 'local')) {
          add(arg.slice(0, equal));
          const target = arg.slice(equal + 1);
          add(target);
          if (/[$`]/.test(target)) changesMktemp = true;
        }
      }
    }
  }
  return { names, changesMktemp };
}

// The steps from a loop's opener to its `done`: the commands each pass of the loop may run.
function loopBody(steps: Step[], i: number, j: number): Step[] {
  const body: Step[] = [];
  let depth = 0;
  for (let s = i; s < steps.length; s++) {
    const keywords = steps[s].keywords;
    for (let k = s === i ? j : 0; k < keywords.length; k++) {
      if (LOOPS.has(keywords[k])) depth++;
      else if (keywords[k] === 'done' && --depth === 0) return body;
    }
    body.push(steps[s]);
  }
  return body;
}

// An arithmetic assignment stores a number, and every number names a file the same way '0' does; one that fails
// (`((T=/c/x))` is a syntax error) leaves the value as it was.
const ARITHMETIC_VALUE = '0';

const sameValues = (a: Values | undefined, b: Values | undefined) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export function readBash(command: string, { cwd, home, tmpdirs, env, probe, skipped, noMktemp }: ReadCtx): ReadResult {
  const out = emptyRead();
  if (!/\b(?:rm|rmdir|xargs)\b/.test(command) && !SHELL_WORDS.test(command)) return out;
  const arithmetic: string[] = [];
  const commands = splitCommands(tokenize(stripHeredocs(command), arithmetic));
  const vars: Vars = new Map(KNOWN_ENV.filter((n) => env[n]).map((n): [string, Values] => [n, [env[n] as string]]));
  const ctx: Ctx = { cwds: cwd === null ? null : [cwd], home, tmpdirs, probe, skipped, vars, ifs: /\bIFS\b/.test(command.replace(/['"\\]/g, '')) || setsBuiltName(commands), cdpath: Boolean(env.CDPATH) || /\bCDPATH\b/.test(command) };
  const writes = unsupportedWrites(commands, arithmetic);
  const mktemp = noMktemp || writes.changesMktemp ? null : mktempDir(command, commands, env, home, tmpdirs);
  ctx.vars.set('PWD', ctx.cwds);
  const frames: Frame[] = [];
  let element: Element = { before: new Map(), broken: false };
  const snapshot = (): State => ({ vars: new Map(ctx.vars), cwds: ctx.cwds });
  const restore = (state: State) => { ctx.vars = new Map(state.vars); ctx.cwds = state.cwds; };
  const valueOf = (name: string): Values => (ctx.vars.has(name) ? ctx.vars.get(name)! : ['']);
  const inFunction = () => frames.some((f) => f.fn);
  const note = (key: string, had: boolean, values: Values) => {
    const b = element.before.get(key);
    if (!b) element.before.set(key, { had, values: had ? values : [] });
    else if (had) b.values = b.values?.length === 0 ? values : union(b.values, values);
  };
  // A cd may fail and leave the folder as it was; an unset name that a && line set outside any block keeps its new
  // value, because logged commands such as `cd X && S=<temp>; rm -rf "$S/x"` rely on it.
  const settle = (broken: boolean) => {
    const inBlock = frames.some((f) => f.kind !== 'subshell');
    for (const [key, b] of element.before) {
      if (key === CWD) ctx.cwds = union(b.values, ctx.cwds);
      else if (b.had) ctx.vars.set(key, union(b.values, valueOf(key)));
      else if (inBlock || broken) ctx.vars.set(key, union([''], b.values, valueOf(key)));
      else ctx.vars.set(key, b.values?.length === 0 ? valueOf(key) : union(b.values, valueOf(key)));
    }
    element.before.clear();
  };
  const setVar = (name: string, next: Values, mode: Mode) => {
    if (mode === 'maybe') { ctx.vars.set(name, union(valueOf(name), next)); return; }
    if (mode === 'and') note(name, ctx.vars.has(name), ctx.vars.get(name) ?? null);
    ctx.vars.set(name, next);
  };
  const withoutOverwrittenMktemp = (name: string, values: Values): Values =>
    writes.names.has(name) && values?.some((v) => v.includes(MKTEMP_NAME)) ? null : values;
  const setCwds = (next: Values, mode: Mode, hasFolderOperand: boolean) => {
    const pwd = withoutOverwrittenMktemp('PWD', next);
    if (mode === 'maybe') {
      ctx.cwds = union(ctx.cwds, next);
      ctx.vars.set('PWD', union(valueOf('PWD'), pwd));
      return;
    }
    const succeeds = mode === 'plain' && hasFolderOperand && next?.every((p) => !p.includes(MKTEMP_NAME) && (probe.isFolder ? probe.isFolder(p) : probe.exists(p)));
    if (!succeeds) {
      note(CWD, true, ctx.cwds);
      note('PWD', ctx.vars.has('PWD'), ctx.vars.get('PWD') ?? null);
    }
    ctx.cwds = next;
    ctx.vars.set('PWD', pwd);
  };
  const mktempAssignment = (w: WordToken, name: string) => mktempValue(w, w.value.slice(name.length + 1), writes.names.has(name) ? null : mktemp);
  const assignment = (w: WordToken, name: string, made: Values | undefined): Values =>
    w.dynamic && inFunction() ? null : withoutOverwrittenMktemp(name, assignValues(w, ctx.vars, home, made));
  // A failed mktemp still assigns, an empty value. Alone in its command it sets the exit status, so what follows it by
  // && sees the new name only; elsewhere the status is another command's.
  const assignAll = (assigned: WordToken[], mode: Mode, alone: boolean) => {
    for (const w of assigned) {
      if (!ASSIGNMENT.test(w.value)) continue;
      const name = ASSIGNMENT.exec(w.value)![1];
      const made = mktempAssignment(w, name);
      const values = assignment(w, name, made);
      if (made == null) { setVar(name, values, mode); continue; }
      if (!alone || mode === 'maybe') { setVar(name, union([''], values), mode); continue; }
      setVar(name, values, mode);
      const b = element.before.get(name);
      if (b) b.values = union(b.values, ['']);
      else element.before.set(name, { had: true, values: [''] });
    }
  };
  const single = (values: Values) => (values?.length === 1 ? values[0] : null);
  const deny = (why: string): ReadResult => ({ ...out, deny: denyReason('bash', why) });
  const open = (frame: Frame) => {
    frames.push(frame);
    element = { before: new Map(), broken: false };
  };
  const opened = (mode: Mode, fn: boolean): Opened => ({ outer: element, start: snapshot(), mode, fn });
  // Every value a pass may start with: the one before the loop, or one a pass set. A value that reads a name the body
  // changes differs from pass to pass, so it cannot be counted.
  const loopEntry = (body: Step[]): State => {
    const changed = new Set<string>();
    const found: [string, WordToken][] = [];
    const cds: { arg: WordToken | undefined; name: string }[] = [];
    const headers: string[] = [];
    const counted: string[] = [];
    // A ( ) subshell's changes never reach the next pass, so they are not counted; an arithmetic command's are.
    let depth = 0;
    for (const step of body) {
      const inside = depth > 0;
      if (step.header !== null && !inside) {
        changed.add(step.header);
        headers.push(step.header);
      }
      if (step.arith !== undefined && !inside) counted.push(...arithmeticWrites(step.arith));
      if (step.opens) depth++;
      else if (step.closes && depth > 0) depth--;
      if (step.pattern || inside) continue;
      const rest = stripPrefixes(step.words);
      const assigned = !rest.length ? step.words : DECLARERS.has(commandName(rest[0]) ?? '') ? rest.slice(1) : [];
      for (const w of assigned) if (ASSIGNMENT.test(w.value)) found.push([ASSIGNMENT.exec(w.value)![1], w]);
      const name = rest.length ? commandName(rest[0]) : null;
      if (name === 'cd' || name === 'pushd' || name === 'popd') cds.push({ arg: rest[1], name });
    }
    for (const name of [...counted, ...found.map(([name]) => name)]) changed.add(name);
    if (cds.length) changed.add('PWD');
    const reads = (w: WordToken) => w.dynamic && [...w.value.matchAll(REFERENCE)].some((m) => changed.has(m[2] ?? m[4]));
    const collected = new Map<string, Values[]>();
    const add = (name: string, values: Values) => collected.set(name, [...(collected.get(name) ?? []), values]);
    for (const name of headers) add(name, null);
    for (const name of counted) add(name, [ARITHMETIC_VALUE]);
    for (const [name, w] of found) {
      const made = mktempAssignment(w, name);
      const values = reads(w) ? null : assignment(w, name, made);
      add(name, made != null ? union([''], values) : values);
    }
    const folders: Values[] = cds.map(({ arg, name }) => {
      if (name === 'popd' || (name === 'pushd' && !arg)) return null;
      if (!arg) return [home];
      if (reads(arg) || (arg.dynamic && inFunction())) return null;
      const values = expandAll(arg, ctx.vars, ctx.ifs);
      if (values === null || values.some((v) => v === '-' || misplacedMktemp(v, tmpdirs))) return null;
      const paths = values.map((value) => toWindowsPath({ ...arg, value }, null, home, tmpdirs[0]).path);
      return paths.every((p) => p !== undefined) ? union(paths as string[]) : null;
    });
    for (const f of folders) add('PWD', withoutOverwrittenMktemp('PWD', f));
    const entry = snapshot();
    for (const [name, values] of collected) entry.vars.set(name, union(ctx.vars.has(name) ? ctx.vars.get(name)! : [''], ...values));
    if (cds.length) entry.cwds = union(ctx.cwds, ...folders);
    return entry;
  };
  const close = (frame: Frame) => {
    settle(false);
    frames.pop();
    const now = snapshot();
    if (frame.kind === 'subshell') restore(frame.start);
    else if (frame.kind === 'if') restore(merge([...frame.ends, now, ...(frame.hasElse ? [] : [frame.pre ?? now])]));
    else if (frame.kind === 'case') restore(merge([...frame.ends, now, frame.start]));
    else if (frame.kind === 'loop') restore(merge([frame.entry, now]));
    element = frame.outer;
    if (frame.kind === 'subshell') {
      for (const name of frame.writes) setVar(name, union(valueOf(name), [ARITHMETIC_VALUE]), frame.mode);
      return;
    }
    if (frame.fn || frame.mode === 'maybe') restore(merge([frame.start, snapshot()]));
    if (frame.mode === 'and') {
      for (const name of new Set([...frame.start.vars.keys(), ...ctx.vars.keys()])) {
        if (frame.start.vars.has(name) !== ctx.vars.has(name) || !sameValues(frame.start.vars.get(name), ctx.vars.get(name))) {
          // A block after && may not run at all, so a name it gave a first value may still be empty.
          note(name, true, frame.start.vars.has(name) ? frame.start.vars.get(name)! : ['']);
        }
      }
      if (!sameValues(frame.start.cwds, ctx.cwds)) note(CWD, true, frame.start.cwds);
    }
  };
  const steps = structure(commands);
  let next: Mode = 'plain';
  let piped = false;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const { words, after, here } = step;
    const fresh = (): Mode => (step.maybe ? 'maybe' : 'plain');
    let mode: Mode = step.maybe ? 'maybe' : next;
    step.keywords.forEach((kw, j) => {
      const top = frames[frames.length - 1];
      const fn = step.func === j;
      if (kw === 'if') open({ ...opened(mode, fn), kind: 'if', pre: null, ends: [], hasElse: false });
      else if (kw === 'case') open({ ...opened(mode, fn), kind: 'case', ends: [] });
      else if (kw === '{') open({ ...opened(mode, fn), kind: 'group' });
      else if (LOOPS.has(kw)) {
        const frame = opened(mode, fn);
        const entry = loopEntry(loopBody(steps, i, j));
        open({ ...frame, kind: 'loop', entry });
        restore(entry);
      } else if (kw === 'then' || kw === 'elif' || kw === 'else' || kw === 'do') {
        settle(false);
        if (top?.kind === 'if' && kw === 'then') top.pre = top.pre === null ? snapshot() : merge([top.pre, snapshot()]);
        else if (top?.kind === 'if' && kw !== 'do') {
          top.ends.push(snapshot());
          restore(top.pre ?? snapshot());
          if (kw === 'else') top.hasElse = true;
        }
      } else if (CLOSERS.has(kw)) {
        const kind = kw === 'fi' ? 'if' : kw === 'esac' ? 'case' : kw === '}' ? 'group' : 'loop';
        if (top?.kind !== kind) return;
        close(top);
        mode = step.maybe ? 'maybe' : top.mode;
        return;
      } else return;
      mode = fresh();
    });
    if (step.header !== null) ctx.vars.set(step.header, null);
    const rest = stripPrefixes(words);
    if (!rest.length) {
      assignAll(words, mode, words.length === 1);
    } else {
      const name = commandName(rest[0]);
      if (name !== null && DECLARERS.has(name)) {
        assignAll(rest.slice(1), mode, false);
      } else if (name === 'cd' || name === 'pushd' || name === 'popd') {
        const arg = rest[1];
        const values = arg && !(arg.dynamic && inFunction()) ? expandAll(arg, ctx.vars, ctx.ifs) : null;
        const hasFolderOperand = rest.length === 2 && !arg.glob && !arg.brace &&
          values?.every((v) => v !== '' && !v.startsWith('-') && !v.includes(MKTEMP_NAME)) === true;
        setCwds(cdValues(arg, name, ctx, values), mode, hasFolderOperand);
      } else if (name === 'xargs') {
        if (rest.slice(1).some((t) => { const n = commandName(t); return n === 'rm' || n === 'rmdir'; })) return deny('xargs feeding rm');
        if (rest.slice(1).some((t) => SHELLS.has(commandName(t) ?? '')) && DELETE_WORDS.test(rest.slice(1).map((t) => plain(t.value)).join(' '))) return deny('xargs feeding a shell that deletes');
      } else if (name !== null && SHELLS.has(name)) {
        // A shell reads < and > in the placeholder as redirections, and cmd expands %CD% before it does.
        // The inner script is read alone, so it cannot see this command change TMPDIR or PATH or define mktemp.
        const unmade = (v: string | null) => (v?.includes(MKTEMP_NAME) ? null : v);
        const args = rest.slice(1).map((t) => (t.brace ? null : unmade(single(expandAll(t, ctx.vars, ctx.ifs)))));
        const shellCwd = ctx.cwds?.some((c) => c.includes(MKTEMP_NAME)) ? null : single(ctx.cwds);
        out.shells.push({ name, args: NATIVE_SHELLS.has(name) ? args.map((a) => nativeArg(a, tmpdirs[0])) : args, cwd: shellCwd, raw: rest.map((t) => plain(t.value)).join(' '), ...(piped || here ? { piped: true } : {}), ...(mktemp === null ? { noMktemp: true } : {}) });
      } else if (name === 'rm' || name === 'rmdir') {
        let options = true;
        for (const t of rest.slice(1)) {
          if (options && !t.dynamic && t.value === '--') { options = false; continue; }
          if (options && !t.dynamic && t.value.length > 1 && t.value.startsWith('-')) continue;
          const c = classify(t, ctx);
          if (c.unresolvable) return deny(c.unresolvable);
          out.targets.push(...c.real);
        }
      }
    }
    piped = !step.pattern && (after === '|' || after === '|&' || (piped && !words.length && after === '('));
    if (step.pattern || after === null) { next = 'plain'; continue; }
    if (after === '&&') { next = element.broken ? 'maybe' : 'and'; continue; }
    if (after === '||') { settle(true); element.broken = true; next = 'maybe'; continue; }
    if (PIPES.has(after)) { next = element.broken ? 'maybe' : 'and'; continue; }
    if (after === '(') {
      if (step.opens) {
        open({ ...opened(mode, step.func === 'subshell'), kind: 'subshell', writes: step.arith !== undefined ? arithmeticWrites(step.arith) : [] });
        next = 'plain';
      }
      continue;
    }
    const top = frames[frames.length - 1];
    if (after === ')') {
      if (step.closes && top?.kind === 'subshell') close(top);
      continue;
    }
    settle(false);
    element.broken = false;
    next = 'plain';
    if (ARM_ENDS.has(after) && top?.kind === 'case') {
      top.ends.push(snapshot());
      restore(after === ';;' ? top.start : merge([top.start, snapshot()]));
    }
  }
  return out;
}

export function decide({ command, env = {}, ...rest }: DecideInput): RmDecision | null {
  return decisionOf(readBash(command, { ...rest, env }));
}
