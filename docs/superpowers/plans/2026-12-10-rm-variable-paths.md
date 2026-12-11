# rm 가드: 변수 경로와 세션이 만든 파일 판정 넓히기 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `mktemp`·`Join-Path`로 받은 변수 경로를 읽어 막음을 줄이고, 조건부 대입·`cd`의 빈틈을 막고, 서브에이전트·`cp`·변수·`cd`로 만든 파일도 "세션이 만든 파일"로 인정해 Jev까지 보낸다.

**Architecture:** Bash 판독기(`src/rm/guard.ts`)는 변수와 현재 폴더를 "가능한 값 목록"(`string[] | null`)으로 바꾸고, 조건부 실행(`&&`·`||`·`if`·`case`·`{}`·반복문·서브셸·파이프라인)을 그 목록의 합집합으로 읽는다. `mktemp`는 임시 폴더 안의 자리 표시 경로 `<mktemp>`로, PowerShell `Join-Path`는 READER가 낸 두 값을 TS에서 합쳐 지금 판정에 그대로 태운다. 사실 수집(`src/rm/facts.ts`)은 셸 호출 하나를 순서대로 걸으며 변수·`cd`를 따라가는 walker를 두고, 서브에이전트 기록을 주 기록과 시간순으로 합친다.

**Tech Stack:** TypeScript (strict, ESM), Node ≥ 18, node:test + tsx, PowerShell(정적 파서·바인더, 시험은 실제 PowerShell)

**Spec:** `docs/superpowers/specs/2026-12-10-rm-variable-paths-design.md`

## Global Constraints

- 실제 파일을 지우는 명령이 묻지 않고 통과하면 실패다. 값을 확실히 알 때만 경로를 풀고, 애매하면 모르는 값(막음)이나 물음으로 남긴다.
- 지금 통과하거나 묻는 명령이 막음으로 바뀌면 안 된다. 예외: 값 조합이 8개를 넘을 때, `mktemp`·`Join-Path`를 인정하지 않는 꼴(원래도 막음), 그리고 반복문 몸통에서 바뀌는 변수로 다시 대입하거나 `cd`하는 꼴(`A="$A/.."`, 반복마다 값이 달라져 셀 수 없다)과 함수 몸통에서 변수를 읽는 대입·`cd`(부르는 시점의 값을 모른다). 둘 다 0.6.4가 차례로 읽어 실제 대상을 놓칠 수 있던 꼴이다(계획 검토 Codex F5·R6, 제미나이 G7, 내 판단). 통과가 물음으로 바뀌는 것은 허용한다(`cd`·`mktemp`가 실패할 수 있는 꼴, 사용자 결정 2026-12-10).
  - 셸 인자로 넘기는 값이 여러 개면 알 수 없는 값이다(`D=/tmp/a; [ -n "$X" ] && D=/tmp/b; bash -c "rm -rf $D/out"`).
  - 서브셸에서만 대입한 이름을 밖에서 읽으면 알 수 없는 값이다(`(T=/tmp/a); rm -rf "$T"`).
  - 반복문 안의 상대 경로 `cd`, `popd`, 인자 없는 `pushd`는 현재 폴더를 알 수 없는 값으로 만든다.
- 훅 시간 예산은 그대로: 15초 제한, 읽기 9초(`READ_BUDGET_MS`), 사실 수집 5초(`FACTS_BUDGET_MS`), Jev 12초(`JEV_PATH_BUDGET_MS`).
- 값 조합 상한 `MAX_CHOICES = 8`(변수 값 × 폴더 후보, 합집합 크기 모두).
- 자리 표시 이름은 정확히 `<mktemp>`(`MKTEMP_NAME`).
- 서브에이전트 id는 `^[A-Za-z0-9_-]+$`일 때만 쓴다. 기록 크기 제한 32 MiB(`SESSION_LOG_MAX_BYTES`)는 파일마다.
- 주석은 코드만 봐서는 알 수 없는 이유에만, 영어로. 코드 재진술·변경 이력·섹션 구분선 금지.
- 커밋 메시지는 저장소 관례(`fix(rm): …`, `feat(rm): …`, `docs: …`, `chore: version 0.7.0`, 영어 문장형), 끝에 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. 브랜치 `feat/rm-variable-paths`.
- 시험 하나 돌리기: `node --import tsx --import ./test/isolate-home.ts --test --test-name-pattern "<이름 일부>" test/<파일>.test.ts`. 전체: `npm test`, 타입: `npm run typecheck`.
- PowerShell 시험은 기존처럼 `{ skip }`(Windows에서만)과 실제 PowerShell(`realPowerShell`)로 돈다.

## Review Focus

1. **`T=$(mktemp -d)` 뒤 `..`로 임시 폴더를 벗어나는 경로**(`"$T/../../x"`): 자리 표시가 정규화로 사라진 뒤 실제 폴더를 가리키면 물어야 한다. → Task 4 시험
2. **여러 줄 `if`(`then`·`else`·`fi`가 각자 줄)와 if/else 양쪽 대입**: 줄바꿈으로 나뉜 키워드를 블록으로 읽어, 양쪽이 모두 임시면 통과, 한쪽이라도 실제면 물음. → Task 3 시험
3. **함수 정의 몸통의 대입**(`f() { T=/tmp/x/; }; f; rm -rf "${T}src"`): 몸통이 실행됐는지 모르므로 빈 값 쪽(`./src`)까지 판정해 물어야 한다. → Task 3 시험
4. **로그의 흔한 꼴이 그대로인지**: `cd /tmp/w && rm -rf src`(통과), `cd X && S="<임시>"; rm -rf "$S/x"`(통과 16건), `d=$(mktemp -d); …; rm -rf "$d"`(통과). → Task 3·4 시험, Task 8 재생
6. **실패할 수 있는 `cd`·`mktemp`**. `cd X; rm -rf rel`에서 `cd`의 성공을 확인할 수 없으면 원래 폴더도 판정한다. `mktemp`가 실패하면 변수가 빈 문자열이 된다(`"${T}src"` → `./src`). `&&`로 이어진 명령은 성공했을 때의 값으로 읽는다. → Task 3·4 시험
5. **서브에이전트 id에 경로 문자**(`agent_id: "../x"`): 다른 기록을 읽지 않고 주 기록만으로 판정해야 한다. → Task 7 시험

---

### Task 1: 임시 폴더 끝 구분자 빈틈 (`isInside`)

**Files:**
- Modify: `src/rm/targets.ts:25-46` (`isInside`, `judgePath`)
- Test: `test/rm-guard.test.ts`, `test/rm-powershell.test.ts`

**Interfaces:**
- Produces: `isInside(child, parent)`와 `judgePath`의 동작만 바뀐다(시그니처 그대로).

- [ ] **Step 1: 실패하는 시험 쓰기**

`test/rm-guard.test.ts` (import에 `isInside`를 `../src/rm/targets.js`에서 추가):

```ts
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
```

`test/rm-powershell.test.ts`:

```ts
test('the temp folder itself with a trailing backslash asks', { skip }, async () => {
  assert.equal((await read('Remove-Item -Recurse "$env:TEMP\\"')).targets.length, 1);
});
```

- [ ] **Step 2: 실패 확인**

Run: `node --import tsx --import ./test/isolate-home.ts --test --test-name-pattern "trailing" test/rm-guard.test.ts test/rm-powershell.test.ts`
Expected: FAIL (`isInside('C:\\T\\', 'C:\\T')`가 `true`, `decision`이 `'none'`)

