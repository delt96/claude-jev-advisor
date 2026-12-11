import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, hookOutput, readBash } from '../src/rm/guard.js';
import { isInside, type Skipped } from '../src/rm/targets.js';

const PROJECT = 'C:\\workspace\\proj';
const TMP = 'C:\\Users\\me\\AppData\\Local\\Temp';
const SCRATCH = 'C:/Users/me/AppData/Local/Temp/claude/C--workspace-proj/abc/scratchpad';

type RunOptions = { cwd?: string; exists?: (p: string) => boolean; isFolder?: (p: string) => boolean; ignored?: (p: string) => boolean; env?: Record<string, string> };

function run(command: string, { cwd = PROJECT, exists = () => true, isFolder, ignored = () => false, env: extra = {} }: RunOptions = {}) {
  const seen = { exists: [] as string[], ignored: [] as string[] };
  const probe = {
    exists: (p: string) => { seen.exists.push(p); return exists(p); },
    isFolder,
    isIgnored: (p: string) => { seen.ignored.push(p); return ignored(p); },
  };
  const env = { TEMP: TMP, TMP, HOME: 'C:\\Users\\me', USERPROFILE: 'C:\\Users\\me', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local', ...extra };
  const result = decide({ command, cwd, home: 'C:\\Users\\me', tmpdirs: [TMP], env, probe });
  return { result, seen };
}

const decision = (command: string, opts?: RunOptions) => run(command, opts).result?.decision ?? 'none';
const reason = (command: string, opts?: RunOptions) => run(command, opts).result?.reason ?? '';

test('commands without rm are left alone', () => {
  assert.equal(decision('ls -la && npm test'), 'none');
  assert.equal(decision('echo "rm -rf /"'), 'none');
  assert.equal(decision('grep -n "rm " src/a.ts'), 'none');
  assert.equal(decision('git rm -r --cached dist'), 'none');
  assert.equal(decision('npm rm left-pad'), 'none');
});

test('removing temp files is left alone', () => {
  assert.equal(decision(`rm -f ${SCRATCH}/a.txt`), 'none');
  assert.equal(decision('rm -rf /tmp/mcpchk'), 'none');
  assert.equal(decision('rm -f /c/Users/me/AppData/Local/Temp/foo.txt'), 'none');
  assert.equal(decision('rm -f "C:\\Users\\me\\AppData\\Local\\Temp\\x.txt"'), 'none');
  assert.equal(decision('rm -f /tmp/foo*.txt'), 'none');
});

test('removing the temp folder itself asks', () => {
  assert.equal(decision('rm -rf /tmp'), 'ask');
  assert.equal(decision(`rm -rf "${TMP}"`), 'ask');
});

test('wiping everything in the temp folder asks', () => {
  assert.equal(decision('rm -rf /tmp/*'), 'ask');
  assert.equal(decision('rm -rf "$TEMP"/*.*'), 'ask');
});

test('the SDD workspace under .superpowers counts as temp', () => {
  assert.equal(decision('rm -f .superpowers/sdd/2026-10-02-placeholder'), 'none');
  assert.equal(decision('rm -rf C:/workspace/proj/.superpowers/sdd/plan-a'), 'none');
});

test('removing a path that does not exist is left alone', () => {
  assert.equal(decision('rm -f build_red.log', { exists: () => false }), 'none');
});

test('removing an existing project file asks and names it', () => {
  assert.equal(decision('rm src/index.ts'), 'ask');
  assert.match(reason('rm src/index.ts'), /C:\\workspace\\proj\\src\\index\.ts/);
});

test('git-ignored build output is left alone', () => {
  const opts = { ignored: (p: string) => p.toLowerCase().includes('\\target') };
  assert.equal(decision('rm -rf target/surefire-reports', opts), 'none');
  assert.equal(decision('rm -rf target', opts), 'none');
});

test('a build-named folder that git tracks asks', () => {
  assert.equal(decision('rm -rf build', { ignored: () => false }), 'ask');
});

test('an ignored file outside build folders asks', () => {
  assert.equal(decision('rm -f .env', { ignored: () => true }), 'ask');
});

test('an ignored file under a build-named folder that git does not ignore asks', () => {
  const onlyEnv = { ignored: (p: string) => p.toLowerCase().endsWith('.env') };
  assert.equal(decision('rm -f bin/.env', onlyEnv), 'ask');
  assert.equal(decision('rm -f C:/work/out/proj/.env', onlyEnv), 'ask');
  assert.equal(decision('rm -rf bin', onlyEnv), 'ask');
});

test('an ignored build folder is asked about by its own path, not by the file under it', () => {
  const { result, seen } = run('rm -f target/x/a.class', { ignored: (p) => p.toLowerCase().endsWith('\\target') });
  assert.equal(result, null);
  assert.deepEqual(seen.ignored, ['C:\\workspace\\proj\\target']);
});

test('git is asked only for paths inside build folders', () => {
  const { seen } = run('rm -f .env src/a.ts', { ignored: () => true });
  assert.deepEqual(seen.ignored, []);
});

test('variables set to literal paths in the same command are followed', () => {
  assert.equal(decision(`S="${SCRATCH}"; rm -f $S/a.txt`), 'none');
  assert.equal(decision(`S="${SCRATCH}"; H="$S/iso-home"; rm -rf "$H"`), 'none');
  assert.equal(decision(`S=${SCRATCH} && cd "$S" && rm -f a.txt`), 'none');
  assert.equal(decision('export W=.superpowers/sdd/x; rm -f ${W}/a'), 'none');
  assert.equal(decision('D=/c/x; rm -f $D/a'), 'ask');
  assert.match(reason('D=/c/x; rm -f $D/a'), /C:\\x\\a/);
});

test('well-known environment variables are followed', () => {
  assert.equal(decision('rm -f "$TEMP/x.txt"'), 'none');
  assert.equal(decision('rm -rf $TMP/omb-head'), 'none');
  assert.equal(decision(`cd "$HOME/AppData/Local/Temp/claude/x/scratchpad" && rm -f approver.log`), 'none');
  assert.equal(decision('rm -f $HOME/notes.txt'), 'ask');
});

test('LOCALAPPDATA is followed like the other well-known variables', () => {
  assert.equal(decision('rm -rf "$LOCALAPPDATA/Temp/claude/x/scratchpad/chk"'), 'none');
  assert.equal(decision('rm -rf ${LOCALAPPDATA}/Programs/app'), 'ask');
  assert.match(reason('rm -rf ${LOCALAPPDATA}/Programs/app'), /C:\\Users\\me\\AppData\\Local\\Programs\\app/);
});

test('a quoted path that lands in temp whatever digits $$ or $PPID hold is left alone', () => {
  assert.equal(decision('rm -f "/tmp/a_$$" /tmp/"b_${$}"'), 'none');
  assert.equal(decision(`rm -f "${SCRATCH}/run-$PPID.log" "${SCRATCH}/p\${PPID}_$$"`), 'none');
  assert.equal(decision('S=/tmp/x; rm -f "$S/a_$$"'), 'none');
  assert.equal(decision('rm -f "/tmp/a_$$"*.txt'), 'none');
});

test('digits that fill a path outside temp, a path that leaves temp, or digits bash can split are still denied', () => {
  for (const cmd of ['rm -f "out_$$.log"', 'rm -rf "/tmp/$$/../../x"', 'rm -rf "/tmp/$!"', 'rm -rf "/tmp/x_${OUT}_$$"', 'rm -rf "/tmp/$(date +%s)"',
    'rm -rf "/tmp/$RANDOM"', 'rm -rf "/tmp/x$BASHPID"', 'rm -f /tmp/a_$$', 'IFS=0123456789; rm -rf /tmp/a$$b', "read I'FS' <<< 0123456789; rm -f /tmp/a$$b",
    "rm -rf '$TEMP/'\"$$\"", 'rm -rf \\$TEMP/"$$"', "p=' /c/data/victim'; rm -rf \"/tmp/$$\"$p"]) {
    assert.equal(decision(cmd), 'deny', cmd);
  }
  assert.equal(decision('PPID=/c/data; rm -rf "/c$PPID"'), 'ask');
});

test('digits never make up the temp folder itself', () => {
  const tmp = 'C:\\temp0';
  const probe = { exists: () => true, isIgnored: () => false };
  const result = decide({ command: 'rm -rf "/c/temp$PPID/victim"', cwd: PROJECT, home: 'C:\\Users\\me', tmpdirs: [tmp], env: { TEMP: tmp }, probe });
  assert.equal(result?.decision, 'deny');
});

test('a variable bash would split into more words, or a literal dollar beside a variable, is denied', () => {
  const spaced = { LOCALAPPDATA: 'C:/Users/John Doe/AppData/Local' };
  const probe = { exists: () => true, isIgnored: () => false };
  const read = (command: string) => decide({ command, cwd: PROJECT, home: 'C:\\Users\\me', tmpdirs: ['C:\\Users\\John Doe\\AppData\\Local\\Temp'], env: spaced, probe })?.decision ?? 'none';
  assert.equal(read('rm -rf $LOCALAPPDATA/Temp/probe'), 'deny');
  assert.equal(read('rm -rf "$LOCALAPPDATA/Temp/probe"'), 'none');
  for (const cmd of [`T="${SCRATCH}/x C:/data"; rm -rf $T`, 'IFS=/; S=/tmp/x; rm -rf $S', `S=${SCRATCH}; rm -rf '$HOME'$S`, 'rm -rf $\'C:\\\\data\'', 'rm -rf $"C:/data"']) {
    assert.equal(decision(cmd), 'deny', cmd);
  }
  assert.equal(decision(`T="${SCRATCH}/x y"; rm -rf "$T"`), 'none');
  assert.equal(decision('D=/tmp; N=\'x y\'; rm -rf $D/"$N"'), 'none');
  assert.equal(decision('GIFS=/tmp; rm -rf $GIFS/x'), 'none');
  assert.equal(decision('n=I; read -r "${n}FS" <<< :; S=/tmp/x; rm -rf $S'), 'deny');
  for (const cmd of ['n=IFS; declare "$n=:"; S=/tmp/x; rm -rf $S', 'n=IFS; printf -v "$n" :; S=/tmp/x; rm -rf $S', 'eval "$x"; S=/tmp/x; rm -rf $S', '. ./env.sh; S=/tmp/x; rm -rf $S']) {
    assert.equal(decision(cmd), 'deny', cmd);
  }
  for (const cmd of ['export S="$TEMP/x"; rm -rf $S', 'S=/tmp/x; printf "%s\\n" "$S"; rm -rf $S', 'S=/tmp/x; read -r -p "$S? " ok; rm -rf $S', 'local S=/tmp/x; rm -rf $S']) {
    assert.equal(decision(cmd), 'none', cmd);
  }
  assert.equal(read('rm -rf "$LOCALAPPDATA/Temp/probe"'), 'none');
  const bracketed = { LOCALAPPDATA: 'C:/Users/user[0]/AppData/Local' };
  const glob = decide({ command: 'rm -rf $LOCALAPPDATA/Temp/victim', cwd: PROJECT, home: 'C:\\Users\\me', tmpdirs: ['C:\\Users\\user[0]\\AppData\\Local\\Temp'], env: bracketed, probe });
  assert.equal(glob?.decision, 'deny');
});

test('a backslash before a line break joins the lines, as bash reads it', () => {
  assert.equal(decision('rm -rf "$TEMP/a\\\n/../../outside"'), 'ask');
  assert.equal(decision('rm -rf "/tmp/a\\\n/../../outside_$$"'), 'deny');
  assert.equal(decision('rm -rf /tmp/a\\\n/../../outside'), 'ask');
  assert.equal(decision('rm -rf /tmp/a \\\n  /tmp/b'), 'none');
});

test('variables that cannot be worked out are denied with a literal-path hint', () => {
  for (const cmd of ['rm -rf ${OUT}', 'for f in a b; do rm $f; done', 'M=$(date); rm -rf $M', 'S=/c/x rm -f $S/a', 'rm -rf ${OUT:-/tmp/x}']) {
    assert.equal(decision(cmd), 'deny', cmd);
    assert.match(reason(cmd), /literal/, cmd);
  }
});

test('a variable reassigned from a substitution is no longer trusted', () => {
  assert.equal(decision(`S=${SCRATCH}; S=$(pwd); rm -f $S/a`), 'deny');
});

test('command substitution targets are denied', () => {
  assert.equal(decision('rm -rf $(echo /tmp/x)'), 'deny');
  assert.equal(decision('rm -rf `cat list.txt`'), 'deny');
});

test('xargs rm is denied', () => {
  assert.equal(decision('find . -name "*.tmp" | xargs rm -f'), 'deny');
});

test('a wildcard in a folder name is denied', () => {
  assert.equal(decision('rm -f src/*/a.txt'), 'deny');
});

test('brace expansion is denied', () => {
  assert.equal(decision('rm -f a.{txt,log}'), 'deny');
});

test('a wildcard in the file name outside temp asks', () => {
  assert.equal(decision('rm -f src/*.bak'), 'ask');
});

test('relative targets follow a literal cd', () => {
  assert.equal(decision(`cd "${SCRATCH}/draft-g/cc" && rm -rf src && python stubs.py`), 'none');
  assert.equal(decision('cd src && rm a.ts'), 'ask');
  assert.match(reason('cd src && rm a.ts'), /C:\\workspace\\proj\\src\\a\.ts/);
});

test('relative targets after cd to an unknown path are denied', () => {
  assert.equal(decision('cd $UNKNOWN && rm -rf src'), 'deny');
  assert.equal(decision('cd - && rm a'), 'deny');
  assert.equal(decision('D=/c/x; cd $D && rm -rf src'), 'ask');
});

test('a cd inside a subshell does not leak out', () => {
  assert.equal(decision('(cd /tmp && rm -rf x); rm -f a.txt'), 'ask');
});

test('heredoc bodies are not read as commands', () => {
  assert.equal(decision("python - <<'PY'\nimport os\nos.system('rm -rf /')\nPY\necho done"), 'none');
  assert.equal(decision('cat <<EOF > notes.txt\nrm src/a.ts\nEOF'), 'none');
});

test('a here-string is not mistaken for a heredoc', () => {
  assert.equal(decision('grep x <<<word\nrm src/a.ts'), 'ask');
});

test('rm is recognized behind wrappers and paths', () => {
  for (const cmd of ['/bin/rm src/a.ts', '\\rm src/a.ts', 'command rm src/a.ts', 'sudo rm -f src/a.ts', 'timeout 30 rm src/a.ts', 'env A=1 rm src/a.ts', 'X=1 rm src/a.ts']) {
    assert.equal(decision(cmd), 'ask', cmd);
  }
});

test('rmdir is classified like rm', () => {
  assert.equal(decision('rmdir emptydir'), 'ask');
  assert.equal(decision('rmdir /tmp/emptydir'), 'none');
});

test('options and -- are not targets', () => {
  assert.equal(decision('rm -rf -- -weird'), 'ask');
  assert.match(reason('rm -rf -- -weird'), /-weird/);
  assert.equal(decision('rm -f'), 'none');
});

test('redirections are not targets', () => {
  assert.equal(decision('rm -f /tmp/a 2>/dev/null'), 'none');
  assert.equal(decision('rm -f /tmp/a >/dev/null 2>&1'), 'none');
  assert.equal(decision('rm -f /tmp/a &>/dev/null'), 'none');
});

test('home paths and unknown POSIX paths ask', () => {
  assert.equal(decision('rm -f ~/notes.txt'), 'ask');
  assert.match(reason('rm -f ~/notes.txt'), /C:\\Users\\me\\notes\.txt/);
  assert.equal(decision('rm -f /usr/local/x'), 'ask');
});

test('mixed temp and real targets ask about the real ones only', () => {
  assert.equal(decision('rm -f /tmp/a.txt src/b.ts'), 'ask');
  assert.match(reason('rm -f /tmp/a.txt src/b.ts'), /src\\b\.ts/);
  assert.doesNotMatch(reason('rm -f /tmp/a.txt src/b.ts'), /a\.txt/);
});

test('an unresolvable target wins over a real one', () => {
  assert.equal(decision('rm -f src/b.ts $X'), 'deny');
});

test('comments are ignored', () => {
  assert.equal(decision('echo hi # rm src/a.ts'), 'none');
});

test('a long list of real targets is shortened in the reason', () => {
  const cmd = `rm ${Array.from({ length: 8 }, (_, i) => `f${i}.txt`).join(' ')}`;
  assert.equal(decision(cmd), 'ask');
  assert.match(reason(cmd), /외 5개/);
});

test('hookOutput wraps a decision for PreToolUse', () => {
  const out = JSON.parse(hookOutput({ decision: 'ask', reason: 'r' }));
  assert.deepEqual(out, { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: 'r' } });
});

