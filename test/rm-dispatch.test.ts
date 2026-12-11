import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideTool, nestedScript } from '../src/rm/dispatch.js';
import { realPowerShell, type PowerShellRunner } from '../src/rm/powershell.js';
import type { ShellCall, Skipped } from '../src/rm/targets.js';

const PROJECT = 'C:\\workspace\\proj';
const TMP = 'C:\\Users\\me\\AppData\\Local\\Temp';
const skip = process.platform !== 'win32' && 'PowerShell parsing is checked on Windows only';
const real = realPowerShell(process.env);
const never: PowerShellRunner = async () => {
  throw new Error('PowerShell should not run');
};

function decide(tool: 'Bash' | 'PowerShell', command: string, run: PowerShellRunner = never) {
  const env = { TEMP: TMP, TMP, USERPROFILE: 'C:\\Users\\me' };
  return decideTool(tool, command, { cwd: PROJECT, home: 'C:\\Users\\me', tmpdirs: [TMP], env, probe: { exists: () => true, isIgnored: () => false } }, run);
}

const call = (name: string, args: (string | null)[]): ShellCall => ({ name, args, cwd: PROJECT, raw: [name, ...args].join(' ') });
const bashQuote = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;

test('the script inside a nested shell is found the way each shell reads its arguments', () => {
  assert.deepEqual(nestedScript(call('bash', ['-c', 'rm a'])), { shell: 'bash', script: 'rm a' });
  assert.deepEqual(nestedScript(call('sh', ['-lc', 'rm a', 'arg0'])), { shell: 'bash', script: 'rm a' });
  assert.deepEqual(nestedScript(call('bash', ['-e', '-o', 'pipefail', '-c', 'rm a'])), { shell: 'bash', script: 'rm a' });
  assert.equal(nestedScript(call('bash', ['script.sh'])), null);
  assert.deepEqual(nestedScript(call('bash', ['-c', null])), { shell: 'bash', script: null });
  assert.deepEqual(nestedScript(call('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'Remove-Item', "'a b'"])), { shell: 'powershell', script: "Remove-Item 'a b'" });
  assert.deepEqual(nestedScript(call('pwsh', ['-c', 'ri x'])), { shell: 'powershell', script: 'ri x' });
  assert.deepEqual(nestedScript(call('powershell', ['Remove-Item', 'x'])), { shell: 'powershell', script: 'Remove-Item x' });
  assert.equal(nestedScript(call('pwsh', ['./clean.ps1'])), null);
  assert.equal(nestedScript(call('powershell', ['-File', 'clean.ps1'])), null);
  assert.equal(nestedScript(call('powershell', ['-Command', '-'])), null);
  const encoded = Buffer.from('Remove-Item C:\\data\\e.txt', 'utf16le').toString('base64');
  assert.deepEqual(nestedScript(call('powershell', ['-enc', encoded])), { shell: 'powershell', script: 'Remove-Item C:\\data\\e.txt' });
  assert.deepEqual(nestedScript(call('cmd', ['/s', '/c', 'del', 'C:\\a b\\x.txt'])), { shell: 'cmd', script: 'del "C:\\a b\\x.txt"' });
  assert.deepEqual(nestedScript(call('cmd', ['/c', 'del C:\\data\\a.txt & del "C:\\a b\\x.txt"'])), { shell: 'cmd', script: 'del C:\\data\\a.txt & del "C:\\a b\\x.txt"' });
  assert.deepEqual(nestedScript(call('cmd', ['//c', 'rd', '/s', '/q', 'old'])), { shell: 'cmd', script: 'rd /s /q old' });
  assert.equal(nestedScript(call('cmd', [])), null);
});

test('deletions inside shells started from Bash are judged like any other', async () => {
  assert.deepEqual((await decide('Bash', 'cmd //c del "C:\\data\\x.txt"'))?.targets, [{ shown: 'C:\\data\\x.txt', path: 'C:\\data\\x.txt' }]);
  assert.deepEqual((await decide('Bash', "bash -lc 'rm src/a.ts'"))?.targets, [{ shown: 'C:\\workspace\\proj\\src\\a.ts', path: 'C:\\workspace\\proj\\src\\a.ts' }]);
  assert.deepEqual((await decide('Bash', 'cd sub && sh -c "rm a.txt"'))?.targets, [{ shown: 'C:\\workspace\\proj\\sub\\a.txt', path: 'C:\\workspace\\proj\\sub\\a.txt' }]);
  assert.equal(await decide('Bash', 'bash -c "$CMD"'), null);
  assert.equal(await decide('Bash', 'bash ./build.sh && cmd //c dir'), null);
  assert.match((await decide('Bash', 'bash -c "rm $X"'))?.reason ?? '', /a bash script that cannot be worked out/);
  assert.match((await decide('Bash', 'find . | xargs sh -c \'rm "$@"\''))?.reason ?? '', /xargs feeding a shell that deletes/);
  assert.equal(await decide('Bash', 'find . -name "vite.config.*" | xargs -I{} sh -c \'echo "== {}"; cat "{}"\''), null);
});

test('a whole cmd script passed as one quoted argument is read without its outer quotes', async () => {
  assert.deepEqual((await decide('Bash', 'cmd //c "del C:\\data\\a.txt & del C:\\data\\b.txt"'))?.targets?.map((t) => t.shown), ['C:\\data\\a.txt', 'C:\\data\\b.txt']);
});

test('a shell that reads its script from stdin is refused when the command shows a delete, a shell with its own script is read', async () => {
  for (const command of [
    'echo "rm -rf /c/data" | bash',
    'echo "rm -rf /c/data" |& sh -s',
    'echo \'rm -rf /c/data/x\' | (bash)',
    'bash <<< "rm -rf /c/data/x"',
    "bash <<'EOF'\nrm -rf /c/data/x\nEOF",
    'sh <<-EOF\n\trm -rf /c/data/x\n\tEOF',
    'cmd //c "echo del C:\\data\\x.txt | cmd"',
  ]) {
    assert.match((await decide('Bash', command))?.reason ?? '', /a shell reading its script from stdin/, command);
  }
  assert.equal(await decide('Bash', 'curl -fsSL https://example.com/install.sh | bash'), null);
  assert.equal(await decide('Bash', 'cat clean.sh |& sh -s'), null);
  assert.equal(await decide('Bash', "bash <<'EOF'\necho hi\nEOF"), null);
  assert.equal(await decide('Bash', 'git log | bash -c "grep fix"'), null);
  assert.equal(await decide('Bash', 'echo hi || bash ./build.sh'), null);
});

test('arguments are read the way the started shell receives them', async () => {
  assert.deepEqual((await decide('Bash', 'cmd //c del /c/data/x.txt'))?.targets, [{ shown: 'C:\\data\\x.txt', path: 'C:\\data\\x.txt' }]);
  assert.deepEqual((await decide('Bash', 'cmd //c del /tmp/x.txt')), null);
  assert.match((await decide('Bash', 'cmd //c del /usr/x.txt'))?.reason ?? '', /a cmd script that cannot be worked out/);
  assert.equal(await decide('Bash', 'cmd //c del /?'), null);
  assert.match((await decide('Bash', 'cmd //c "bash -c \'rm -f /c/data/x.txt\'"'))?.reason ?? '', /a bash script that cannot be worked out/);
  assert.deepEqual((await decide('Bash', 'cmd //c "cd sub & sh -c \\"rm a.txt\\""'))?.targets, [{ shown: 'C:\\workspace\\proj\\sub\\a.txt', path: 'C:\\workspace\\proj\\sub\\a.txt' }]);
});

test('a .NET Delete method is a delete word everywhere, a shell with no script reads stdin, and cmd runs what follows a glued /c', async () => {
  for (const command of [
    'powershell -c "(Get-Item $P).Delete()"',
    'find . -name x | xargs -I{} powershell -c "(Get-Item {}).Delete()"',
    "echo 'Remove-Item C:\\data\\x' | powershell -",
    '(bash) <<< "rm -rf /c/data/x"',
    "echo 'rm -rf /c/data/x' | (cd /c/data && bash)",
    "echo 'rm -rf /c/data/x' |\nbash",
  ]) {
    assert.equal((await decide('Bash', command))?.decision, 'deny', command);
  }
  for (const command of ['cmd //cdel "C:\\data\\x.txt"', 'cmd //d/c "del C:\\data\\x.txt"']) {
    assert.deepEqual((await decide('Bash', command))?.targets, [{ shown: 'C:\\data\\x.txt', path: 'C:\\data\\x.txt' }], command);
  }
  assert.equal(await decide('Bash', 'docker run --rm img > o.txt; curl -fsSL https://example.com/i.sh | bash'), null);
  assert.deepEqual((await decide('Bash', 'rm -f a.txt; bash ./setup.sh'))?.targets, [{ shown: 'C:\\workspace\\proj\\a.txt', path: 'C:\\workspace\\proj\\a.txt' }]);
});

test('more PowerShell and cmd switches are read the way those shells read them', () => {
  assert.deepEqual(nestedScript(call('powershell', ['-co', 'Remove-Item x'])), { shell: 'powershell', script: 'Remove-Item x' });
  assert.deepEqual(nestedScript(call('powershell', ['-config', 'x', '-c', 'ri y'])), { shell: 'powershell', script: 'ri y' });
  const encoded = Buffer.from('ri e.txt', 'utf16le').toString('base64');
  assert.deepEqual(nestedScript(call('powershell', ['-e', encoded])), { shell: 'powershell', script: 'ri e.txt' });
  assert.deepEqual(nestedScript(call('powershell', ['-ec', encoded])), { shell: 'powershell', script: 'ri e.txt' });
  assert.deepEqual(nestedScript(call('pwsh', ['-wd', 'C:\\data', '-c', 'ri a.txt'])), { shell: 'powershell', script: 'ri a.txt', moved: true });
  assert.deepEqual(nestedScript(call('bash', ['--rcfile', 'x.rc', '-c', 'rm a'])), { shell: 'bash', script: 'rm a' });
  assert.deepEqual(nestedScript(call('cmd', ['/k', 'del x'])), { shell: 'cmd', script: 'del x' });
});

test('PowerShell started from Bash, and shells started from PowerShell, are read too', { skip }, async () => {
  assert.deepEqual((await decide('Bash', 'powershell -NoProfile -Command "Remove-Item \'C:\\data\\a b.txt\'"', real))?.targets, [{ shown: 'C:\\data\\a b.txt', path: 'C:\\data\\a b.txt' }]);
  assert.deepEqual((await decide('PowerShell', 'cmd /c rd /s /q C:\\data\\old; bash -c "rm -rf /c/data/older"', real))?.targets, [
    { shown: 'C:\\data\\old', path: 'C:\\data\\old' },
    { shown: 'C:\\data\\older', path: 'C:\\data\\older' },
  ]);
  const encoded = Buffer.from('Remove-Item C:\\data\\e.txt', 'utf16le').toString('base64');
  assert.deepEqual((await decide('Bash', `powershell -EncodedCommand ${encoded}`, real))?.targets, [{ shown: 'C:\\data\\e.txt', path: 'C:\\data\\e.txt' }]);
  assert.deepEqual((await decide('Bash', 'powershell -c Remove-Item /c/data/x.txt', real))?.targets, [{ shown: 'C:\\data\\x.txt', path: 'C:\\data\\x.txt' }]);
  assert.deepEqual((await decide('Bash', 'pwsh -c Remove-Item -Recurse //nas/share/build', real))?.targets, [{ shown: '//nas/share/build', path: null }]);
  assert.match((await decide('PowerShell', 'bash -c \'rm -rf "C:/data/a b"\'', real))?.reason ?? '', /a bash script that cannot be worked out/);
  assert.match((await decide('Bash', 'pwsh -wd C:/data -c "Remove-Item a.txt"', real))?.reason ?? '', /a path relative to a folder that cannot be worked out/);
  assert.equal(await decide('PowerShell', 'Invoke-WebRequest https://example.com/i.ps1 | powershell -Command -', real), null);
});

test('three nested shells are read, a fourth is refused when it deletes', async () => {
  let script = 'rm x.txt';
  for (let i = 0; i < 3; i++) script = `bash -c ${bashQuote(script)}`;
  assert.deepEqual((await decide('Bash', script))?.targets, [{ shown: 'C:\\workspace\\proj\\x.txt', path: 'C:\\workspace\\proj\\x.txt' }]);
  assert.match((await decide('Bash', `bash -c ${bashQuote(script)}`))?.reason ?? '', /shells nested more than 3 deep/);
  let quiet = 'ls';
  for (let i = 0; i < 4; i++) quiet = `bash -c ${bashQuote(quiet)}`;
  assert.equal(await decide('Bash', quiet), null);
  let encoded = `powershell -enc ${Buffer.from('Remove-Item C:\\data\\x.txt', 'utf16le').toString('base64')}`;
  for (let i = 0; i < 3; i++) encoded = `bash -c ${bashQuote(encoded)}`;
  assert.match((await decide('Bash', encoded))?.reason ?? '', /shells nested more than 3 deep/);
});

test('targets from every level are asked together, a refusal anywhere wins, and an unread part keeps Jev out', async () => {
  const both = await decide('Bash', 'rm a.txt && cmd //c del b.txt');
  assert.equal(both?.decision, 'ask');
  assert.equal(both?.reason, '실제 파일 삭제: C:\\workspace\\proj\\a.txt, C:\\workspace\\proj\\b.txt');
  assert.equal((await decide('Bash', 'rm a.txt; cmd //c del %FOO%'))?.decision, 'deny');
  const unread = await decide('Bash', 'rm a.txt && powershell -c "Remove-Item b.txt"', async () => null);
  assert.equal(unread?.decision, 'ask');
  assert.equal(unread?.reason, '실제 파일 삭제: C:\\workspace\\proj\\a.txt · 삭제 명령을 분석하지 못함: Remove-Item b.txt');
  assert.deepEqual(unread?.targets?.map((t) => t.path), ['C:\\workspace\\proj\\a.txt', null]);
});

test('a nested shell adds its passed-over targets to the same list', async () => {
  const skipped: Skipped[] = [];
  const env = { TEMP: TMP, TMP, USERPROFILE: 'C:\\Users\\me' };
  const result = await decideTool('Bash', 'bash -c "rm -f C:/Users/me/AppData/Local/Temp/x"', { cwd: PROJECT, home: 'C:\\Users\\me', tmpdirs: [TMP], env, probe: { exists: () => true, isIgnored: () => false }, skipped }, never);
  assert.equal(result, null);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].why, 'temp');
});

test('a mktemp path is never handed to a nested shell', async () => {
  assert.equal((await decide('Bash', 'T=$(mktemp -d) && sh -c "rm -rf $T/../../real"'))?.decision, 'deny');
  assert.equal((await decide('Bash', 'T=$(mktemp -d) && bash -c "rm -rf $T"'))?.decision, 'deny');
  const viaCd = (await decide('Bash', 'T=$(mktemp -d) && cd "$T" && cmd //c "rd /s /q %CD%\\\\..\\\\..\\\\real"'))?.decision;
  assert.ok(viaCd === 'ask' || viaCd === 'deny', String(viaCd));
});

test('a nested shell gets no mktemp when the command around it changes what mktemp runs or where it makes the name', async () => {
  assert.equal(await decide('Bash', `bash -c 'T=$(mktemp -d) && rm -rf "$T"'`), null);
  for (const command of [
    `export PATH=/c/evil:$PATH; bash -c 'T=$(mktemp -d) && rm -rf "$T"'`,
    `export -f mktemp; bash -c 'T=$(mktemp -d) && rm -rf "$T"'`,
    `alias mktemp=echo; bash -c 'T=$(mktemp -d) && rm -rf "$T"'`,
    `hash -p /c/evil/mk mktemp; bash -c 'T=$(mktemp -d) && rm -rf "$T"'`,
    `export PATH=/c/evil:$PATH; cmd //c 'bash -c "T=$(mktemp -d) && rm -rf $T"'`,
    `mktemp() { echo /c/real; }; export -f mktemp; bash -c 'T=$(mktemp -d) && rm -rf "$T"'`,
    `PATH=/c/evil:$PATH bash -c 'T=$(mktemp -d) && rm -rf "$T"'`,
    `export TMPDIR=/c/x && bash -c 'T=$(mktemp -d) && rm -rf "$T/../y"'`,
    `TMPDIR=/c/x bash -c 'T=$(mktemp -d) && rm -rf "$T/../y"'`,
    `PATH=/c/evil:$PATH sh -c "bash -c 'T=\\$(mktemp -d) && rm -rf \\"\\$T\\"'"`,
  ]) {
    assert.equal((await decide('Bash', command))?.decision, 'deny', command);
  }
});

test('a shell started through cmd or PowerShell gets no mktemp, since those shells change PATH and TMPDIR in any case', { skip }, async () => {
  for (const command of [
    `powershell -Command "\\$env:Path = 'C:\\\\evil;' + \\$env:Path; bash -c 'T=\\$(mktemp -d) && rm -rf \\$T'"`,
    `cmd //c 'set path=C:\\evil;%path%&& bash -c "T=$(mktemp -d) && rm -rf $T"'`,
    `cmd //c 'set tmpdir=C:\\x&& bash -c "T=$(mktemp -d) && rm -rf $T/../y"'`,
    `pwsh -c "Set-Item env:PATH 'C:\\\\evil'; bash -c 'T=\\$(mktemp -d) && rm -rf \\$T'"`,
    `bash -c "cmd //c 'set Path=C:\\\\evil&& bash -c \\"T=\\$(mktemp -d) && rm -rf \\$T\\"'"`,
  ]) {
    assert.equal((await decide('Bash', command, real))?.decision, 'deny', command);
  }
});

test('a cmd delete that only has mktemp in a file or folder name still asks', async () => {
  for (const command of [
    'cmd //c "rd /s /q C:\\\\workspace\\\\proj\\\\mktemp-cache"',
    'cmd //c "del C:\\\\workspace\\\\proj\\\\mktemp.log"',
    'bash -c "cmd //c \'rd /s /q C:\\\\workspace\\\\proj\\\\mktemp-cache\'"',
  ]) {
    assert.equal((await decide('Bash', command))?.decision, 'ask', command);
  }
});

test('nested shell scripts keep literal mktemp text when the outer command changes PATH or TMPDIR', async () => {
  for (const command of [
    'export PATH="/c/tools:$PATH"; sh -c "rm -rf /c/workspace/proj/mktemp-cache"',
    'export PATH="/c/tools:$PATH"; cmd //c "rd /s /q C:\\workspace\\proj\\mktemp-cache"',
    'export PATH="/c/tools:$PATH"; bash -c "rm -rf /c/workspace/proj/mktemp.log"',
    'export TMPDIR=/c/x; sh -c "rm -rf /c/workspace/proj/mktemp-cache"',
  ]) assert.equal((await decide('Bash', command))?.decision, 'ask', command);
  for (const script of [
    'echo mktemp; rm -rf /tmp/x',
    'out=$(mktemp); echo hi > "$out"; rm -rf /tmp/build',
  ]) assert.equal(await decide('Bash', 'export PATH=/c/evil:$PATH; bash -c ' + bashQuote(script)), null, script);
});

test('a PowerShell delete that only has mktemp in a file or folder name still asks', { skip }, async () => {
  assert.equal((await decide('Bash', 'export PATH="/c/tools:$PATH"; powershell -c "Remove-Item -Recurse C:\\workspace\\proj\\mktemp-cache"', real))?.decision, 'ask');
  assert.equal((await decide('Bash', 'powershell -c "Remove-Item -Recurse C:\\\\workspace\\\\proj\\\\mktemp-cache"', real))?.decision, 'ask');
  assert.equal((await decide('PowerShell', 'cmd /c "rd /s /q C:\\workspace\\proj\\mktemp-cache"', real))?.decision, 'ask');
});

test('a bash the PowerShell tool or cmd starts gets no mktemp, since the script around it may change Path or TMPDIR', { skip }, async () => {
  for (const command of [
    "$env:Path = 'C:\\evil;' + $env:Path; bash -c 'T=$(mktemp -d) && rm -rf $T'",
    "$env:TMPDIR = 'C:\\x'; bash -c 'T=$(mktemp -d) && rm -rf $T/../y'",
    "bash -c 'T=$(mktemp -d) && rm -rf $T'",
    "cmd /c \"bash -c 'T=$(mktemp -d) && rm -rf $T'\"",
  ]) {
    assert.equal((await decide('PowerShell', command, real))?.decision, 'deny', command);
  }
});