- [ ] **Step 3: `isInside`에서 `child` 끝의 `\`를 떼고 비교한다**

`parent`와 똑같이 끝의 `\`를 모두 뗀다(드라이브 루트도: `isInside('C:\\', 'C:\\')`는 `'c:'`가 `'c:\\'`로 시작하지 않아 거짓, `isInside('C:\\a', 'C:\\')`는 참). `judgePath`의 좁은 패턴 예외(`p`가 임시 폴더 자체와 같음)도 `p`의 끝 `\`를 뗀 값으로 비교해, `rm -f "$TEMP//"probe.*`가 지금처럼 통과하게 한다.

- [ ] **Step 4: 통과 확인**

Run: 위 명령, 그리고 `npm test`
Expected: PASS, 기존 시험 모두 PASS

- [ ] **Step 5: 커밋**

```bash
git add src/rm/targets.ts test/rm-guard.test.ts test/rm-powershell.test.ts
git commit -m "fix(rm): read the temp folder with a trailing separator as the temp folder itself"
```

---

### Task 2: Bash 값 목록 — 변수와 현재 폴더를 가능한 값 여러 개로, 서브셸·`case`·파이프라인

이 Task는 표현을 바꾸고 기존 빈틈 셋(서브셸 대입, `case`의 `)`, 파이프라인·백그라운드 대입)만 고친다. `&&`·`||`·블록의 조건부 규칙은 Task 3이다.

**Files:**
- Modify: `src/rm/guard.ts` (타입, `expand`, `assign`, `classify`, `locate`, `readBash` 루프)
- Test: `test/rm-guard.test.ts`

**Interfaces:**
- Produces (모두 `guard.ts` 안, 내보내지 않음):
  - `type Values = string[] | null` — `null`은 모르는 값
  - `type Vars = Map<string, Values>`
  - `type State = { vars: Vars; cwds: Values }`
  - `const MAX_CHOICES = 8`
  - `union(...all: Values[]): Values` — 하나라도 `null`이면 `null`, 중복 제거, 8개 넘으면 `null`
  - `merge(states: State[]): State` — 이름마다 `union`. 어떤 상태에 없는 이름은 그 상태에서 `['']`(빈 문자열)로 본다. `cwds`도 `union`. `PWD`는 다른 변수와 똑같이 합친다(`cwds`로 덮어쓰지 않는다: `PWD=/c/real`처럼 손으로 넣은 값이 남아야 한다).
  - `expandAll(word: Expandable, vars: Vars, ifs: boolean | null): Values` — 지금 `expand`를 대신한다. 같은 변수 이름은 한 단어 안에서 같은 값을 쓴다(이름별 곱). 값마다 지금의 따옴표 밖 검사(`ifs`, 공백·와일드카드)를 적용하고 하나라도 걸리면 `null`. 조합이 8개를 넘으면 `null`.
  - `assignValues(word: Word, vars: Vars, home: string): Values` — 지금 `assign`이 넣던 값을 돌려준다(`~` 풀기 포함). Task 4가 여기에 `mktemp`를 더한다.
  - `Ctx`의 `cwd: string | null`을 `cwds: Values`로 바꾼다. 처음에는 `PWD`가 `cwds`와 같고, `cd`·`pushd`·`popd`가 `cwds`를 바꿀 때 `PWD`도 같은 값으로 바꾼다. 그 밖에는 `PWD`도 보통 변수다(대입·합치기 모두).
  - `classify(target: WordToken, ctx: Ctx): { real: RmTarget[]; unresolvable?: string }` — 값마다, 상대 경로면 폴더 후보마다 `locate`한다. 값 수 × (상대 경로일 때) 폴더 수가 8을 넘으면 `unresolvable`. 하나라도 `unresolvable`이면 그것을 돌려준다. `real`은 `path`가 같은 것을 한 번만(경로 없는 것은 `shown`으로) 넣는다. 임시·없는 경로 후보는 `judgePath`가 지금처럼 `skipped`에 남긴다. `$$`·`$PPID` 추측 경로(지금 `DIGITS` 처리)는 `expandAll`로 같은 방식을 유지한다.
  - 셸 호출(`out.shells`)의 인자는 값이 정확히 하나일 때만 그 값, 아니면 `null`. `cwd`는 `cwds`가 정확히 하나일 때만 그 값, 아니면 `null`.
  - `cd`·`pushd`: 인자의 값마다 × 현재 폴더 후보마다 `toWindowsPath`, 하나라도 경로가 안 나오면 `null`. 인자 없으면 `[home]`, `-`·`popd`는 `null`(지금과 같음).

- [ ] **Step 1: 실패하는 시험 쓰기**

```ts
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
```

- [ ] **Step 2: 실패 확인**

Run: `node --import tsx --import ./test/isolate-home.ts --test --test-name-pattern "case pattern|inside a subshell does not leak|pipeline or in the background" test/rm-guard.test.ts`
Expected: FAIL (`case` 시험은 `'none'`, 서브셸 둘째와 파이프라인 시험은 `'none'`). 패턴 단어 시험의 둘째·셋째 줄은 지금도 PASS일 수 있다(되돌림 확인용).

- [ ] **Step 3: 값 목록 표현으로 바꾸기**

위 Interfaces대로 `Vars`, `expandAll`, `assignValues`, `classify`, `cwds`를 바꾼다. 이 단계에서는 모든 값이 하나짜리라 기존 시험 결과가 그대로여야 한다.

- [ ] **Step 4: 서브셸·`case`·파이프라인 규칙 넣기**

`readBash` 루프의 cwd용 `stack`을 프레임 스택으로 바꾼다: `type Frame = { kind: 'subshell'; saved: State } | { kind: 'case' }` (Task 3이 넓힌다).

- `tokenize`가 `;;`를 `;`로 바꾸지 않고 `;;`로 낸다(`;&`, `;;&`도 각각 그대로). `SEPARATORS`에 셋을 더한다. 연산자는 긴 것부터 맞춘다: `[';;&', '&&', '||', '|&', ';;', ';&', ';', '|', '&', '(', ')']`.
- `&&`·`||`·`|`·`|&` 바로 뒤의 줄바꿈(사이에 공백·주석만 있음)은 구분자가 아니다. bash는 다음 줄을 같은 목록으로 잇는다(`false &&⏎T=/tmp/x`).
- 명령 앞 키워드는 하나만 보지 않고 앞에서부터 차례로 모두 본다: `!` `time` `then` `elif` `else` `do` `if` `while` `until` `for` `select` `case` `{` `fi` `done` `esac` `}`. 한 명령 안에 이어진 키워드(`then if [ y ]`, `do case $x in`, `else {`)도 각각 블록을 열고 닫는다. 키워드를 뗀 나머지가 실제 명령이다. 이 Task에서는 `case`·`esac`만 프레임을 쌓고 내리며, 나머지는 Task 3이 쓴다.
- `case`이면 `{ kind: 'case' }`를 쌓고(`case WORD in`까지가 키워드 몫), `esac`이면 맨 위 `case`를 내린다.
- 맨 위가 `case`이고 "패턴 자리"(그 `case … in` 바로 뒤, 또는 `;;`·`;&`·`;;&` 바로 뒤)에 들어서면, 그 갈래를 닫는 `)`까지 나오는 단어와 `|`(대안 패턴 구분)와 앞의 `(`(`case x in (a) …`)는 모두 패턴이다: 실행하지 않고 파이프라인·서브셸로 보지 않는다(`cd)`·`cd|if)`가 폴더를 바꾸거나 블록을 열면 안 된다).
- `!`로 부정된 명령은 종료 상태가 뒤집힌다. 그래서 `!`가 붙은 명령의 대입·`cd`·`mktemp`는 언제나 "maybe"(이전 값 또는 새 값)로 넣고, 그 뒤 `&&` 줄도 새 값 하나로 좁히지 않는다(`! cd /tmp/w && rm -rf src`는 `cd`가 실패해야 `rm`이 돈다).
- 목록이 `&`로 끝나는지는 명령마다 다시 훑지 않고, 토큰을 한 번 앞으로 훑어 목록마다 미리 표시해 둔다(긴 명령에서 같은 구간을 되풀이해 훑지 않는다).
- `after === '('`이면(패턴 자리가 아닐 때) `{ kind: 'subshell', saved: 지금 State 복사 }`를 쌓는다. `after === ')'`이면 맨 위가 `subshell`일 때만 내리고 `vars`·`cwds`를 되돌린다. 맨 위가 `case`면 패턴 끝이라 아무것도 안 한다.
- 파이프라인(`|`·`|&` 앞뒤)의 명령, 그리고 `&`로 끝나는 `&&`·`||` 목록 전체(bash는 `a && b & c`에서 `a && b`를 통째로 백그라운드로 돌린다. 목록이 `&`로 끝나는지 앞으로 훑어 정한다)의 대입(대입만 있는 명령과 `DECLARERS` 인자)과 `cd`는 "이전 값 또는 새 값"이다: 이전에 값이 있었으면 `union(이전, 새)`, 없었으면 `union([''], 새)`. 같은 규칙을 Task 3의 "maybe" 모드가 쓴다. (spec은 "남지 않는다"라고 했지만 `shopt -s lastpipe`면 마지막 원소가 남으므로 둘 다 판정하는 쪽을 고른다. 실제 값이 섞여 물음이 될 뿐 통과가 되지 않는다. 내 판단, 계획 검토 Codex F2에서 유지.)

- [ ] **Step 5: 통과 확인**

Run: `node --import tsx --import ./test/isolate-home.ts --test test/rm-guard.test.ts test/rm-dispatch.test.ts` 그리고 `npm run typecheck`
Expected: PASS, 기존 시험 모두 PASS

- [ ] **Step 6: 커밋**

```bash
git add src/rm/guard.ts test/rm-guard.test.ts
git commit -m "fix(rm): keep subshell assignments inside, tell case patterns from subshell ends, and read pipeline assignments as maybe"
```

---

### Task 3: Bash 조건부 대입·`cd`와 반복문

**Files:**
- Modify: `src/rm/guard.ts` (`readBash` 루프, `Frame`)
- Test: `test/rm-guard.test.ts`

**Interfaces:**
- Consumes: Task 2의 `Values`, `State`, `union`, `merge`, `assignValues`, `Frame`.
- Produces: `readBash`의 동작만 바뀐다.

**읽는 규칙(구현자가 그대로 옮길 것):**

명령마다 "모드"를 정한다. 목록 원소는 `;`·줄바꿈(Task 2의 이어지는 줄바꿈은 빼고)·`;;`·`;&`·`;;&`·`&`로 나뉜다. 파이프라인과 서브셸은 바깥 `&&`·`||` 목록을 유지한다. "블록 안"은 `if`·`case`·`group`·`loop` 프레임이 하나라도 쌓여 있다는 뜻이다(서브셸 프레임은 세지 않는다).

| 모드 | 언제 | 대입·`cd`를 어떻게 넣나 |
|---|---|---|
| plain | 목록 원소의 첫 명령 | 대입은 새 값으로 바꾼다. `cd`·`pushd`는 옵션 없이 피연산자가 하나이고 가능한 값이 모두 훅 시점에 존재하는 폴더이며 `MKTEMP_NAME`을 담지 않으면 성공으로 본다. 실패할 수 있으면 바꾸기 전 `cwds`와 `PWD`를 `before`에 적어 둔다 |
| and | 원소의 처음부터 이 명령까지 `&&`로만 이어짐 | 새 값으로 바꾸되, 바꾸기 전 값을 `before`에 더한다: 이 원소에서 처음 바꾸는 이름이면 `{ had: vars.has(name), values: 바꾸기 전 값 }`, 이미 있으면 `values = union(values, 바꾸기 전 값)`(`true && T=/c/real && false && T=/tmp/y`에서 `/c/real`이 남도록) |
| maybe | 원소 안에 `||`가 이미 있었음, 또는 파이프라인·백그라운드 목록(Task 2) | 값이 있었으면 `union(이전, 새)`, 없었으면 `union([''], 새)` |

`before`는 그 원소가 시작된 블록 깊이(프레임 수, 서브셸 포함)를 단다. 구분자는 지금 깊이에서 시작한 원소의 `before`만 정리한다: `cd /tmp/w && for i in 1; do rm -rf src; done`에서 `do` 뒤의 `;`는 바깥 `cd`의 실패 쪽을 몸통에 넣지 않는다(몸통은 `cd`가 성공해야 돈다). 블록이 닫힐 때 그 안에서 시작한 원소의 `before`는 닫기 전에 정리한다. 바깥 원소의 `before`는 바깥 깊이의 구분자(또는 바깥 블록의 닫기)에서 정리한다.

`before` 정리: 원소가 끝나면(`;`·줄바꿈·`&`·`;;` 등, 또는 `||`로 and 줄이 끊길 때) `before`의 이름마다:
- `had`가 참이면 `union(values, 지금 값)`.
- `had`가 거짓이면: 블록 밖이고 `||`로 끊기지 않았으면 지금 값 그대로(로그 16건 때문의 예외, README 한계로 적음). 블록 안이거나 `||`로 끊겼으면 `union([''], 지금 값)`.
- 현재 폴더(`cwds`)를 `before`에 적을 때는 `had`가 참이다. `cd /tmp/w && rm -rf src`의 `rm`은 `/tmp/w`만 본다. 성공으로 볼 수 없는 `cd`는 원소가 끝난 뒤 원래 폴더와 `/tmp/w`를 모두 판정한다.

블록 프레임(Task 2의 키워드 걷기로 연다):

| 열기 | 프레임 | 안에서 | 닫기 |
|---|---|---|---|
| `if` | `{ kind: 'if', pre: null, ends: [], hasElse: false }` | `then`: `pre = pre ?? 지금 상태`, 이미 있으면 `merge([pre, 지금])`. `elif`·`else`: `ends`에 지금 상태를 넣고 지금 = `pre` 복사(`else`는 `hasElse = true`) | `fi`: `ends`에 지금, `hasElse`가 아니면 `pre`도 넣고 지금 = `merge(ends)` |
| `case` | `{ kind: 'case', pre: 지금, ends: [] }` | `;;`: `ends`에 지금, 지금 = `pre` 복사. `;&`·`;;&`: `ends`에 지금을 넣고 지금 = `merge([pre, 지금])`(다음 갈래는 앞 갈래에서 넘어오거나 패턴이 바로 맞아 들어올 수 있다) | `esac`: `ends`에 지금과 `pre`를 넣고 지금 = `merge(ends)` |
| `{` | `{ kind: 'group', pre: 지금, ends: [] }` | — | `}`: 일반 그룹은 지금 상태를 유지한다. 함수 몸통이면 `merge([pre, 지금])` |
| `while`·`until`·`for`·`select` | `{ kind: 'loop', entry, ends: [] }` | 아래 미리 훑기 | `done`: 지금 = `merge([entry, 지금])` (`entry`가 몸통의 모든 값을 담으므로 `break`로 중간에 나간 상태도 덮는다) |

반복문 미리 훑기: 여는 명령부터 짝 `done`(중첩된 반복문을 센다)까지의 명령에서 대입(대입만 있는 명령, `DECLARERS` 인자)과 `cd`·`pushd`·`popd`를 모은다.
- 대입 값은 들어가기 전 `vars`로 `assignValues`한다. 그 값이 몸통에서 바뀌는 변수(자기 자신 포함, 몸통에 `cd`·`pushd`·`popd`가 있으면 `PWD`도)를 쓰면 `null`이다(`A="$A/.."`가 반복마다 올라간다).
- `cd`·`pushd`는 인자가 절대 경로이고 몸통에서 바뀌는 변수를 쓰지 않을 때만 그 경로를 후보로 더한다. 인자 없는 `cd`는 `[home]`. 상대 경로, 모르는 값, `cd -`, `popd`, 몸통에서 바뀌는 변수를 쓰는 인자면 `cwds = null`이다.
- `entry`: 몸통에서 바뀌는 이름마다 `union(pre 값, 모은 값들)`로 만든다. `pre`에 없던 이름은 `pre` 값을 `['']`로 본다(첫 반복에서는 아직 비어 있다). 몸통을 `entry` 상태로 처음부터 읽는다.
- `for`·`select`의 변수는 지금처럼 `null`이다. 몸통 안에 중첩된 `for`·`select` 머리의 변수도 바깥 반복문의 "바뀌는 이름"이며 모은 값은 `null`이다(`for T in /c/real` 뒤 다음 반복의 `rm -rf "$T"`).
- `mktemp` 대입(Task 4)의 모은 값은 `union([''], 자리 표시)`다(앞 반복에서 실패했을 수 있다).

함수 정의(`name() { … }`, `function name { … }`, 몸통이 `(…)`인 꼴 포함)의 몸통은 정의할 때 실행되지 않는다. 지금처럼 몸통을 차례로 읽되, 몸통 안의 대입 값과 `cd` 인자가 변수(`$`)를 쓰면 `null`이다(부르는 시점의 값을 알 수 없다: `D=/tmp/a; f() { T="$D"; }; D=/c/real; f; rm -rf "$T"`). 글자 그대로의 값은 `group`처럼 "이전 값 또는 새 값"이다.

맞지 않는 닫기(맨 위가 다른 종류)는 무시한다. 서브셸 프레임은 Task 2 그대로다.

- [ ] **Step 1: 실패하는 시험 쓰기**

```ts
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
  assert.equal(decision('cd /tmp/w; rm -rf src'), 'none');
  assert.equal(decision('if [ x ]; then cd /tmp/a; else cd /tmp/b; fi; rm -rf out', missing), 'ask');
  assert.equal(decision('if [ x ]; then cd /tmp/a; else cd /tmp/b; fi; rm -rf out'), 'none');
  assert.equal(decision('if [ x ]; then cd /tmp/a && rm -rf out; else cd /tmp/b && rm -rf out; fi'), 'none');
  assert.equal(decision('cd /tmp/a && T=/tmp/b; rm -rf "$T"'), 'none');
  assert.equal(decision('! cd /tmp/w && rm -rf src'), 'ask');
  assert.equal(decision('cd /tmp/w && for i in 1; do rm -rf src; done'), 'none');
  assert.equal(decision('cd /tmp/w && if [ x ]; then rm -rf src; fi'), 'none');
  assert.equal(decision('cd /tmp/a && case $y in cd|if) echo;; esac && rm -rf src'), 'none');
});