test('an ask carries every real target, with a path only where one file or folder is meant', () => {
  const r = run('rm -rf src/a.ts /opt/x "C:/workspace/proj/logs"/*.log', { exists: () => true });
  assert.equal(r.result?.decision, 'ask');
  assert.deepEqual(r.result?.targets, [
    { shown: 'C:\\workspace\\proj\\src\\a.ts', path: 'C:\\workspace\\proj\\src\\a.ts' },
    { shown: '/opt/x', path: null },
    { shown: 'C:\\workspace\\proj\\logs\\*.log', path: null },
  ]);
  assert.equal(run('rm -rf $(echo x)').result?.targets, undefined);
});

test('a wildcard right under a drive root is shown with one separator', () => {
  assert.equal(reason('rm -f /c/*.log'), '실제 파일 삭제: C:\\*.log');
});

test('a wildcard right under a root is read in that root, not in the current folder', () => {
  assert.equal(reason('rm -f C:/*.log', { cwd: TMP }), '실제 파일 삭제: C:\\*.log');
  assert.deepEqual(run('rm -f /*.log', { cwd: TMP }).result?.targets, [{ shown: '/*.log', path: null }]);
});

test('targets passed over without a decision are collected with the reason', () => {
  const skipped: Skipped[] = [];
  const probe = { exists: (p: string) => !p.endsWith('missing.txt'), isIgnored: (p: string) => /\\dist(\\|$)/.test(p) };
  const read = readBash('rm -f C:/Users/me/AppData/Local/Temp/x.txt .superpowers/a missing.txt dist/b.js', { cwd: PROJECT, home: 'C:\\Users\\me', tmpdirs: [TMP], env: {}, probe, skipped });
  assert.deepEqual(read.targets, []);
  assert.deepEqual(skipped, [
    { shown: 'C:\\Users\\me\\AppData\\Local\\Temp\\x.txt', why: 'temp' },
    { shown: 'C:\\workspace\\proj\\.superpowers\\a', why: 'superpowers' },
    { shown: 'C:\\workspace\\proj\\missing.txt', why: 'missing' },
    { shown: 'C:\\workspace\\proj\\dist\\b.js', why: 'build' },
  ]);
});

