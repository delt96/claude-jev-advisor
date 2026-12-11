import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { agentLogPath, candidateKind, createsTarget, gatherFacts, namesTarget, readSessionLog, realFactProbe, walkShell, type CallKind, type FactProbe, type TargetFacts, type ToolCall } from '../src/rm/facts.js';

const PROJECT = 'C:\\workspace\\app';
const START = Date.parse('2026-10-03T01:00:00.000Z');
const bash = (command: string, cwd: string | null = PROJECT): ToolCall => ({ tool: 'Bash', file: null, text: command, kind: 'shell', cwd });
const write = (file: string, text = 'x', kind: CallKind = 'create'): ToolCall => ({ tool: 'Write', file, text, kind, cwd: PROJECT });

function useTool(name: string, input: object, extra: object = {}, id = 't') {
  return { type: 'assistant', isSidechain: false, cwd: PROJECT, timestamp: '2026-10-03T01:05:00.000Z', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id, name, input }] }, ...extra };
}

function toolResult(id: string, result: unknown) {
  return { type: 'user', timestamp: '2026-10-03T01:05:01.000Z', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }] }, toolUseResult: result };
}

test('the session log has the first timestamp and the main-chain calls that touch files, with what each did and where it ran', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cja-facts-')), 's.jsonl');
  const rows = [
    { type: 'last-prompt' },
    { type: 'user', timestamp: '2026-10-03T01:00:00.000Z', origin: { kind: 'human' }, message: { content: 'try it' } },
    useTool('Write', { file_path: 'C:\\workspace\\app\\probe.txt', content: 'hello' }, {}, 'w1'),
    toolResult('w1', { type: 'create' }),
    useTool('Edit', { file_path: 'C:/workspace/app/a.ts', old_string: 'a', new_string: 'b' }, {}, 'e1'),
    useTool('MultiEdit', { file_path: 'C:/workspace/app/b.ts', edits: [{ new_string: 'one' }, { new_string: 'two' }] }, {}, 'm1'),
    useTool('Bash', { command: 'echo hi > out.json', description: 'Write output' }, { cwd: 'C:\\workspace\\app\\docs' }, 'b1'),
    useTool('Read', { file_path: 'C:/workspace/app/c.ts' }, {}, 'r1'),
    useTool('Write', { file_path: 'C:/workspace/app/notes.md', content: 'n' }, {}, 'w2'),
    toolResult('w2', { type: 'update' }),
    useTool('Write', { file_path: 'C:/workspace/app/old.md', content: 'o' }, {}, 'w3'),
    toolResult('w3', 'Error: File has not been read yet. Read it first before writing to it.'),
    useTool('Write', { file_path: 'C:/workspace/app/pending.md', content: 'p' }, {}, 'w4'),
    useTool('Bash', { command: 'ls' }, { cwd: 42 }, 'b3'),
    useTool('Glob', { pattern: '*.ts' }, {}, 'g1'),
    useTool('Bash', { command: 'echo sub > sub.txt' }, { isSidechain: true }, 'b2'),
  ];
  fs.writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join('\n')}\nbroken line\n`);
  assert.deepEqual(readSessionLog(file), {
    startedAt: START,
    calls: [
      { tool: 'Write', file: 'C:\\workspace\\app\\probe.txt', text: 'hello', kind: 'create', cwd: PROJECT },
      { tool: 'Edit', file: 'C:/workspace/app/a.ts', text: 'b', kind: 'change', cwd: PROJECT },
      { tool: 'MultiEdit', file: 'C:/workspace/app/b.ts', text: 'one\ntwo', kind: 'change', cwd: PROJECT },
      { tool: 'Bash', file: null, text: 'echo hi > out.json', kind: 'shell', cwd: 'C:\\workspace\\app\\docs' },
      { tool: 'Read', file: 'C:/workspace/app/c.ts', text: '', kind: 'read', cwd: PROJECT },
      { tool: 'Write', file: 'C:/workspace/app/notes.md', text: 'n', kind: 'change', cwd: PROJECT },
      { tool: 'Write', file: 'C:/workspace/app/old.md', text: 'o', kind: 'change', cwd: PROJECT },
      { tool: 'Write', file: 'C:/workspace/app/pending.md', text: 'p', kind: 'change', cwd: PROJECT },
      { tool: 'Bash', file: null, text: 'ls', kind: 'shell', cwd: null },
    ],
  });
  assert.equal(readSessionLog(file, { maxBytes: 100 }), null);
  assert.equal(readSessionLog(path.join(os.tmpdir(), 'no-such-cja.jsonl')), null);
});

test('a call names the target by its full path in any spelling, or relative to the folder the call ran in', () => {
  const target = 'C:\\workspace\\app\\probe.txt';
  assert.equal(namesTarget(write('C:/workspace/app/probe.txt'), target, false), true);
  assert.equal(namesTarget(write('C:\\workspace\\app\\probe.txt.bak'), target, false), false);
  assert.equal(namesTarget(bash('cat /c/workspace/app/probe.txt', null), target, false), true);
  assert.equal(namesTarget(bash('echo hi > probe.txt && cat probe.txt'), target, false), true);
  assert.equal(namesTarget(bash('echo hi > ./probe.txt'), target, false), true);
  assert.equal(namesTarget(bash('echo hi > "probe.txt"'), target, false), true);
  assert.equal(namesTarget(bash('echo hi > other/probe.txt'), target, false), false);
  assert.equal(namesTarget(bash('echo hi > my-probe.txt'), target, false), false);
  assert.equal(namesTarget(bash('echo hi > probe.txt', 'C:\\elsewhere'), target, false), false);
  assert.equal(namesTarget(bash('echo hi > probe.txt', null), target, false), false);
});

test('a relative name made in one folder is not a file of the same name in the folder the rm runs in later', () => {
  const made = bash('echo hi > notes.md', 'C:\\proj');
  assert.equal(namesTarget(made, 'C:\\proj\\docs\\notes.md', false), false);
  assert.equal(createsTarget(made, 'C:\\proj\\docs\\notes.md'), false);
  assert.equal(gatherFacts('C:\\proj\\docs\\notes.md', { startedAt: START, calls: [made] }, fakeProbe(), 50)?.existedBefore, true);
  assert.equal(namesTarget(made, 'C:\\proj\\notes.md', false), true);
  assert.equal(createsTarget(made, 'C:\\proj\\notes.md'), true);
  assert.equal(createsTarget(bash('cd docs && echo hi > ../notes.md', 'C:\\proj'), 'C:\\proj\\notes.md'), false);
});

test('a delete command, in any spelling, is no sign of making the target', () => {
  const target = 'C:\\workspace\\app\\probe.txt';
  for (const command of [
    'rm -f probe.txt',
    'ls && rm probe.txt',
    '/usr/bin/rm -f probe.txt',
    'rm.exe -f probe.txt',
    '"rm" -f probe.txt',
    '\\rm -f probe.txt',
    "'rm' probe.txt",
    'C:/msys64/usr/bin/rm.exe probe.txt',
    'echo done;/bin/rm probe.txt',
    'cmd /c del probe.txt',
    "xargs -0 echo; r''m -f probe.txt",
  ]) {
    assert.equal(namesTarget(bash(command), target, false), false, command);
  }
  for (const command of ['Remove-Item probe.txt', 'ri probe.txt', 'del probe.txt']) {
    assert.equal(namesTarget({ tool: 'PowerShell', file: null, text: command, kind: 'shell', cwd: PROJECT }, target, false), false, command);
  }
});

test('writing a file inside a folder names the folder', () => {
  const folder = 'C:\\workspace\\app\\tmp-check';
  assert.equal(namesTarget(write('C:/workspace/app/tmp-check/a.json'), folder, true), true);
  assert.equal(namesTarget(write('C:/workspace/app/tmp-check/a.json'), folder, false), false);
  assert.equal(namesTarget(bash('mkdir tmp-check && node fetch.mjs --out tmp-check'), folder, true), true);
});

function fakeProbe(over: Partial<FactProbe> = {}): FactProbe {
  return {
    info: () => ({ folder: false, bornAt: START + 1000 }),
    list: () => ({ entries: [], more: false, repo: false }),
    tracked: () => false,
    ignored: () => false,
    ...over,
  };
}

const facts = (over: Partial<TargetFacts> = {}): TargetFacts => ({
  path: 'C:\\workspace\\app\\probe.txt',
  folder: false,
  bornAt: START + 1000,
  listing: null,
  tracked: false,
  ignored: false,
  existedBefore: false,
  createdBy: [bash('echo hi > probe.txt')],
  ...over,
});

test('gathered facts keep the first call that names the target and the last two, and ask git only what applies', () => {
  const session = { startedAt: START, calls: [bash('echo 1 > probe.txt'), bash('echo 2 > probe.txt'), bash('ls'), bash('echo 3 > probe.txt'), bash('echo 4 >> probe.txt')] };
  const asked: string[] = [];
  const probe = fakeProbe({ ignored: (p) => (asked.push(p), true) });
  const f = gatherFacts('C:\\workspace\\app\\probe.txt', session, probe, 50);
  assert.deepEqual(f?.createdBy.map((c) => c.text), ['echo 1 > probe.txt', 'echo 3 > probe.txt', 'echo 4 >> probe.txt']);
  assert.equal(f?.ignored, false);
  assert.equal(f?.existedBefore, false);
  assert.deepEqual(asked, []);
  assert.equal(gatherFacts('C:\\gone', session, fakeProbe({ info: () => null }), 50), null);
});

test('a shell command creates the target by a redirect, touch, mkdir, curl -o or cp', () => {
  const file = 'C:\\workspace\\app\\probe.txt';
  const folder = 'C:\\workspace\\app\\tmp-check';
  for (const [command, target, expected] of [
    ['echo hi > probe.txt', file, true],
    ['echo hi >probe.txt && cat probe.txt', file, true],
    ['node export.mjs > "./probe.txt"', file, true],
    ['node export.mjs 2> /c/workspace/app/probe.txt', file, true],
    ['npm test &> probe.txt', file, true],
    ['cat <<EOF > probe.txt\nhello > other.txt\nEOF', file, true],
    ['touch probe.txt', file, true],
    ['FOO=1 /usr/bin/touch.exe probe.txt', file, true],
    ['curl -s -o probe.txt https://example.com', file, true],
    ['mkdir tmp-check && node fetch.mjs', folder, true],
    ['cd sub && echo hi > C:/workspace/app/probe.txt', file, true],
    ['echo hi > probe.txt # first try', file, true],
    ['node fetch.mjs --out tmp-check', folder, false],
    ['echo more >> probe.txt', file, false],
    ['echo hi >| probe.txt', file, false],
    ['npm test > out.log 2>&1 && cat probe.txt', file, false],
    ['cat probe.txt', file, false],
    ["sed -i 's/a/b/' probe.txt", file, false],
    ['echo hi > other/probe.txt', file, false],
    ['echo hi > my-probe.txt', file, false],
    ['mv notes.md probe.txt', file, false],
    ["mkdir -p backup\nsed -i 's/old/new/' probe.txt", file, false],
    ["touch .done\nsed -i 's/old/new/' probe.txt", file, false],
    ["# touch up wording\nsed -i 's/old/new/' probe.txt", file, false],
    ["# old.txt -> probe.txt\nsed -i 's/x/y/' probe.txt", file, false],
    ["sed -i 's/x/y/' probe.txt  # copy a > probe.txt", file, false],
    ["sed -i 's/x/y/' probe.txt # done; touch probe.txt", file, false],
    ["sed -i 's/x/y/' src/apple-touch-icon.svg probe.txt", file, false],
    ["perl -pi -e 's/a/b/' scripts/mkdir.js probe.txt", file, false],
    ['echo "save it with > probe.txt"', file, false],
    ['git commit -m "redirect > probe.txt"', file, false],
    ['cat <<EOF > other.txt\nhello > probe.txt\nEOF', file, false],
    ['ls -o probe.txt', file, false],
    ['unzip -o probe.txt', file, false],
    ['python -O probe.txt', file, false],
    ['cd docs && echo hi > probe.txt', file, false],
  ] as const) {
    assert.equal(createsTarget(bash(command), target), expected, command);
  }
  assert.equal(createsTarget(write(file), file), true);
  assert.equal(createsTarget(write(file, 'x', 'change'), file), false);
  assert.equal(createsTarget({ tool: 'Read', file, text: '', kind: 'read', cwd: PROJECT }, file), false);
});

test('a target counts as made in this session only when the first call naming it visibly created it', () => {
  const target = 'C:\\workspace\\app\\probe.txt';
  const edit: ToolCall = { tool: 'Edit', file: target, text: 'b', kind: 'change', cwd: PROJECT };
  const read: ToolCall = { tool: 'Read', file: target, text: '', kind: 'read', cwd: PROJECT };
  const existed = (calls: ToolCall[]) => gatherFacts(target, { startedAt: START, calls }, fakeProbe(), 50)?.existedBefore;
  assert.equal(existed([write(target), edit]), false);
  assert.equal(existed([bash('echo hi > probe.txt'), edit]), false);
  assert.equal(existed([edit]), true);
  assert.equal(existed([read, write(target)]), true);
  assert.equal(existed([write(target, 'x', 'change')]), true);
  assert.equal(existed([bash('cat probe.txt'), read, edit]), true);
  assert.equal(existed([bash("sed -i 's/a/b/' probe.txt")]), true);
  assert.equal(existed([]), true);
  assert.equal(candidateKind(facts({ existedBefore: true }), START), null);
});

test('a session test file must be untracked, named by a call of this session and made after it started', () => {
  assert.equal(candidateKind(facts(), START), 'session');
  assert.equal(candidateKind(facts({ tracked: true }), START), null);
  assert.equal(candidateKind(facts({ createdBy: [] }), START), null);
  assert.equal(candidateKind(facts({ bornAt: START - 1 }), START), null);
});

test('a session folder also needs every file inside made in the session, and no more files than the limit', () => {
  const folder = (entries: number[], more = false) => facts({ folder: true, listing: { entries: entries.map((t, i) => ({ name: `f${i}`, bornAt: t })), more, repo: false } });
  assert.equal(candidateKind(folder([START + 5, START + 9]), START), 'session');
  assert.equal(candidateKind(folder([START + 5, START - 9]), START), null);
  assert.equal(candidateKind(folder([START + 5], true), START), null);
  assert.equal(candidateKind(facts({ folder: true, listing: null }), START), null);
});

test('a folder git ignores is the other candidate, whatever its age; a single ignored file is not', () => {
  assert.equal(candidateKind(facts({ folder: true, ignored: true, createdBy: [], bornAt: 0, listing: { entries: [], more: true, repo: false } }), START), 'ignored');
  assert.equal(candidateKind(facts({ folder: true, ignored: true, createdBy: [], bornAt: 0, listing: { entries: [], more: false, repo: true } }), START), null);
  assert.equal(candidateKind(facts({ folder: false, ignored: true, existedBefore: true }), START), null);
});

test('the real probe reads git, birth times and listings', { skip: process.platform !== 'win32' && 'the rm helper runs on Windows only' }, () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cja-facts-git-'));
  const git = (...args: string[]) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git('init', '-q');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'cache/\nnested/\n');
  fs.writeFileSync(path.join(repo, 'Kept.txt'), 'k');
  git('add', '.gitignore', 'Kept.txt');
  fs.writeFileSync(path.join(repo, 'probe.txt'), 'p');
  fs.mkdirSync(path.join(repo, 'cache', 'deep'), { recursive: true });
  for (const name of ['a', 'b', 'deep/c']) fs.writeFileSync(path.join(repo, 'cache', name), name);
  assert.equal(realFactProbe.tracked(path.join(repo, 'Kept.txt')), true);
  assert.equal(realFactProbe.tracked(path.join(repo, 'KEPT.TXT')), true);
  assert.equal(realFactProbe.tracked(path.join(repo, 'probe.txt')), false);
  assert.equal(realFactProbe.ignored(path.join(repo, 'cache')), true);
  assert.equal(realFactProbe.ignored(path.join(repo, 'probe.txt')), false);
  const info = realFactProbe.info(path.join(repo, 'probe.txt'));
  assert.equal(info?.folder, false);
  assert.ok(Math.abs((info?.bornAt ?? 0) - Date.now()) < 60_000);
  assert.deepEqual(realFactProbe.list(path.join(repo, 'cache'), 50)?.entries.map((e) => e.name).sort(), ['a', 'b', 'deep/c']);
  assert.equal(realFactProbe.list(path.join(repo, 'cache'), 2)?.more, true);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cja-facts-nogit-'));
  fs.writeFileSync(path.join(outside, 'x.txt'), 'x');
  assert.equal(realFactProbe.tracked(path.join(outside, 'x.txt')), false);
  assert.equal(realFactProbe.tracked(path.join(outside, 'no-such-folder', 'x.txt')), true);
});

test('a repository of its own counts as tracked and never as an ignored cache', { skip: process.platform !== 'win32' && 'the rm helper runs on Windows only' }, () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cja-facts-nested-'));
  spawnSync('git', ['-C', repo, 'init', '-q']);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'nested/\n');
  const nested = path.join(repo, 'nested');
  fs.mkdirSync(nested);
  spawnSync('git', ['-C', nested, 'init', '-q']);
  assert.equal(realFactProbe.tracked(nested), true);
  assert.equal(realFactProbe.ignored(nested), false);
  assert.equal(realFactProbe.tracked(repo), true);
});

test('folders count toward the listing limit, so a tree of empty folders stops early', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cja-facts-tree-'));
  for (const name of ['a', 'b', 'c']) fs.mkdirSync(path.join(root, name));
  assert.deepEqual(realFactProbe.list(root, 2), { entries: [], more: true, repo: false });
  assert.deepEqual(realFactProbe.list(root, 3), { entries: [], more: false, repo: false });
});

test('after a cd in one call, the later calls of the same message count only by full paths', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cja-facts-cd-')), 's.jsonl');
  const call = (message: string, id: string, command: string) => ({
    type: 'assistant',
    cwd: 'C:\\proj',
    timestamp: '2026-10-03T01:05:00.000Z',
    message: { id: message, content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
  });
  const rows = [
    { type: 'user', timestamp: '2026-10-03T01:00:00.000Z', origin: { kind: 'human' }, message: { content: 'go' } },
    call('m1', 'b1', 'cd docs'),
    call('m1', 'b2', 'echo hi > notes.md'),
    call('m2', 'b3', 'echo hi > other.md'),
  ];
  fs.writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  const session = readSessionLog(file);
  assert.deepEqual(session?.calls.map((c) => c.cwd), ['C:\\proj', null, 'C:\\proj']);
  assert.equal(gatherFacts('C:\\proj\\notes.md', session!, fakeProbe(), 50)?.existedBefore, true);
});

test('a git repository or worktree inside an ignored folder keeps it from being judged as a cache', { skip: process.platform !== 'win32' && 'the rm helper runs on Windows only' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cja-facts-worktrees-'));
  fs.mkdirSync(path.join(root, 'feat'));
  fs.writeFileSync(path.join(root, 'feat', '.git'), 'gitdir: C:/somewhere/.git/worktrees/feat');
  fs.writeFileSync(path.join(root, 'feat', 'work.ts'), 'x');
  assert.equal(realFactProbe.list(root, 50)?.repo, true);
});

test('a repository right under an ignored folder is found even past the listing limit', { skip: process.platform !== 'win32' && 'the rm helper runs on Windows only' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cja-facts-deep-'));
  const cache = path.join(root, 'feat', '.angular', 'cache');
  fs.mkdirSync(cache, { recursive: true });
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(cache, `f${i}.json`), 'x');
  fs.writeFileSync(path.join(root, 'feat', '.git'), 'gitdir: C:/somewhere/.git/worktrees/feat');
  const listing = realFactProbe.list(path.join(root, 'feat'), 50);
  assert.equal(listing?.more, true);
  assert.equal(listing?.repo, true);
  const nested = path.join(root, 'outer');
  fs.mkdirSync(path.join(nested, 'a-cache'), { recursive: true });
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(nested, 'a-cache', `f${i}.json`), 'x');
  fs.mkdirSync(path.join(nested, 'z-repo', '.git'), { recursive: true });
  assert.equal(realFactProbe.list(nested, 50)?.repo, true);
});

test('a folder whose listing could not be read is never a candidate', () => {
  assert.equal(candidateKind(facts({ folder: true, ignored: true, listing: null, createdBy: [] }), START), null);
});

test('a folder made in this session that holds a repository is not a session candidate', () => {
  assert.equal(candidateKind(facts({ folder: true, listing: { entries: [], more: false, repo: true } }), START), null);
  assert.equal(candidateKind(facts({ folder: true, listing: { entries: [], more: false, repo: false } }), START), 'session');
});

test('Push-Location, Pop-Location, a cd right before a semicolon and EnterWorktree all move the later calls of a message', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cja-facts-moves-')), 's.jsonl');
  const call = (message: string, id: string, name: string, input: object) => ({
    type: 'assistant',
    cwd: 'C:\\proj',
    timestamp: '2026-10-03T01:05:00.000Z',
    message: { id: message, content: [{ type: 'tool_use', id, name, input }] },
  });
  const rows = [
    { type: 'user', timestamp: '2026-10-03T01:00:00.000Z', origin: { kind: 'human' }, message: { content: 'go' } },
    call('m1', 'p1', 'PowerShell', { command: 'Push-Location docs' }),
    call('m1', 'p2', 'PowerShell', { command: 'echo hi > notes.md' }),
    call('m2', 'p3', 'PowerShell', { command: 'Pop-Location' }),
    call('m2', 'p4', 'PowerShell', { command: 'echo hi > notes.md' }),
    call('m3', 'b1', 'Bash', { command: 'cd; ls' }),
    call('m3', 'b2', 'Bash', { command: 'echo hi > notes.md' }),
    call('m4', 'w1', 'EnterWorktree', { name: 'feat' }),
    call('m4', 'b3', 'Bash', { command: 'echo hi > notes.md' }),
    call('m5', 'b4', 'Bash', { command: 'echo hi > notes.md' }),
  ];
  fs.writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  assert.deepEqual(readSessionLog(file)?.calls.map((c) => c.cwd), ['C:\\proj', null, 'C:\\proj', null, 'C:\\proj', null, null, 'C:\\proj']);
});

test('inside one shell call, PowerShell location commands also stop relative names from counting', () => {
  for (const move of ['Set-Location docs', 'sl docs', 'Push-Location docs', 'chdir docs']) {
    assert.equal(createsTarget(bash(`${move}; echo hi > probe.txt`), 'C:\\workspace\\app\\probe.txt'), false, move);
  }
  assert.equal(createsTarget(bash('echo hi > probe.txt'), 'C:\\workspace\\app\\probe.txt'), true);
});

test('cp makes a path when its operands and options identify the destination; mv makes nothing', () => {
  const t = (command: string, target: string) => createsTarget(bash(command), `${PROJECT}\\${target}`);
  assert.equal(t('cp src/probe.txt out/', 'out\\probe.txt'), true);
  assert.equal(t('cp src/probe.txt out/', 'out'), false);
  assert.equal(t('cp src/probe.txt out', 'out'), false);
  assert.equal(t('cp src/probe.txt out', 'out\\probe.txt'), false);
  assert.equal(t('cp -T src out', 'out'), true);
  assert.equal(t('cp -T src out/', 'out'), true);
  assert.equal(t('cp -T src out/', 'out\\src'), false);
  assert.equal(t('cp -T a b out/', 'out\\a'), false);
  assert.equal(t('cp --no-target-directory src out', 'out'), true);
  assert.equal(t('cp a.txt b.txt', 'b.txt'), false);
  assert.equal(t('cp -r src dst', 'dst'), false);
  assert.equal(t('cp a b dir', 'dir'), false);
  assert.equal(t('cp a b dir', 'dir\\b'), true);
  assert.equal(t('cp -t dir a b', 'dir\\a'), true);
  assert.equal(t('cp --target-directory=dir a', 'dir\\a'), true);
  assert.equal(t('cp -S .bak a b', 'b'), false);
  assert.equal(t('cp -T -S .bak a b', 'b'), true);
  assert.equal(t('cp -S .bak a b', '.bak'), false);
  assert.equal(t('cp -- -a.txt b.txt', 'b.txt'), false);
  assert.equal(t('cp -T -- -a.txt b.txt', 'b.txt'), true);
  assert.equal(t('cp a.txt', 'a.txt'), false);
  assert.equal(t('mv a.txt b.txt', 'b.txt'), false);
  assert.equal(t('cp -tdir a b', 'dir\\a'), true);
  assert.equal(t('cp -tdir a b', 'b'), false);
  assert.equal(t('cp -S.bak a b', 'b'), false);
  assert.equal(t('cp -T -S.bak a b', 'b'), true);
  assert.equal(t('cp -n a b', 'b'), false);
  assert.equal(t('cp --no-clobber a b', 'b'), false);
  assert.equal(t('cp -t', 'a'), false);
  assert.equal(t('cp "$X" b', 'b'), false);
  assert.equal(t('cp a .', '.'), false);
  assert.equal(t('cp --parents -t out src/probe.txt', 'out\\probe.txt'), false);
  assert.equal(t('cp --parents -t out src/probe.txt', 'out\\src\\probe.txt'), false);
  assert.equal(t('cp -i a b', 'b'), false);
  assert.equal(t('cp --attributes-only a b', 'b'), false);
  assert.equal(t('cp --help a b', 'b'), false);
  assert.equal(t('cp -rf a b', 'b'), false);
  assert.equal(t('cp -rfT a b', 'b'), true);
  assert.equal(namesTarget(bash('cp src/probe.txt out/'), `${PROJECT}\\out\\probe.txt`, false), true);
});

test('a literal variable set in the same call is read where the call makes a file', () => {
  const target = `${PROJECT}\\probe.txt`;
  assert.equal(createsTarget(bash('P=probe.txt; echo x > "$P"'), target), true);
  assert.equal(createsTarget(bash('P=probe.txt; touch ${P}'), target), true);
  assert.equal(createsTarget(bash('D=C:/workspace/app; touch "$D/probe.txt"'), target), true);
  for (const command of [
    "P=probe.txt; echo x > '$P'",
    'P=probe.txt; echo x > \\$P',
    'P=probe.txt; P=$(date); echo x > "$P"',
    'P=probe.txt touch "$P"',
    'P=*.txt; touch "$P"',
    'x && P=probe.txt; touch "$P"',
    '(P=probe.txt); touch "$P"',
    'P=probe.txt & touch "$P"',
    'echo | P=probe.txt; touch "$P"',
    'P=probe.txt; unset P; touch "$P"',
    'P=probe.txt; read P; touch "$P"',
    'x &&\nP=probe.txt; touch "$P"',
    'x ||\nP=probe.txt; touch "$P"',
    'echo |\nP=probe.txt; touch "$P"',
    'x && # note\n  P=probe.txt; touch "$P"',
  ]) assert.equal(createsTarget(bash(command), target), false, command);
  assert.equal(createsTarget(bash('IFS=,; P=a,b; touch $P'), `${PROJECT}\\a,b`), false);
  assert.equal(createsTarget(bash("P='a b.txt'; touch \"$P\""), `${PROJECT}\\a b.txt`), true);
  assert.equal(createsTarget(bash("P='a b.txt'; touch $P"), `${PROJECT}\\a b.txt`), false);
  assert.equal(createsTarget({ ...bash('P=probe.txt; echo x > "$P"'), tool: 'PowerShell' }, target), false);
});

test('a literal cd in the same call moves where relative names point', () => {
  const sub = `${PROJECT}\\sub`;
  assert.equal(createsTarget(bash('cd "C:/workspace/app/sub" && mkdir -p sim-out/t11'), `${sub}\\sim-out\\t11`), true);
  assert.equal(createsTarget(bash('cd "C:\\workspace\\app\\sub" && touch f.txt'), `${sub}\\f.txt`), true);
  assert.equal(createsTarget(bash('cd sub && touch f.txt'), `${sub}\\f.txt`), true);
  assert.equal(createsTarget(bash('cd sub && touch f.txt'), `${PROJECT}\\f.txt`), false);
  assert.equal(createsTarget(bash('D=sub; cd "$D" && touch f.txt'), `${sub}\\f.txt`), true);
  assert.equal(createsTarget(bash('(cd sub && touch f.txt); touch g.txt'), `${PROJECT}\\g.txt`), true);
  assert.equal(createsTarget(bash('(cd sub && touch f.txt); touch g.txt'), `${sub}\\g.txt`), false);
  assert.equal(createsTarget({ ...bash('cd sub && touch f.txt'), tool: 'PowerShell' }, `${sub}\\f.txt`), false);
  assert.equal(createsTarget(bash('mkdir -p sub && cd sub && touch f.txt'), `${sub}\\f.txt`), true);
  assert.equal(createsTarget(bash('cd sub && cd t && touch f.txt'), `${sub}\\t\\f.txt`), true);
  assert.equal(createsTarget(bash('! cd sub && touch f.txt'), `${sub}\\f.txt`), false);
  assert.equal(createsTarget(bash('case $x in a) ;; esac; cd sub && touch f.txt'), `${sub}\\f.txt`), false);
  assert.equal(createsTarget(bash('cd sub &&\n  touch f.txt'), `${sub}\\f.txt`), true);
  assert.equal(createsTarget(bash('x ||\n  cd sub && touch f.txt'), `${sub}\\f.txt`), false);
  assert.equal(createsTarget(bash('ls |\n  cd sub && touch f.txt'), `${sub}\\f.txt`), false);
  assert.equal(namesTarget(bash('cd sub && touch f.txt'), `${PROJECT}\\f.txt`, false), false);
  assert.equal(namesTarget(bash('cd sub && touch f.txt'), `${sub}\\f.txt`, false), true);
  for (const command of ['cd; touch f.txt', 'cd ~; touch f.txt', 'cd -; touch f.txt', 'pushd sub; touch f.txt', 'x && cd sub; touch f.txt', 'ls | cd sub; touch f.txt', 'cd "$X"; touch f.txt', 'cd sub; touch f.txt', 'cd sub & touch f.txt', 'cd C:sub && touch f.txt', 'cd //srv/share && touch f.txt']) {
    assert.equal(createsTarget(bash(command), `${sub}\\f.txt`), false, command);
    assert.equal(createsTarget(bash(command), `${PROJECT}\\f.txt`), false, command);
  }
});

test('a call names the target through its own cd and variables, so a read first means it was there', () => {
  const target = `${PROJECT}\\sub\\probe.txt`;
  const read = bash('DIR=sub; cat "$DIR/probe.txt"');
  assert.equal(namesTarget(read, target, false), true);
  assert.equal(createsTarget(read, target), false);
  assert.equal(gatherFacts(target, { startedAt: START, calls: [read, bash('cd sub && echo x > probe.txt')] }, fakeProbe(), 50)?.existedBefore, true);
  assert.equal(gatherFacts(target, { startedAt: START, calls: [bash('cd "C:/workspace/app/sub" && echo x > probe.txt')] }, fakeProbe(), 50)?.existedBefore, false);
  assert.equal(namesTarget(bash('cd sub && touch d/f.txt'), `${PROJECT}\\sub\\d`, true), true);
  assert.equal(namesTarget(bash('cd sub && touch dd/f.txt'), `${PROJECT}\\sub\\d`, true), false);
  assert.equal(namesTarget(bash('cd sub && rm probe.txt'), target, false), false);
});

test('Bash command paths and prefix assignments name a target without creating it', () => {
  for (const [command, relative] of [
    ['./run.sh --fast', 'run.sh'],
    ['sub/run.sh', 'sub\\run.sh'],
    ['CONFIG=probe.txt node x.js', 'probe.txt'],
    ['D=sub; CONFIG="$D/probe.txt" node x.js', 'sub\\probe.txt'],
    ["CONFIG='probe file.txt'; CFG=$CONFIG node x.js", 'probe file.txt'],
  ]) {
    const target = PROJECT + '\\' + relative;
    assert.equal(namesTarget(bash(command), target, false), true, command);
    assert.equal(createsTarget(bash(command), target), false, command);
  }
  assert.equal(namesTarget(bash('cd sub && ./run.sh'), PROJECT + '\\run.sh', false), false);
  assert.equal(namesTarget(bash('cd sub && ./run.sh'), PROJECT + '\\sub\\run.sh', false), true);
});

test('walking a long && list preserves every step and the final working directory', () => {
  const call = bash(['cd sub', ...Array<string>(5998).fill('true'), 'touch last.txt'].join(' && '));
  const steps = walkShell(call);
  assert.equal(steps.length, 6000);
  assert.equal(steps.at(-1)?.cwd, PROJECT + '\\sub');
});

test('gatherFacts stops when its deadline has passed', () => {
  const session = { startedAt: START, calls: [bash('touch probe.txt')] };
  assert.equal(gatherFacts(PROJECT + '\\probe.txt', session, fakeProbe(), 50, Date.now() - 1), null);
});

test('a subagent call reads its own log too, merged with the main log by time', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cja-sub-'));
  const main = path.join(dir, 's.jsonl');
  const at = (minute: string) => ({ timestamp: `2026-10-03T01:${minute}:00.000Z` });
  const lines = (rows: object[]) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
  fs.writeFileSync(main, lines([
    { type: 'user', ...at('00'), message: { content: 'go' } },
    useTool('Bash', { command: 'echo m1 > m1.txt' }, at('01'), 'b1'),
    useTool('Bash', { command: 'echo m2 > m2.txt' }, at('03'), 'b2'),
  ]));
  fs.mkdirSync(path.join(dir, 's', 'subagents', 'workflows', 'wf1'), { recursive: true });
  const subRows = [useTool('Bash', { command: 'echo s1 > s1.txt' }, { ...at('02'), isSidechain: true }, 'b9')];
  fs.writeFileSync(path.join(dir, 's', 'subagents', 'agent-abc.jsonl'), lines(subRows));
  fs.writeFileSync(path.join(dir, 's', 'subagents', 'workflows', 'wf1', 'agent-def.jsonl'), lines(subRows));
  const texts = (agentId: string | null) => readSessionLog(main, { agentId })?.calls.map((c) => c.text);
  assert.deepEqual(texts('abc'), ['echo m1 > m1.txt', 'echo s1 > s1.txt', 'echo m2 > m2.txt']);
  assert.deepEqual(texts('def'), ['echo m1 > m1.txt', 'echo s1 > s1.txt', 'echo m2 > m2.txt']);
  assert.equal(readSessionLog(main, { agentId: 'abc' })?.startedAt, Date.parse('2026-10-03T01:00:00.000Z'));
  for (const agentId of [null, 'nope', '../s/subagents/agent-abc', 'a/b']) assert.deepEqual(texts(agentId), ['echo m1 > m1.txt', 'echo m2 > m2.txt'], String(agentId));
  assert.equal(agentLogPath(main, '../x'), null);
  assert.equal(agentLogPath(main, 'def', Date.now() - 1), null);
  const size = fs.statSync(main).size;
  fs.appendFileSync(path.join(dir, 's', 'subagents', 'agent-abc.jsonl'), 'x'.repeat(size));
  assert.deepEqual(readSessionLog(main, { agentId: 'abc', maxBytes: size + 10 })?.calls.map((c) => c.text), ['echo m1 > m1.txt', 'echo m2 > m2.txt']);
  assert.equal(readSessionLog(main, { agentId: 'def', deadline: Date.now() - 1 }), null);
  fs.mkdirSync(path.join(dir, 's', 'subagents', 'agent-dirlike.jsonl'));
  assert.deepEqual(texts('dirlike'), ['echo m1 > m1.txt', 'echo m2 > m2.txt']);
});