test('a function body runs later, so values it reads from variables are unknown', () => {
  assert.equal(decision('D=/tmp/a; f() { T="$D"; }; D=/c/real; f; rm -rf "$T"'), 'deny');
  assert.equal(decision('T=/tmp/a; for i in 1 2; do rm -rf "$T"; for T in /c/real; do :; done; done'), 'deny');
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

test('more than eight possible values or paths is a value that cannot be worked out', () => {
  const nine = ['T=/tmp/0', ...Array.from({ length: 8 }, (_, i) => `if [ x ]; then T=/tmp/${i + 1}; fi`), 'rm -rf "$T"'].join('; ');
  assert.equal(decision(nine), 'deny');
  assert.equal(decision('A=/tmp/a; x || A=/tmp/b; x || A=/tmp/c; B=1; x || B=2; x || B=3; rm -rf "$A/$B"'), 'deny');
  assert.equal(decision('A=/tmp/a; x || A=/tmp/b; B=1; x || B=2; rm -rf "$A/$B"'), 'none');
});
```

- [ ] **Step 2: 실패 확인**

Run: `node --import tsx --import ./test/isolate-home.ts --test --test-name-pattern "may not run|&& line|block or after|branches each|cd may fail|;& or ;;&|function body|loop body|more than eight" test/rm-guard.test.ts`
Expected: FAIL (첫 시험의 첫 줄이 `'none'` 등). 반복문 `break` 줄은 Task 4의 빈 값 규칙 전에는 다른 이유(빈 값 → 현재 폴더)로도 물음이라 지금 PASS일 수 있다.

- [ ] **Step 3: 위 표대로 모드·`before`·블록 프레임·미리 훑기를 `readBash`에 넣는다**

- [ ] **Step 4: 통과 확인**

Run: `node --import tsx --import ./test/isolate-home.ts --test test/rm-guard.test.ts test/rm-dispatch.test.ts test/rm-run.test.ts` 그리고 `npm run typecheck`
Expected: PASS. 기존 시험 중 `cd X; rm …`처럼 `;`·줄바꿈 뒤의 상대 경로를 새 폴더 하나로만 기대하던 것(`a cd inside a subshell does not leak out`, `relative targets follow a literal cd` 등)은 사용자 결정(2026-12-10, `cd`는 실패할 수 있다)대로 원래 폴더도 판정하게 기대값을 고친다. 고친 시험마다 커밋 메시지 본문에 한 줄로 적는다. 그 밖의 기존 시험은 그대로 PASS.

- [ ] **Step 5: 커밋**

```bash
git add src/rm/guard.ts test/rm-guard.test.ts
git commit -m "fix(rm): read an assignment or cd that may not run as every value it can leave"
```

---

### Task 4: Bash `mktemp`

**Files:**
- Modify: `src/rm/guard.ts` (`assignValues`, `readBash` 셸 인자)
- Test: `test/rm-guard.test.ts`, `test/rm-dispatch.test.ts`

**Interfaces:**
- Consumes: Task 2의 `assignValues`, `Values`.
- Produces:
  - `export const MKTEMP_NAME = '<mktemp>'` (`guard.ts`)
  - `mktempDir(command: string, commands: Command[], env: Record<string, string | undefined>, home: string, tmpdirs: string[]): string | null` — `readBash`가 한 번 부른다. `null`이면 이 명령에서 `mktemp`를 인정하지 않는다.
  - `mktempValue(word: Word, rawValue: string, dir: string | null): Values | undefined` — 대입 단어가 `word.dynamic && !word.literal`이고 대입 값(이름= 뒤, `QUOTED` 표시 포함)이 `mktemp` 치환 하나면 `[dir + '\\' + MKTEMP_NAME]`, `mktemp` 꼴이지만 인정 못 하면(`dir`이 `null`인 경우 포함) `null`, `mktemp`가 아니면 `undefined`(지금 규칙으로). 작은따옴표·`\$`로 글자가 된 `'$(mktemp -d)'`는 `dynamic`이 아니라 `undefined`(글자 그대로의 이름)다.
  - `assignValues(word, vars, home, mktempDir: string | null)` — 네 번째 인자를 더해 먼저 `mktempValue`를 본다. Task 3의 반복문 미리 훑기도 같은 값을 넘긴다.

**정할 값:**

- 대입 값 전체가 `^\u0002?\$\(mktemp((?:[ \t]+[A-Za-z0-9._=-]+)*)[ \t]*\)\u0002?$`여야 한다(공백은 스페이스·탭만, 줄바꿈 안 됨). 단어가 `dynamic && !literal`이 아니면 `mktemp`로 보지 않는다.
- 인자: `-d` `--directory` `-q` `--quiet` `-u` `--dry-run`, `-[dqu]+` 묶음, `-t` `--tmpdir`(값 없이) 또는 `t`가 든 `-[dqut]+` 묶음, `--suffix=[A-Za-z0-9._-]*`, `-`로 시작하지 않는 템플릿 하나(`[A-Za-z0-9._-]+`이고 `XXX`(X 세 개 이상 연속)를 담음: GNU mktemp는 X가 셋보다 적으면 실패해 빈 값을 낸다. 템플릿이 X로 끝나지 않으면 마지막 X 뒤가 접미사로 쓰이므로(`probe.XXXXXX.json`) 허용하되, 그때 `--suffix=`도 있으면 GNU가 거부하므로 인정 안 함). 그 밖은 인정 안 함. 템플릿이 있는데 `t`가 없으면 인정 안 함. (`-dt` 같은 묶음 허용은 내 판단: 뜻이 같다.)
- `mktempDir`: 다음 중 하나면 `null`.
  - 명령 글자(따옴표·`\` 뺀)에 `\bTMPDIR\b`(대소문자 구분: `--tmpdir` 옵션은 걸리지 않는다)가 있음
  - `setsBuiltName(commands)`
  - 명령이 `mktemp`라는 함수나 별칭을 정의함(`mktemp()`, `function mktemp`, `alias mktemp=`): 그 이름이 다른 명령을 부른다
  - 명령 글자(따옴표·`\` 뺀)에 `\bPATH\b`(대소문자 구분)나 `\bhash\b`·`\benable\b` 명령이 있음: `mktemp`가 다른 프로그램으로 풀릴 수 있다. (로그 사례 중 `export PATH="$S/bin:$PATH"`가 든 명령은 지금처럼 막음으로 남는다. 내 판단)
  - 훅 `env.TMPDIR`가 있는데 `toWindowsPath`(cwd `null`)로 경로가 나오지 않거나, `tmpdirs` 중 하나와 같거나 그 안이 아님
  그 밖에는 `env.TMPDIR`의 경로, 없으면 `tmpdirs[0]`.
- **`mktemp`는 실패할 수 있다**: 실패하면 변수에는 빈 문자열이 들어간다(대입 자체는 일어난다). 그래서 Task 3의 `cd`처럼 다룬다.
  - 대입 단어 하나만 있는 명령의 `T=$(mktemp …)`(부정 `!` 없음)는 종료 상태가 `mktemp`의 것이므로, 같은 `&&` 줄의 뒤 명령은 자리 표시 값 하나만 본다. 원소가 끝나면(또는 `||`로 끊기면) 실패 쪽 `''`가 더해진다. `and` 모드는 대입을 건너뛸 수 있으므로 기존 `before` 항목에 `values = union(values, [''])`를 적용한다. `plain` 모드에서 처음 적는 항목은 `{ had: true, values: [''] }`다. 대입이 실행되므로 실패해도 이전 값은 남지 않는다.
  - 대입 단어가 여럿인 명령(`T=$(mktemp -d) U=$(date)`: 종료 상태는 마지막 치환의 것), `DECLARERS`(`export`·`local`·`declare` 등) 인자(종료 상태는 `mktemp`와 상관없이 0), "maybe" 모드: 바로 `union([''], 자리 표시)`이고, maybe면 이전 값도 더한다.
- **빈 문자열 대상**: `rm`·`rmdir`의 대상 단어가 빈 문자열로 풀린 값은 대상이 아니다(GNU `rm ''`·`rmdir ''`은 아무것도 지우지 않고 실패한다). 지금은 현재 폴더로 읽는다. 다른 값과 이어진 빈 값(`"$T/k"` → `/k`, `"${T}src"` → `src`)은 지금 규칙대로 판정한다. `cd ''`는 bash에서 제자리이므로 `cd`의 빈 값 후보는 지금 폴더 후보 그대로다.
- 셸 호출 인자 중 `MKTEMP_NAME`이 든 값은 `null`로 넘긴다. 셸 호출의 `cwd`도 `cwds` 중 하나라도 `MKTEMP_NAME`을 담으면 `null`로 넘긴다(`cmd /c`는 `%CD%`를 먼저 풀고 `<`·`>`를 리디렉션으로 읽는다).

- [ ] **Step 1: 실패하는 시험 쓰기**

`test/rm-guard.test.ts`의 `RunOptions`에 `env?: Record<string, string>`을 더하고 `run()`의 `env`에 펼쳐 넣는다.

```ts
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
```

`test/rm-dispatch.test.ts`:

```ts
test('a mktemp path is never handed to a nested shell', async () => {
  assert.equal((await decide('Bash', 'T=$(mktemp -d) && sh -c "rm -rf $T/../../real"'))?.decision, 'deny');
  assert.equal((await decide('Bash', 'T=$(mktemp -d) && bash -c "rm -rf $T"'))?.decision, 'deny');
  const viaCd = (await decide('Bash', 'T=$(mktemp -d) && cd "$T" && cmd //c "rd /s /q %CD%\\\\..\\\\..\\\\real"'))?.decision;
  assert.ok(viaCd === 'ask' || viaCd === 'deny', String(viaCd));
});
```

`test/rm-guard.test.ts`에도 `readBash`가 내는 셸 호출을 직접 확인하는 시험을 둔다: `'T=$(mktemp -d) && sh -c "rm -rf $T"'`의 `shells[0].args`에 `null`이 있고, `'T=$(mktemp -d) && cd "$T" && cmd //c "dir"'`의 `shells[0].cwd`가 `null`이다.

기존 시험 `test/rm-guard.test.ts:176`의 `'M=$(mktemp -d); rm -rf $M'`(막음 기대)은 이 Task 뒤 통과가 되므로 `'M=$(date); rm -rf $M'`으로 바꾼다.

- [ ] **Step 2: 실패 확인**

Run: `node --import tsx --import ./test/isolate-home.ts --test --test-name-pattern "mktemp" test/rm-guard.test.ts test/rm-dispatch.test.ts`
Expected: 첫 시험과 "may fail" 시험 FAIL(`'deny'`, 빈 값 `'ask'`), 나머지는 지금도 PASS(막음·물음 유지 확인용)

- [ ] **Step 3: `MKTEMP_NAME`, `mktempDir`, `mktempValue`를 만들고 `assignValues`·Task 3의 `before`·셸 인자와 `cwd`에 연결하고, `rm`·`rmdir`의 빈 문자열 대상을 뺀다**

- [ ] **Step 4: 통과 확인**

Run: 위 명령, 그리고 `npm test`
Expected: PASS

- [ ] **Step 5: 커밋**

```bash
git add src/rm/guard.ts test/rm-guard.test.ts test/rm-dispatch.test.ts
git commit -m "feat(rm): read a mktemp result in the same command as a new name in the temp folder"
```

---

### Task 5: PowerShell `Join-Path`

**Files:**
- Modify: `src/rm/powershell.ts` (READER 대입 처리, `Value` 타입, `valueOf`, `textOf`)
- Test: `test/rm-powershell.test.ts`

**Interfaces:**
- Produces: `type Value = … | { join: [Value, Value] }`. READER가 `assign` 항목의 `value`로 `@{ join = @((Value $p), (Value $c)) }`를 낸다.

**정할 값:**

- READER(`AssignmentStatementAst`, 기존 조건 그대로): `$a.Right`가 `PipelineAst`이고 원소가 하나인 `CommandAst`이며 `$c.GetCommandName()`이 대소문자 없이 `Join-Path` 또는 `Microsoft.PowerShell.Management\Join-Path`일 때만. `NameOf`는 쓰지 않는다.
  - `$redefines -or $runsScripts`, `$c.Redirections.Count -gt 0`, `SplatOf $c`가 있으면 `@{ dynamic = … }`.
  - `StaticParameterBinder::BindCommand($c, $true)`: `BindingExceptions.Count -eq 0`이고 `BoundParameters`의 키가 정확히 `Path`와 `ChildPath` 둘일 때만 `join`. 아니면 `dynamic`.
- TS `textOf`의 `join`: 두 값 중 하나라도 `null`이면 `null`. 다음 중 하나면 `null`:
  - Path에 `*?[`가 있음
  - Path에 `:`가 있는데 `^[A-Za-z]:[\\/]`로 시작하는 꼴이 아님(`Env:`, `HKLM:\…`, `Microsoft.PowerShell.Core\FileSystem::…` 같은 공급자 경로, 그리고 `C:`처럼 드라이브 현재 폴더 기준인 꼴: `Join-Path` 결과가 파일 시스템 문자열 잇기와 다르다. 예: `Join-Path Env: '\x'`는 `\x`를 낸다)
  - ChildPath에 `:`가 있음
  - Path에서 끝 `\`·`/`를 뗀 것이 비거나, ChildPath에서 앞뒤 `\`·`/`를 뗀 것이 빔
  아니면 `Path(끝 구분자 뗌) + '\\' + ChildPath(앞 구분자 뗌)`. 나머지 판정은 `classify`가 한다.
- 배열 값(`Join-Path a,b c`)은 `textOf`가 `null`이다(지금 규칙).

- [ ] **Step 1: 실패하는 시험 쓰기**

```ts
test('Join-Path into a variable is worked out from its two parts', { skip }, async () => {
  const temp = await read('$t = Join-Path $env:TEMP "lawsec-aimodel-check8"; Remove-Item -Recurse -Force $t');
  assert.deepEqual([temp.deny, temp.failed, temp.targets], [null, [], []]);
  const skipped = await skippedOf('$t = Join-Path $env:TEMP "lawsec-aimodel-check8"; Remove-Item -Recurse -Force $t');
  assert.deepEqual(skipped.map((s) => s.why), ['temp']);
  assert.match(skipped[0].shown, /\\lawsec-aimodel-check8$/);
  assert.deepEqual(await shown('$t = Join-Path C:\\work\\app out; Remove-Item -Recurse $t'), ['C:\\work\\app\\out']);
  assert.deepEqual(await shown('$t = Join-Path "C:\\work\\app\\" "\\out"; Remove-Item $t'), ['C:\\work\\app\\out']);
  assert.deepEqual(await shown('$t = Join-Path -Path src -ChildPath gen; Remove-Item $t'), ['C:\\workspace\\proj\\src\\gen']);
  assert.deepEqual(await shown('$t = Microsoft.PowerShell.Management\\Join-Path $HOME x; Remove-Item $t'), ['C:\\Users\\me\\x']);
  const nested = await read('$t = Join-Path $env:TEMP x; Remove-Item "$t\\y"');
  assert.deepEqual([nested.deny, nested.failed, nested.targets], [null, [], []]);
});

test('Join-Path is refused unless its name, its two parts and the command around it are plain', { skip }, async () => {
  for (const source of [
    "$t = Join-Path 'C:\\a*' x; Remove-Item $t",
    '$t = Join-Path $env:TEMP ""; Remove-Item -Recurse $t',
    '$t = Join-Path $env:TEMP "\\"; Remove-Item -Recurse $t',
    '$t = Join-Path "" x; Remove-Item $t',
    '$t = Join-Path $env:TEMP C:\\x; Remove-Item $t',
    '$t = Join-Path $env:TEMP x > out.txt; Remove-Item "$t\\y"',
    '$t = Join-Path $env:TEMP x -Resolve; Remove-Item $t',
    '$t = Join-Path $env:TEMP x y; Remove-Item $t',
    '$t = Join-Path -Path $env:TEMP -ChildPath $u; Remove-Item $t',
    '$t = Join-Path @p; Remove-Item $t',
    '$t = MyModule\\Join-Path $env:TEMP x; Remove-Item $t',
    'function Join-Path { "C:\\real" }; $t = Join-Path $env:TEMP x; Remove-Item $t',
    '$t = Join-Path $env:TEMP x; $t = "C:\\a"; Remove-Item $t',
    "$t = Join-Path Env: '\\cja-review'; Remove-Item -Recurse $t",
    '$t = Join-Path HKCU:\\Software x; Remove-Item $t',
    '$t = Join-Path "C:" x; Remove-Item $t',
    '$t = Join-Path $env:TEMP "a:b"; Remove-Item $t',
  ]) assert.match(await denied(source), /cannot be worked out/, source);
});
```

`skippedOf(source)`는 이 파일에 없으면 만든다: `read`와 같은 `ctx`에 `skipped: []`를 넣고 같은 판독 함수를 부른 뒤 그 목록을 돌려준다. 이미 같은 일을 하는 도우미가 있으면 그것을 쓴다.

- [ ] **Step 2: 실패 확인**

Run: `node --import tsx --import ./test/isolate-home.ts --test --test-name-pattern "Join-Path" test/rm-powershell.test.ts`
Expected: 첫 시험 FAIL(지금은 막음), 둘째는 PASS(막음 유지 확인용)

- [ ] **Step 3: READER에 `join` 값을, TS에 `valueOf`·`textOf` 처리를 넣는다**

- [ ] **Step 4: 통과 확인**

Run: `node --import tsx --import ./test/isolate-home.ts --test test/rm-powershell.test.ts test/rm-dispatch.test.ts` 그리고 `npm run typecheck`
Expected: PASS

- [ ] **Step 5: 커밋**

```bash
git add src/rm/powershell.ts test/rm-powershell.test.ts
git commit -m "feat(rm): work out a Join-Path assignment from its two parts in PowerShell"
```

---

### Task 6: 셸 호출 안의 변수·`cd` 따라가기와 `cp` (`createsTarget`, `namesTarget`)

**Files:**
- Modify: `src/rm/facts.ts:123-220`
- Test: `test/rm-facts.test.ts`

**Interfaces:**
- Produces (`facts.ts`):
  - `type ShellWord = { parts: { text: string; expand: boolean; quoted: boolean }[] }` — 작은따옴표 안과 `\` 뒤 글자는 `expand: false`. 큰따옴표 안에서 `\`는 `"` `\` `$` `` ` `` 앞에서만 이스케이프다(그 글자는 `expand: false`, `\$`도). 그 밖의 `\`는 글자로 남는다(`cd "C:\workspace\app\sub"`가 그대로 남아야 한다, `guard.ts:117`과 같은 규칙). `quoted`는 큰따옴표 안인지
  - `shellCommands(text): { words: ShellWord[]; writes: ShellWord[]; after: string | null }[]` — `after`는 `;`(줄바꿈 포함) `&&` `||` `|` `|&` `&` `(` `)` 중 하나 또는 `null`. 두 글자 연산자(`&&` `||` `|&` `;;`)를 한 글자보다 먼저 맞춘다. 입력은 지금처럼 `stripHeredocs`를 거친 글자다
  - `type ShellStep = { name: string; command: string | null; prefixValues: (string | null)[]; args: (string | null)[]; writes: (string | null)[]; redirects: (string | null)[]; cwd: string | null }`
  - `walkShell(call: ToolCall): ShellStep[]` — 단어를 변수로 풀고(못 풀면 `null`), 명령마다 그때의 현재 폴더를 단다. `name`은 앞 키워드(`then` `do` `else` `{` `!` 등, 앞에서부터 모두)와 접두 대입을 뗀 첫 단어의 basename(소문자, `.exe` 뗌)
  - `cpMade(args: (string | null)[]): (string | null)[]` — `cp`가 만드는 경로
  - `createsTarget(call, target)`과 `namesTarget(call, target, folder)`는 시그니처 그대로

**걷는 규칙:**

- 새 규칙(변수, 호출 안 `cd`, `cp`)은 `call.tool === 'Bash'`인 호출에만 쓴다. PowerShell 호출은 지금 규칙(글자 검색, `MOVES`를 보면 그 뒤로 전체 경로만) 그대로다.
- 원소 첫 명령: 앞 `after`가 없음·`;`·`&`·`(`·`)`. 블록 깊이: 명령 앞 키워드를 앞에서부터 모두 보며 `if` `while` `until` `for` `select` `case` `{`에서 +1, `fi` `done` `esac` `}`에서 −1(0 밑으로 내려가지 않는다).
- "남는 명령": 원소 첫 명령이고, 블록 밖이고, 파이프라인(`|`·`|&` 앞뒤)이 아니고, 그 명령이 든 `&&`·`||` 목록이 `&`로 끝나지 않는다(명령 목록을 뒤에서부터 한 번 훑어 각 원소의 끝을 구한다).
- 대입만 있는 명령: 남는 명령이고 값에 풀리지 않는 부분(`$`, 백틱)과 `*?[`가 없으면 기억한다. 아니면 그 이름을 지운다. 접두 대입(`P=x touch …`)은 기억하지 않는다. 이름을 바꿀 수 있는 다른 명령(`unset`, `read`, `mapfile`·`readarray`, `printf -v`, `DECLARERS` 인자, `for NAME in`)에 나오는 이름도 지운다.
- 변수 풀기: `$NAME`·`${NAME}`은 기억한 값으로 푼다. 따옴표 밖(`quoted: false`)의 풀이는 값에 공백·탭·줄바꿈이나 `*?[`가 있으면 `null`이다(bash가 나누거나 펼친다: `P='a b'; touch $P`). 호출 글자 어디든 `IFS`가 나오면 따옴표 밖 풀이는 모두 `null`이다. 이름 끝은 bash 규칙대로(`$P.txt`는 `P` 뒤 `.txt`, `$Px`는 `Px`).
- `!`가 붙은 명령의 `cd`는 현재 폴더를 `null`로 만든다(뒤 `&&`는 실패해야 돈다).
- 호출 글자에 `case`가 있으면, 그 `case` 명령부터 호출 끝까지 현재 폴더는 `null`이다(패턴의 `)`·`|`를 서브셸·파이프라인과 가려 읽지 않는다. 내 판단: 세지 않는 쪽이 안전하다).
- `cd`: 남는 명령이고 인자가 정확히 하나이며 풀린 값이 `X:\…`·`X:/…`·`/x/…`(드라이브) 또는 상대 경로(현재 폴더를 알 때 `win.resolve`)이면, **같은 `&&` 줄의 뒤 명령**에서 현재 폴더는 새 폴더다. 원소 첫 명령이 아니어도, 원소 처음부터 `&&`로만 이어진 줄 안이면 같다(`mkdir -p sub && cd sub && touch f.txt`, `cd one && cd two && touch f.txt`). `cd`는 실패할 수 있으므로 원소가 끝나면(`;`·줄바꿈·`&`, 또는 `||`) 현재 폴더는 `null`이다. 인자 없음, `~`, `-`, 드라이브 현재 폴더 기준(`C:x`, `/^[A-Za-z]:(?![\\/])/`), UNC(`\\…`·`//…`), 다른 `/…`, 못 풀림, 남는 명령이 아님이면 현재 폴더는 `null`. 그 밖의 `MOVES`(`pushd`, `popd` 등)도 `null`. (내 판단: 이 호출 안에서 어느 폴더였는지 모르면 상대 경로를 세지 않는 쪽이 안전하다.)
- `(`에서 현재 폴더와 기억한 변수를 함께 쌓고 `)`에서 둘 다 되돌린다. 쌓인 것이 없으면 현재 폴더 `null`, 변수는 모두 지운다.
- 대상 비교 `matches(word, cwd, target)`: `pathWord(word) === pathWord(target)`, 또는 `cwd`가 있고 `win.relative(cwd, target)`이 `..`로 시작하지 않는 상대 경로이며 `pathWord(word)`가 그것과 같을 때. 폴더 대상은(`namesTarget`에서만) 같은 두 비교에서 `pathWord(word)`가 `<전체 경로>/`나 `<cwd 기준 상대 경로>/`로 시작해도 가리킨다(경로 조각 경계를 지킨다: `sub/dd/f.txt`는 `sub\d`를 가리키지 않는다).
- `cpMade`: 단어 중 하나라도 `null`이면 아무것도 세지 않는다(옵션인지 피연산자인지 알 수 없다). 목적지 내용을 세션이 쓴 것으로 볼 수 없는 옵션이 있으면 아무것도 세지 않는다: `--parents`(경로 구조를 만든다), `-i`·`--interactive`, `--attributes-only`, `--help`, `--version`, 그리고 아래에서 다루지 않는 긴 옵션 전부(알려진 것만 통과: `--recursive` `--archive` `--force` `--verbose` `--no-target-directory` `--dereference` `--no-dereference` `--preserve[=…]` `--no-preserve=…` `--remove-destination` `--backup[=…]` `--sparse=…` `--reflink[=…]` `--target-directory[=…]` `--suffix[=…]`). 짧은 옵션은 `a` `b` `d` `f` `H` `L` `P` `p` `R` `r` `T` `v` `x` `t` `S`만 통과(그 밖의 글자가 있으면 세지 않는다). `--` 뒤는 모두 피연산자. 짧은 옵션 묶음은 왼쪽부터 읽고, `t`·`S`를 만나면 묶음의 나머지가 값이며(`-tdir`, `-S.bak`), 나머지가 없으면 다음 단어가 값이다. 긴 옵션 `--target-directory`·`--suffix`는 `=` 꼴이거나 다음 단어가 값이다. `-n` `--no-clobber` `-u` `--update`(`=` 꼴 포함)가 있으면 아무것도 세지 않는다(목적지가 그대로 남을 수 있다). `-t`의 값이 없으면 아무것도 세지 않는다. `-t DIR`이 있으면 피연산자마다 `DIR/원본 이름`. 없으면 피연산자 둘: 목적지가 `/`·`\`로 끝나면 `목적지/원본 이름`, `-T`·`--no-target-directory`가 있으면 목적지, 둘 다 아니면 세지 않는다. 셋 이상: 원본마다 `목적지/원본 이름`. 하나 이하: 없음. 원본 이름은 끝 구분자를 뗀 마지막 경로 조각이고, 비었거나 `.`·`..`이면 그 원본은 세지 않는다.
- `createsTarget`: Bash 호출이면 `walkShell`의 단계 중 `writes`(`>`·`&>`), `touch`·`mkdir` 인자, `curl -o`/`--output` 값, `cp`의 `cpMade` 중 하나가 `matches`면 참. `mv`는 세지 않는다. PowerShell 호출은 지금 함수 그대로.
- `namesTarget`은 파일 경로를 비교하고 삭제 호출은 거짓으로 판정한다. Bash 호출에서 `createsTarget`이 참이거나 `walkShell` 단계의 명령 단어, 접두 대입 값, 인자 또는 리디렉션이 대상을 가리키면 참이다. 상대 이름은 `walkShell` 단계마다 그 단계의 현재 폴더로만 맞춘다(`cd sub && touch f.txt`는 시작 폴더의 `f.txt`를 부르지 않는다). 전체 경로 글자 검색은 유지한다.
- `walkShell` 결과는 호출마다 한 번만 계산해 둔다(`WeakMap<ToolCall, ShellStep[]>`). 대상마다, `createsTarget`·`namesTarget`마다 다시 걷지 않는다.
- 호출 사이 규칙(`toolCalls`의 `moved`, `MOVING_TOOLS`)은 그대로.
- 기존 시험 `test/rm-facts.test.ts:172`의 `['cp notes.md probe.txt', file, false]`는 이 Task로 참이 되므로 `['mv notes.md probe.txt', file, false]`로 바꾸고, 148행 시험 이름에서 "only by a redirect, touch, mkdir or curl -o"를 "by a redirect, touch, mkdir, curl -o or cp"로 고친다.

- [ ] **Step 1: 실패하는 시험 쓰기**

```ts
test('cp makes its destination, or the source name inside a destination folder; mv makes nothing', () => {
  const t = (command: string, target: string) => createsTarget(bash(command), `${PROJECT}\\${target}`);
  assert.equal(t('cp src/probe.txt out/', 'out\\probe.txt'), true);
  assert.equal(t('cp src/probe.txt out/', 'out'), false);
  assert.equal(t('cp a.txt b.txt', 'b.txt'), false);
  assert.equal(t('cp -r src dst', 'dst'), false);
  assert.equal(t('cp -T src dst', 'dst'), true);
  assert.equal(t('cp a b dir', 'dir'), false);
  assert.equal(t('cp a b dir', 'dir\\b'), true);
  assert.equal(t('cp -t dir a b', 'dir\\a'), true);
  assert.equal(t('cp --target-directory=dir a', 'dir\\a'), true);
  assert.equal(t('cp -S .bak a b', 'b'), false);
  assert.equal(t('cp -S .bak a b', '.bak'), false);
  assert.equal(t('cp -- -a.txt b.txt', 'b.txt'), false);
  assert.equal(t('cp a.txt', 'a.txt'), false);
  assert.equal(t('mv a.txt b.txt', 'b.txt'), false);
  assert.equal(t('cp -tdir a b', 'dir\\a'), true);
  assert.equal(t('cp -tdir a b', 'b'), false);
  assert.equal(t('cp -S.bak a b', 'b'), false);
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
```

- [ ] **Step 2: 실패 확인**

Run: `node --import tsx --import ./test/isolate-home.ts --test test/rm-facts.test.ts`
Expected: 새 시험 넷 FAIL, 기존 시험 PASS(172행은 Step 1에서 `mv`로 바꾼 뒤)

- [ ] **Step 3: `shellCommands`가 따옴표 종류와 `after`를 기억하게 바꾸고 `walkShell`·`cpMade`를 만든 뒤 `createsTarget`·`namesTarget`을 그 위로 옮긴다**

- [ ] **Step 4: 통과 확인**

Run: `node --import tsx --import ./test/isolate-home.ts --test test/rm-facts.test.ts test/rm-jev.test.ts` 그리고 `npm run typecheck`
Expected: PASS, 기존 `cd docs && echo hi > ../notes.md`(세지 않음)와 `inside one shell call, PowerShell location commands…` 시험 PASS

- [ ] **Step 5: 커밋**

```bash
git add src/rm/facts.ts test/rm-facts.test.ts
git commit -m "feat(rm): count files made by cp, through literal variables and after a literal cd in the same call"
```

---

### Task 7: 서브에이전트 기록 합치기

**Files:**
- Modify: `src/rm/facts.ts:77-112`, `src/rm/run.ts:54`
- Test: `test/rm-facts.test.ts`, `test/rm-jev.test.ts`

**Interfaces:**
- Produces (`facts.ts`):
  - `agentLogPath(transcript: string, agentId: string): string | null` — `agentId`가 `^[A-Za-z0-9_-]+$`가 아니면 `null`. 폴더 = `transcript`에서 `.jsonl`을 뗀 것. `<폴더>/subagents/agent-<id>.jsonl`, 없으면 `<폴더>/subagents/workflows/*/agent-<id>.jsonl`(한 단계만) 중 처음 있는 것.
  - `readSessionLog(file: string, options: { agentId?: string | null; maxBytes?: number; deadline?: number } = {}): SessionLog | null` — 두 번째 인자가 숫자에서 객체로 바뀐다. 기존 시험의 `readSessionLog(file, 100)`은 `readSessionLog(file, { maxBytes: 100 })`로 고친다. `deadline`은 `Date.now()` 기준 시각(ms)이다.
  - 파일 읽기는 `stat` 뒤 `readFileSync`가 아니라, 연 파일에서 최대 `maxBytes + 1`바이트만 읽고 `maxBytes`를 넘으면 너무 큰 것으로 본다(사이에 다른 프로세스가 덧붙여도 제한을 넘겨 읽지 않는다). 주 기록과 서브에이전트 기록 모두.
  - `toolCalls(entries, ownSidechain: boolean): { call: ToolCall; at: number }[]` — 내부 전용. `at`은 항목의 `timestamp`, 없으면 앞 항목의 `at`, 그것도 없으면 0. 서브에이전트 파일(`ownSidechain = true`)에서는 `isSidechain: true`를 건너뛰지 않는다.
- Consumes in `run.ts`: `readSessionLog(input.transcript_path, { agentId: typeof input.agent_id === 'string' ? input.agent_id : null, deadline: <사실 수집을 시작한 시각> + FACTS_BUDGET_MS })`. 시작 시각은 `run.ts`가 지금 `elapsed()`로 재는 기준과 같은 것을 쓴다.

**정할 값:** 주 기록이 없거나 첫 시각이 없거나, 주 기록을 읽은 뒤 또는 파싱한 뒤 마감 시각이 지났으면 `null`. 같은 마감 시각을 `gatherFacts`의 호출 순회에도 쓴다. `startedAt`은 주 기록의 첫 시각. 서브에이전트 기록이 없거나 크기 제한을 넘거나 읽기 실패면 주 기록만. 서브에이전트 기록 찾기(`agentLogPath`의 폴더 훑기 포함), 읽기, 합치기는 각 단계 앞에서 `deadline`을 보고, 지났으면 그 자리에서 멈추고 주 기록만 돌려준다. 합칠 때는 주 기록 뒤에 서브에이전트 기록을 이어 붙이고 `at`으로 안정 정렬한다(같은 시각이면 주 기록 먼저).

- [ ] **Step 1: 실패하는 시험 쓰기**

`test/rm-facts.test.ts`(import에 `agentLogPath` 추가):

```ts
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
  const size = fs.statSync(main).size;
  fs.appendFileSync(path.join(dir, 's', 'subagents', 'agent-abc.jsonl'), 'x'.repeat(size));
  assert.deepEqual(readSessionLog(main, { agentId: 'abc', maxBytes: size + 10 })?.calls.map((c) => c.text), ['echo m1 > m1.txt', 'echo m2 > m2.txt']);
  assert.equal(readSessionLog(main, { agentId: 'def', deadline: Date.now() - 1 }), null);
  fs.mkdirSync(path.join(dir, 's', 'subagents', 'agent-dirlike.jsonl'));
  assert.deepEqual(texts('dirlike'), ['echo m1 > m1.txt', 'echo m2 > m2.txt']);
});
```

`test/rm-jev.test.ts`:

```ts
test('a file a subagent wrote is judged when that subagent deletes it', async () => {
  const { home, transcript } = setup();
  const sub = path.join(transcript.replace(/\.jsonl$/, ''), 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'agent-a1.jsonl'), `${[
    { type: 'assistant', isSidechain: true, timestamp: STARTED, cwd: PROJECT, message: { content: [{ type: 'tool_use', id: 's1', name: 'Write', input: { file_path: 'C:/workspace/proj/sub-made.json', content: '{}' } }] } },
    { type: 'user', isSidechain: true, timestamp: STARTED, message: { content: [{ type: 'tool_result', tool_use_id: 's1', content: 'ok' }] }, toolUseResult: { type: 'create' } },
  ].map((r) => JSON.stringify(r)).join('\n')}\n`);
  const call = (agent: object) => JSON.stringify({ session_id: 'sess-1', transcript_path: transcript, cwd: PROJECT, tool_name: 'Bash', tool_input: { command: 'rm -f sub-made.json', description: 'Clean up' }, ...agent });
  const bodies: string[] = [];
  assert.match(JSON.parse((await runRmHook(call({ agent_id: 'a1' }), deps(home, jev([0.93], bodies))))!).systemMessage, /sub-made\.json/);
  assert.equal(bodies.length, 1);
  const none: string[] = [];
  assert.equal(JSON.parse((await runRmHook(call({}), deps(home, jev([0.93], none))))!).hookSpecificOutput.permissionDecision, 'ask');
  assert.equal(none.length, 0);
});
```

- [ ] **Step 2: 실패 확인**

Run: `node --import tsx --import ./test/isolate-home.ts --test --test-name-pattern "subagent" test/rm-facts.test.ts test/rm-jev.test.ts`
Expected: FAIL (`agentLogPath` 없음, 합친 호출 없음)

- [ ] **Step 3: `agentLogPath`, `toolCalls`의 `at`, `readSessionLog` 옵션을 만들고 `run.ts`에서 `agent_id`를 넘긴다**

- [ ] **Step 4: 통과 확인**

Run: `npm test` 그리고 `npm run typecheck`
Expected: PASS

- [ ] **Step 5: 커밋**

```bash
git add src/rm/facts.ts src/rm/run.ts test/rm-facts.test.ts test/rm-jev.test.ts
git commit -m "feat(rm): read a subagent's own transcript when that subagent deletes"
```

---

### Task 8: 로그 재생 비교 (코드 커밋 없음)

새 판독기가 실제 명령에서 결정을 어떻게 바꾸는지 0.6.4와 비교한다. 결과는 Task 9의 볼트 기록과 사용자 보고에 쓴다.

**Files:**
- Create (커밋 안 함): `<scratchpad>/replay/replay.ts`, `<scratchpad>/replay/replay.md`
- 옛 판독기: `git worktree add <scratchpad>/replay/old e075272` (0.6.4, `chore: version 0.6.4` 커밋이자 이 브랜치의 기준점. 확인함)

**Interfaces:**
- Consumes: `decideTool(tool, command, ctx, run)`(`src/rm/dispatch.ts`)와 `realPowerShell(env)`(`src/rm/powershell.ts`)을 옛 worktree와 지금 저장소에서 각각 import한다.

- [ ] **Step 1: 명령 모으기**

`~/.claude/projects/**/*.jsonl`(서브에이전트 기록 포함)에서 `timestamp`가 2026-10-06 이후인 `assistant` 항목의 `tool_use` 중 `Bash`(`/\b(?:rm|rmdir|xargs)\b/` 또는 셸 이름)와 `PowerShell`(`POWERSHELL_WORDS`) 명령을 모은다. 항목의 `cwd`를 함께 두고 `(tool, command, cwd)`로 중복을 뺀다.

- [ ] **Step 2: 두 판독기로 판정**

`ctx = { cwd, home: os.homedir(), tmpdirs, env: process.env, probe: { exists: () => true, isIgnored: () => false } }`. `tmpdirs`는 훅과 같게 만든다: `[...new Set([os.tmpdir(), env.TEMP, env.TMP].filter(Boolean).map((t) => path.win32.resolve(t)))]`(`src/rm/run.ts:125`와 같은 순서·정규화). 결정은 `none | ask | deny`(실패 물음 포함 `ask`). PowerShell은 각자의 `realPowerShell`로 읽는다.

Run: `node --import tsx <scratchpad>/replay/replay.ts > <scratchpad>/replay/replay.md` (저장소 루트에서)
Expected: `replay.md`에 (옛 → 새) 결정별 건수 표, 그리고 바뀐 명령마다 한 줄(도구, 옛/새 결정, 명령 앞 200자)

- [ ] **Step 3: 바뀐 것 검토**

- `deny → none|ask`: 기대한 변화. 건수와 꼴(mktemp, Join-Path 등)만 센다.
- `none → ask`: 조건부 대입·`cd`, 실패할 수 있는 `cd`·`mktemp`(사용자 결정 2026-12-10), 임시 폴더 끝 구분자 때문인지 하나하나 확인해 이유를 적는다. 실패할 수 있는 `cd` 때문에 바뀐 건수는 따로 센다(사용자 보고용).
- `none|ask → deny`, `ask → none`: 하나하나 이유를 적는다. 설계(Global Constraints의 예외)로 설명이 안 되면 그 명령을 시험으로 만들어 해당 Task 파일에서 고치고 다시 돌린다.
- `cd X && S="<임시>"; rm -rf "$S/…"` 꼴이 모두 그대로인지 따로 센다(spec 16건).

- [ ] **Step 4: 정리**

Run: `git worktree remove <scratchpad>/replay/old`
Expected: worktree 목록에서 사라짐. `replay.md`는 Task 9에서 볼트에 옮긴다.

---

### Task 9: README, 버전 0.7.0, 볼트 기록

**Files:**
- Modify: `README.md` (8행, 123행 근처 목록, 178행 표, "It is there to catch…" 문단 뒤), `package.json`, `package-lock.json`

- [ ] **Step 1: README 고치기**

- 8행 `rm`: "up to three tool calls of this session that name the target" → 지우는 쪽이 서브에이전트면 그 서브에이전트 자기 호출도 들어간다고 적는다.
- 123행 근처 "A target cannot be worked out when it uses:" 목록의 Bash 항목: 같은 명령의 `X=$(mktemp …)`(옵션 `-d` `-q` `-u` `-t` `--tmpdir` `--suffix=`와 평범한 이름만, `TMPDIR`을 건드리지 않을 때)는 임시 폴더 안의 새 이름으로 읽는다. `if`·`case`·반복문·`{}`·`&&`·`||`·파이프라인·백그라운드로 실행될지 모르는 대입·`cd`는 가능한 값 모두로 판정하고(값이 없던 변수는 빈 값도), 가능한 값이 8개를 넘으면 알 수 없는 값이다. `cd`와 `mktemp`는 실패할 수 있어 `&&`로 이어진 명령만 새 폴더·새 이름 하나로 읽고, `;`·줄바꿈 뒤에는 원래 폴더·빈 값도 판정한다. `rm ""`처럼 빈 문자열 대상은 지우는 것이 없다. 반복문 몸통에서 바뀌는 변수로 다시 대입하거나 `cd`하면 알 수 없는 값이다. PowerShell 항목: 같은 명령의 `$x = Join-Path <a> <b>`는 두 값을 알 때 경로로 계산한다. "command substitution, or in PowerShell any expression such as `(Join-Path …)`" 줄은 위 두 예외를 가리키게 고친다.
- 178행 표 "A file or folder this session made"의 첫 칸: `cp`(목적지, 또는 목적지 폴더 안의 원본 이름; `mv`는 세지 않음), 같은 호출 안의 글자 그대로 쓴 변수(`P=out.json; echo x > "$P"`)와 글자 `cd` 뒤 상대 경로, 지우는 쪽이 서브에이전트면 그 서브에이전트가 만든 것.
- 한계 문단: "A variable assigned only in a `&&` line, with no value before it, keeps the assigned value even though a failed step before it leaves the variable empty or inherited: `false && P=/tmp/; rm -rf "${P}src"` deletes `./src` but is read as `/tmp/src`."

- [ ] **Step 2: 버전**

Run: `npm version 0.7.0 --no-git-tag-version`
Expected: `package.json`, `package-lock.json`의 `version`이 `0.7.0`

- [ ] **Step 3: 전체 확인**

Run: `npm test` 그리고 `npm run typecheck` 그리고 `npm run build`
Expected: 모두 PASS·성공

- [ ] **Step 4: 커밋**

```bash
git add README.md
git commit -m "docs: describe mktemp and Join-Path paths, maybe-run assignments and the wider session-file check"
git add package.json package-lock.json
git commit -m "chore: version 0.7.0"
```

- [ ] **Step 5: 볼트 기록**

볼트 `Projects/claude_alarm/docs/tasks/2026-11-13-claude-jev-advisor-사용-점검.md`의 "2026-12-10 재점검" 아래에 "0.7.0 구현" 절을 더한다: 커밋 범위, Task 8 재생 결과(결정 변화 표, 이유를 적은 변화), 남은 확인(Task 10). 쓰기 전에 볼트 루트 `_작성규칙.md`를 읽는다.

---

### Task 10: 실제 세션 확인 (컨트롤러 + 사용자, 서브에이전트에 맡기지 않음)

설치한 훅이 새 세션에서 도는지 봐야 해서 구현자에게 보내지 않는다.

- [ ] **Step 1: 설치**

Run: `npm pack` 그리고 `npm i -g ./delt-claude-jev-advisor-0.7.0.tgz` 그리고 `claude-jev-advisor install rm`
Expected: `npm ls -g @delt/claude-jev-advisor --depth=0`이 `0.7.0`, `claude-jev-advisor status`가 rm 훅이 설치되고 켜져 있다고 보여 줌(`--version` 명령은 없고 `status`는 버전을 찍지 않는다)

- [ ] **Step 2: 새 세션에서 확인 (사용자에게 새 세션을 열어 달라고 요청)**

- `T=$(mktemp -d) && echo hi > "$T/a" && rm -rf "$T"`가 묻지 않고 통과
- PowerShell: 먼저 쓰지 않은 이름을 하나 정한다(`cja-check-<지금 시각 숫자>`, `Test-Path`로 없음을 확인). 그 이름으로 `$t = Join-Path $env:TEMP "cja-check-<숫자>"; New-Item -ItemType Directory $t -ErrorAction Stop; Remove-Item -Recurse $t`가 묻지 않고 통과(`New-Item`이 실패하면 `-ErrorAction Stop`으로 그 자리에서 멈춰 다른 폴더를 지우지 않는다)
- 서브에이전트에게 프로젝트 폴더에 Write로 시험 파일을 만들고 지우게 했을 때, 로그(`~/.claude/claude-jev-advisor/log/<YYYY-MM>.jsonl`)의 그 항목에 `agentId`와 `jev` 필드가 있음

Expected: 셋 다 확인. 하나라도 안 되면 로그 항목(`decision`, `reason`, `skipped`)을 보고 원인을 찾는다.

- [ ] **Step 3: 결과를 볼트 노트(Task 9 Step 5와 같은 절)에 적는다**