test('the temp folder itself with a trailing separator asks, a path inside it does not', () => {
  assert.equal(isInside('C:\\T\\', 'C:\\T'), false);
  assert.equal(isInside('C:\\T\\a\\', 'C:\\T'), true);
  assert.equal(isInside('C:\\', 'C:\\'), false);
  assert.equal(isInside('C:\\a', 'C:\\'), true);
  assert.equal(decision('rm -rf "$TEMP/"'), 'ask');
  assert.equal(decision('rm -rf "$TEMP\\\\"'), 'ask');
  assert.equal(decision('rm -rf "$TEMP/x/"'), 'none');
  assert.equal(decision('rm -f "$TEMP//"probe.*'), 'none');
});

test('a case pattern is no subshell close, so a cd inside the case stays inside the subshell', () => {
  const command = 'cd /c/x; ( case $y in a) cd /tmp;; esac ); rm -rf src';
  assert.equal(decision(command), 'ask');
  assert.match(reason(command), /C:\\x\\src/);
});

test('an assignment inside a subshell does not leak out', () => {
  assert.equal(decision('T=/tmp/a; (T=/c/real); rm -rf "$T"'), 'none');
  assert.equal(decision('T=/c/real; (T=/tmp/a); rm -rf "$T"'), 'ask');
});

test('an assignment in a pipeline or in the background may or may not stay', () => {
  assert.equal(decision('T=/c/real; echo | T=/tmp/x; rm -rf "$T"'), 'ask');
  assert.equal(decision('T=/c/real; echo | export T=/tmp/x; rm -rf "$T"'), 'ask');
  assert.equal(decision('T=/c/real; T=/tmp/x & rm -rf "$T"'), 'ask');
  assert.equal(decision('T=/c/real; T=/tmp/x && echo hi & rm -rf "$T"'), 'ask');
  assert.equal(decision('cd /c/real; cd /tmp/x && echo hi & rm -rf src'), 'ask');
});

test('a case pattern word is no command, and keywords chained in one command each open or close their block', () => {
  assert.equal(decision('cd /c/x; case $y in cd) echo;; esac; rm -rf src'), 'ask');
  assert.equal(decision('cd /tmp/a && case $y in cd) echo;; esac && rm -rf src'), 'none');
  assert.equal(decision('cd /tmp/a && case $y in if) echo;; esac && rm -rf src'), 'none');
});

test('an assignment that may not run keeps the value from before it', () => {
  assert.equal(decision('T=/c/real; false && T=/tmp/x; rm -rf "$T"'), 'ask');
  assert.equal(decision('T=/c/real; false &&\nT=/tmp/x; rm -rf "$T"'), 'ask');
  assert.equal(decision('T=/c/real; test -d x || T=/tmp/x && rm -rf "$T"'), 'ask');
  assert.equal(decision('T=/c/real; test -d x && T=/tmp/x && rm -rf "$T"'), 'none');
  assert.equal(decision('T=$(pwd); false && T=/tmp/x; rm -rf "$T"'), 'deny');
  assert.equal(decision('T=/tmp/x; true && T=/c/real && false && T=/tmp/y; rm -rf "$T"'), 'ask');
});

test('an assignment in a && line with no value before keeps its value, as the logs need', () => {
  assert.equal(decision(`cd /c/workspace/proj && S="${SCRATCH}"; rm -rf "$S/x"`), 'none');
  assert.equal(decision('false && P=/tmp/; rm -rf "${P}src"'), 'none');
});

test('an assignment in a block or after || with no value before may leave the variable empty', () => {
  assert.equal(decision('if false; then P=/tmp/; fi; rm -rf "${P}src"'), 'ask');
  assert.equal(decision('test -d x || P=/tmp/; rm -rf "${P}src"'), 'ask');
  assert.equal(decision('f() { T=/tmp/x/; }; f; rm -rf "${T}src"'), 'ask');
  assert.equal(decision('case $y in a) T=/tmp/a/;; b) T=/tmp/b/;; esac; rm -rf "${T}src"'), 'ask');
  assert.equal(decision('if [ x ]; then false && P=/tmp/; rm -rf "${P}src"; fi'), 'ask');
  assert.equal(decision('if [ x ]; then false && P=/tmp/; else P=/tmp/2/; fi; rm -rf "${P}src"'), 'ask');
});

test('if and else branches each start from the state before them, also over several lines', () => {
  assert.equal(decision('if [ x ]; then T=/tmp/a; else T=/tmp/b; fi; rm -rf "$T"'), 'none');
  assert.equal(decision('if [ x ]; then T=/tmp/a; fi; rm -rf "$T/x"'), 'ask');
  assert.equal(decision('T=/tmp/a\nif [ -n "$x" ]\nthen\n  T=/tmp/b\nfi\nrm -rf "$T"'), 'none');
  assert.equal(decision('if [ -n "$x" ]\nthen\n  T=/tmp/a\nelif [ y ]\nthen\n  T=/tmp/b\nelse\n  T=/c/real\nfi\nrm -rf "$T"'), 'ask');
  assert.equal(decision('if [ x ]; then if [ y ]; then T=/tmp/a; else T=/tmp/b; fi; else T=/tmp/c; fi; rm -rf "$T"'), 'none');
  assert.equal(decision('cd /tmp; PWD=/c/real; if true; then :; fi; rm -rf "$PWD"'), 'ask');
});

test('a cd may fail, so only commands chained to it by && run in the new folder', () => {
  const missing = { exists: (p: string) => !/\\Temp\\[abw]$/.test(p) };
  const command = 'cd /c/proj; [ -d /tmp/w ] && cd /tmp/w; rm -rf src';
  assert.equal(decision(command), 'ask');
  assert.match(reason(command), /C:\\proj\\src/);
  assert.equal(decision('cd /tmp/w && rm -rf src'), 'none');
  assert.equal(decision('cd /tmp/w && rm -rf src; rm -rf other', missing), 'ask');
  assert.equal(decision('cd /tmp/w; rm -rf src', missing), 'ask');
  assert.equal(decision('if [ x ]; then cd /tmp/a; else cd /tmp/b; fi; rm -rf out', missing), 'ask');
  assert.equal(decision('if [ x ]; then cd /tmp/a && rm -rf out; else cd /tmp/b && rm -rf out; fi'), 'none');
  assert.equal(decision('cd /tmp/a && T=/tmp/b; rm -rf "$T"'), 'none');
  assert.equal(decision('! cd /tmp/w && rm -rf src'), 'ask');
  assert.equal(decision('cd /tmp/w && for i in 1; do rm -rf src; done'), 'none');
  assert.equal(decision('cd /tmp/w && if [ x ]; then rm -rf src; fi'), 'none');
  assert.equal(decision('cd /tmp/a && case $y in cd|if) echo;; esac && rm -rf src'), 'none');
});

test('a plain cd or pushd with one existing folder argument succeeds', () => {
  for (const command of [
    'cd /tmp/w; rm -rf src',
    'cd /tmp/w && rm -rf src; rm -rf other',
    'cd /tmp/w || exit 1; rm -rf src',
    'if [ x ]; then cd /tmp/a; else cd /tmp/b; fi; rm -rf out',
    'pushd /tmp/w; rm -rf "$PWD/src"',
  ]) assert.equal(decision(command), 'none', command);
  for (const command of [
    'test -n "$CI" && cd /tmp/w; rm -rf src',
    'git pull && cd /tmp/w; rm -rf src',
    'cd /tmp/a /c/real; rm -rf src',
    'cd -P /tmp/w; rm -rf src',
    'cd -- /tmp/w; rm -rf src',
    'D=/tmp/a; true && D=/tmp/b; cd "$D"; rm -rf src',
  ]) assert.equal(decision(command, { isFolder: (p) => p !== TMP + '\\b' }), 'ask', command);
  const file = run('cd /c/notes.md; rm -rf src', { isFolder: (p) => p !== 'C:\\notes.md' });
  assert.equal(file.result?.decision, 'ask');
  assert.ok(file.result?.targets?.some((target) => target.path === PROJECT + '\\src'));
  assert.notEqual(decision('cd /c/real; pushd; rm -rf x'), 'none');
  assert.equal(decision('T=$(mktemp -d) && { cd "$T"; rm -rf out; }'), 'ask');
});

test('with CDPATH set, a cd to a bare relative name may land anywhere', () => {
  assert.equal(decision('cd w; rm -rf src', { cwd: TMP }), 'none');
  assert.equal(decision('cd w; rm -rf src', { cwd: TMP, env: { CDPATH: '/c/real' } }), 'deny');
  assert.equal(decision('CDPATH=/c/real; cd w; rm -rf src', { cwd: TMP }), 'deny');
  assert.equal(decision('cd ./w; rm -rf src', { cwd: TMP, env: { CDPATH: '/c/real' } }), 'none');
  assert.equal(decision('cd ../Temp/w; rm -rf src', { cwd: TMP, env: { CDPATH: '/c/real' } }), 'none');
  assert.equal(decision('cd /tmp/w; rm -rf src', { env: { CDPATH: '/c/real' } }), 'none');
});

test('pipelines, subshells and function definitions keep the enclosing && chain open', () => {
  const missing = { exists: (p: string) => p !== TMP + '\\w' && p !== 'C:\\real' };
  for (const command of [
    'cd /tmp/w && echo a | tail -1 && rm f.txt',
    'cd /tmp/w && (echo a) && rm f.txt',
    'cd /tmp/w && echo a |& tail && rm f.txt',
    'cd /tmp/w && (cd sub && echo $(date)) && rm f.txt',
    'cd /tmp/w && f() { echo; } && rm f.txt',
  ]) assert.equal(decision(command, missing), 'none', command);
  for (const command of [
    'cd /c/real && echo a | tail -1; rm f.txt',
    'false || cd /tmp/w && echo a | tail; rm f.txt',
    'cd /tmp/w && echo | cd /c/real && rm f',
    '(cd /tmp/w && rm a); rm b',
    'cd /tmp/w && (echo a); rm f.txt',
  ]) assert.equal(decision(command, missing), 'ask', command);
  assert.equal(decision('T=/c/real; (T=/tmp/a) && rm -rf "$T"'), 'ask');
});

test('a function with an if body may leave its variables unset', () => {
  assert.equal(decision('f() if true; then T=/tmp/a/; else T=/tmp/b/; fi; rm -rf "${T}src"'), 'ask');
  assert.equal(decision('f() { T=/tmp/x/; }; f; rm -rf "${T}src"'), 'ask');
});

test('a function body runs later, so values it reads from variables are unknown', () => {
  assert.equal(decision('D=/tmp/a; f() { T="$D"; }; D=/c/real; f; rm -rf "$T"'), 'deny');
  assert.equal(decision('T=/tmp/a; for i in 1 2; do rm -rf "$T"; for T in /c/real; do :; done; done'), 'deny');
  assert.equal(decision('T=/tmp/a; for i in 1 2; do (for T in /c/real; do :; done); rm -rf "$T"; done'), 'none');
  assert.equal(decision('T=/tmp/a; for i in 1 2; do rm -rf "$T"; (for T in /c/real; do :; done); done'), 'none');
  assert.equal(decision('T=/tmp/a; for i in 1 2; do (select T in /c/real; do break; done); rm -rf "$T"; done'), 'none');
});

test('case arms reached by ;& or ;;& may also start from the state before the case', () => {
  assert.equal(decision('T=/c/real; case $y in a) T=/tmp/a;;& b) rm -rf "$T";; esac'), 'ask');
  assert.equal(decision('T=/c/real; case $y in a) T=/tmp/a;& b) rm -rf "$T";; esac'), 'ask');
});

test('a value set later in a loop body is possible from the start of the body', () => {
  assert.equal(decision('T=/tmp/a; for i in 1 2; do rm -rf "$T"; T=/c/real; done'), 'ask');
  assert.equal(decision('for i in 1 2; do T=/tmp/x; rm -rf "$T"; done'), 'none');
  assert.equal(decision('for i in 1 2; do rm -rf "$T/x"; T=/tmp/a; done'), 'ask');
  assert.equal(decision('A=/tmp/a/b/c; for i in 1 2 3 4; do rm -rf "$A"; A="$A/.."; done'), 'deny');
  assert.equal(decision('cd /tmp/a && for i in 1 2; do rm -rf out; pushd /c/real; done'), 'ask');
  assert.equal(decision('D=/tmp/a; cd /tmp/s && for i in 1 2 3; do rm -rf out; cd "$D"; D=/c/real; done'), 'deny');
  assert.equal(decision('for i in 1 2; do T=/c/real; break; T=/tmp/x; done; rm -rf "$T"'), 'ask');
  assert.equal(decision('for i in 1; do cd /tmp/a; done; rm -rf out'), 'ask');
  assert.equal(decision('while read d; do cd "$d"; done; rm -rf out'), 'deny');
});

test('a subshell in a loop body leaves the next pass and the end of the loop as they were', () => {
  assert.equal(decision('for i in 1 2; do (cd sub && make); done; rm -rf build'), 'ask');
  assert.equal(decision('for i in 1 2; do (cd sub && make); rm -rf build; done'), 'ask');
  assert.equal(decision('for d in a b; do (cd "$d" && make); done; rm -rf build'), 'ask');
  assert.equal(decision('T=/tmp/a; for i in 1 2; do (T="$T/x"); done; rm -rf "$T"'), 'none');
  assert.equal(decision('T=/tmp/a; for i in 1 2; do (T=/c/real); rm -rf "$T"; done'), 'none');
});

test('more than eight possible values or paths is a value that cannot be worked out', () => {
  const nine = ['T=/tmp/0', ...Array.from({ length: 8 }, (_, i) => `if [ x ]; then T=/tmp/${i + 1}; fi`), 'rm -rf "$T"'].join('; ');
  assert.equal(decision(nine), 'deny');
  assert.equal(decision('A=/tmp/a; x || A=/tmp/b; x || A=/tmp/c; B=1; x || B=2; x || B=3; rm -rf "$A/$B"'), 'deny');
  assert.equal(decision('A=/tmp/a; x || A=/tmp/b; B=1; x || B=2; rm -rf "$A/$B"'), 'none');
});

test('a block after && or || may not run, while a group on its own always runs', () => {
  assert.equal(decision('T=/c/real; false && if true; then T=/tmp/a; else T=/tmp/b; fi; rm -rf "$T"'), 'ask');
  assert.equal(decision('T=/c/real; false && { T=/tmp/a; }; rm -rf "$T"'), 'ask');
  assert.equal(decision('false && { P=/tmp/; }; rm -rf "${P}src"'), 'ask');
  assert.equal(decision('false && if true; then P=/tmp/; else P=/tmp/2/; fi; rm -rf "${P}src"'), 'ask');
  assert.equal(decision('T=/c/real; true || { T=/tmp/a; }; rm -rf "$T"'), 'ask');
  assert.equal(decision('T=$(pwd); { T=/tmp/x; }; rm -rf "$T"'), 'none');
  assert.equal(decision('function f { T=/tmp/x/; }; rm -rf "${T}src"'), 'ask');
});

test('a folder or file mktemp makes in the temp folder is read as a new name inside it', () => {
  assert.equal(decision('T=$(mktemp -d); echo hi > "$T/a"; rm -rf "$T"'), 'none');
  assert.equal(decision('T="$(mktemp -d -t probe.XXXXXX)" && rm -rf "$T/k"'), 'none');
  assert.equal(decision('T=$(mktemp --suffix=.json); rm -f "$T"'), 'none');
  assert.equal(decision('d=$(mktemp -d); stage_kit "$d/k" && ls "$d/k"; rm -rf "$d"'), 'none');
  assert.equal(decision('T=$(mktemp -d) && cd "$T" && rm -rf out'), 'none');
  assert.equal(decision('T=$(mktemp -d); rm -rf "$T"', { env: { TMPDIR: '/c/Users/me/AppData/Local/Temp' } }), 'none');
  assert.equal(decision('T=$(mktemp -d); rm -rf "$T/.."'), 'ask');
  assert.equal(decision('T=$(mktemp -d); rm -rf "$T/../../x"'), 'ask');
  const skipped: Skipped[] = [];
  readBash('T=$(mktemp -d) && rm -rf "$T/k"', { cwd: PROJECT, home: 'C:\\Users\\me', tmpdirs: [TMP], env: {}, probe: { exists: () => true, isIgnored: () => false }, skipped });
  assert.deepEqual(skipped, [{ shown: `${TMP}\\<mktemp>\\k`, why: 'temp' }]);
});

test('mktemp may fail and leave the variable empty, unless the use is chained to it by &&', () => {
  assert.equal(decision('T=$(mktemp -d); rm -rf "${T}src"'), 'ask');
  assert.equal(decision('T=$(mktemp -d) && rm -rf "${T}src"'), 'none');
  assert.equal(decision('export T=$(mktemp -d) && rm -rf "${T}src"'), 'ask');
  assert.equal(decision('T=$(mktemp -d); cd "$T"; rm -rf out'), 'ask');
  assert.equal(decision('rm -rf ""'), 'none');
  assert.equal(decision('T=; rm -rf "$T"'), 'none');
  assert.equal(decision('T=/c/real; false && T=$(mktemp -d); rm -rf "$T"'), 'ask');
  assert.equal(decision('T=$(mktemp -d) U=$(date) && rm -rf "${T}src"'), 'ask');
  assert.equal(decision('for i in 1 2; do rm -rf "${T}src"; T=$(mktemp -d); done'), 'ask');
  assert.equal(decision('T=$(mktemp -d -t probe.XXXXXX.json) && rm -f "$T"'), 'none');
  assert.equal(decision('T=$(mktemp --tmpdir probe.XXXXXX.json) && rm -f "$T"'), 'none');
});

test('an unconditional mktemp assignment replaces the prior value even on failure', () => {
  assert.equal(decision('T=/c/real; T=$(mktemp -d); rm -rf "$T"'), 'none');
  assert.equal(decision('T=/c/real; true && T=$(mktemp -d); rm -rf "$T"'), 'ask');
});

test('a mktemp placeholder cannot be part of a path with a different prefix', () => {
  for (const command of [
    'T=$(mktemp -d) && rm -rf "./$T/../../../sibling"',
    'T=$(mktemp -d) && rm -rf "x$T/../../../sibling"',
    'T=$(mktemp -d) && cd "./$T" && rm -rf ../../../sibling',
  ]) assert.equal(decision(command), 'deny', command);
  assert.equal(decision('T=$(mktemp -d); echo hi > "$T/a"; rm -rf "$T"'), 'none');
  assert.equal(decision('T=$(mktemp -d) && cd "$T" && rm -rf out'), 'none');
});

test('unsupported Bash writes make only mktemp assignments to that name unknown', () => {
  for (const command of [
    'T=$(mktemp -d); read T; rm -rf "$T"',
    'T=$(mktemp -d) && read T && rm -rf "$T"',
    'T=$(mktemp -d); while read T; do rm -rf "$T"; done',
    'T=$(mktemp -d); while true; do read T; rm -rf "$T"; done',
    'T=$(mktemp -d); printf -v T "%s" /c/real; rm -rf "$T"',
    'T=$(mktemp -d); mapfile T < x; rm -rf "$T"',
    'T=$(mktemp -d); T+=/../../real; rm -rf "$T"',
    'T=$(mktemp -d); unset T; rm -rf "$T"',
    'T=$(mktemp -d); readarray T < x; rm -rf "$T"',
    'T=$(mktemp -d); read -a T; rm -rf "$T"',
    'REPLY=$(mktemp -d); read; rm -rf "$REPLY"',
    'MAPFILE=$(mktemp -d); mapfile < x; rm -rf "$MAPFILE"',
    'T=$(mktemp -d); T[0]+=/../../real; rm -rf "$T"',
    'T=$(mktemp -d); let "T=1"; rm -rf "$T"',
    'T=$(mktemp -d); (( T += 1 )); rm -rf "$T"',
    'T=$(mktemp -d); echo "$((T=1))"; rm -rf "$T"',
    'T=$(mktemp -d); declare -n r=T; r=/c/real; rm -rf "$T"',
    'T=$(mktemp -d) && U="$T" && read U && rm -rf "$U"',
    'T=$(mktemp -d) && cd "$T" && read PWD && rm -rf "$PWD"',
    ...['declare', 'typeset', 'local', 'export', 'readonly'].map((name) => 'T=$(mktemp -d); ' + name + ' T; rm -rf "$T"'),
  ]) assert.equal(decision(command), 'deny', command);
  for (const command of [
    'T=$(mktemp -d) && rm -rf "$T"',
    'T=$(mktemp -d); echo hi > "$T/a"; rm -rf "$T"',
    'd=$(mktemp -d); stage_kit "$d/k" && ls "$d/k"; rm -rf "$d"',
    'T=$(mktemp -d); read U; rm -rf "$T"',
    'T=$(mktemp -d); echo T+=x; rm -rf "$T"',
    'REPLY=$(mktemp -d); read -a U; rm -rf "$REPLY"',
    'T=/tmp/a; read T; rm -rf "$T"',
    'T=$(mktemp -d); let "U=1"; rm -rf "$T"',
    'T=$(mktemp -d); echo "$((T+1))"; rm -rf "$T"',
  ]) assert.equal(decision(command), 'none', command);
});

test('mktemp cannot be inferred after Bash lookup-table or dynamic nameref changes', () => {
  for (const command of [
    'BASH_CMDS[mktemp]=/c/evil/x; T=$(mktemp -d) && rm -rf "$T"',
    'BASH_ALIASES[mktemp]=echo; T=$(mktemp -d) && rm -rf "$T"',
    'X=TMP; declare -n r=${X}DIR; r=/c/x; T=$(mktemp -d) && rm -rf "$T/../sibling"',
  ]) assert.equal(decision(command), 'deny', command);
  assert.equal(decision('T=$(mktemp -d) && rm -rf "$T"'), 'none');
});

test('bash writes through fd names, getopts, wait -p, coproc, := defaults and subscripts make a mktemp name unknown', () => {
  for (const command of [
    'T=$(mktemp -d); exec {T}>/dev/null; rm -rf "$T"',
    'T=$(mktemp -d); getopts ab T; rm -rf "$T"',
    'T=$(mktemp -d); wait -n -p T; rm -rf "$T"',
    'T=$(mktemp -d); wait -p T; rm -rf "$T"',
    'T=$(mktemp -d); coproc T { :; }; rm -rf "$T"',
    'T=$(mktemp -d); : "${T:=/c/real}"; rm -rf "$T"',
    'T=$(mktemp -d); : "${T=/c/real}"; rm -rf "$T"',
    'T=$(mktemp -d); x[T=1]=2; rm -rf "$T"',
    'T=$(mktemp -d); echo ${x[T=1]}; rm -rf "$T"',
  ]) assert.equal(decision(command), 'deny', command);
  for (const command of [
    'T=$(mktemp -d); exec {U}>/dev/null; rm -rf "$T"',
    'T=$(mktemp -d); getopts ab U; rm -rf "$T"',
    'T=$(mktemp -d); echo "${T:-x}"; rm -rf "$T"',
    'T=$(mktemp -d); echo ${x[1]}; rm -rf "$T"',
  ]) assert.equal(decision(command), 'none', command);
});

test('a nameref declared without a target makes mktemp unknown', () => {
  for (const command of [
    'X=TMP; declare -n r; r=${X}DIR; r=/c/x; T=$(mktemp -d) && rm -rf "$T/../sibling"',
    'X=TMP; local -n r; r=${X}DIR; r=/c/x; T=$(mktemp -d) && rm -rf "$T/../sibling"',
    'X=TMP; typeset -n r; r=${X}DIR; r=/c/x; T=$(mktemp -d) && rm -rf "$T/../sibling"',
  ]) assert.equal(decision(command), 'deny', command);
  assert.equal(decision('declare r; T=$(mktemp -d) && rm -rf "$T"'), 'none');
});

test('an arithmetic command keeps the assignments it makes', () => {
  assert.notEqual(decision('T=/tmp/a; ((T=5)); rm -rf "$T"'), 'none');
  assert.notEqual(decision('T=/tmp/a; for ((T=0;T<1;T++)); do :; done; rm -rf "$T"'), 'none');
  assert.equal(decision('for ((i=0;i<3;i++)); do rm -rf /tmp/x$i; done'), 'none');
  assert.equal(decision('T=/tmp/a; (T=/c/real); rm -rf "$T"'), 'none');
});

test('a mktemp result a loop pass sets may also be empty at the next pass', () => {
  assert.equal(decision('T=/tmp/a; for i in 1 2; do rm -rf "${T}src"; T=$(mktemp -d); done'), 'ask');
});

test('a mktemp text that bash keeps as plain text is a plain name', () => {
  assert.notEqual(decision("T='$(mktemp -d)'; rm -rf \"$T\""), 'none');
  assert.notEqual(decision('T="\\$(mktemp -d)"; rm -rf "$T"'), 'none');
});

test('mktemp is trusted only alone, with known options, a plain name and the usual temp folder', () => {
  for (const command of [
    'T=$(mktemp foo.XXXX); rm -rf "$T"',
    'T=$(mktemp -p /c/x -d); rm -rf "$T"',
    'T=$(mktemp --tmpdir=/c/x -d); rm -rf "$T"',
    "T=$(mktemp -d --suffix=' *'); rm -rf $T",
    'T=$(mktemp -d; rm -rf /c/real); rm -rf "$T"',
    'T=$(mktemp -d\nrm -rf /c/real); rm -rf "$T"',
    'T=$(mktemp -d)x; rm -rf "$T"',
    'T=$(mktemp -d $X); rm -rf "$T"',
    'TMPDIR=/c/x; T=$(mktemp -d); rm -rf "$T"',
    'T=$(mktemp -d); unset TMPDIR; rm -rf "$T"',
    'T=$(mktemp -d); export TMPDIR=/c/x; rm -rf "$T"',
    'T=$(mktemp -d -t invalid); rm -rf "$T"',
    'T=$(mktemp -d -t probe.XX); rm -rf "$T"',
    'mktemp() { echo /c/real; }; T=$(mktemp -d); rm -rf "$T"',
    'alias mktemp=echo; T=$(mktemp -d); rm -rf "$T"',
    'PATH=/c/evil:$PATH; T=$(mktemp -d); rm -rf "$T"',
    'hash -p /c/evil/mk mktemp; T=$(mktemp -d); rm -rf "$T"',
    'T=$(mktemp -t probe.XXXXXX.json --suffix=.x); rm -f "$T"',
  ]) assert.equal(decision(command), 'deny', command);
  assert.equal(decision('T=$(mktemp -d); rm -rf "$T"', { env: { TMPDIR: '/c/x' } }), 'deny');
  assert.equal(decision('T=$(mktemp -d); rm -rf "$T"', { env: { TMPDIR: 'rel' } }), 'deny');
});

test('a mktemp path or a folder under one is handed to a nested shell as unknown', () => {
  const read = (command: string) => readBash(command, { cwd: PROJECT, home: 'C:\\Users\\me', tmpdirs: [TMP], env: {}, probe: { exists: () => true, isIgnored: () => false } });
  assert.ok(read('T=$(mktemp -d) && sh -c "rm -rf $T"').shells[0].args.includes(null));
  assert.equal(read('T=$(mktemp -d) && cd "$T" && cmd //c "dir"').shells[0].cwd, null);
});
