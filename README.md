# claude-jev-advisor

Unofficial helpers for [Claude Code](https://claude.com/claude-code), installed as command hooks in `~/.claude/settings.json`. They use [TypeSafe](https://typesafe.ai) Jev for judgments that need to understand the conversation.

What is sent to TypeSafe's Jev API (`api.typesafe.ai`):

- `context`: your last three requests (typed by you, or sent through a channel or from another Claude Code session), each cut to its first 1,000 characters, and Claude's last reply, cut to its first and last 1,500 characters.
- `rm`: only for a delete it would otherwise ask about that cannot be restored, and only when the target is a file this session made or a folder git ignores. It sends the path, the delete command and its description, up to three tool calls of this session that name the target (each cut to 600 characters; when a subagent deletes, its own calls count too), and for a folder up to ten of its file names.

Not affiliated with Anthropic or TypeSafe.

| Helper | What it does | Systems |
|---|---|---|
| `context` | At the end of each turn, suggests `/compact` or `/clear` when the conversation is large and the work has reached a stopping point. Shown at the end of Claude Code's bottom row. | Any |
| `rm` | Asks before a Bash or PowerShell command deletes real files (`rm`, `Remove-Item`, `del`, `rd`, also inside `sh -c`, `powershell -Command` or `cmd /c`). Lets temp files through and refuses a delete whose targets it cannot work out. The ask is lifted when every target can be restored from git or from an identical copy, and Jev can lift it for a test file this session made or a folder git ignores. | Windows |

## Requirements

- Node.js 18 or later
- Claude Code (the bottom-row display and the advice button use Claude Code mods, an early-access feature that may change between releases)
- A TypeSafe API key for the `context` helper and for the Jev check of the `rm` helper, in `TYPESAFE_API_KEY` or in a key file (`--key-file`). Without a key, `rm` asks about every real file.
- Windows for the `rm` helper. On other systems `install` skips it and says why. It reads PowerShell commands with Windows PowerShell, which comes with Windows, or with PowerShell 7 when `pwsh` is on `PATH`, the same one Claude Code uses. That includes the `pwsh.exe` app execution alias that the MSIX package (winget, Microsoft Store) puts in `%LOCALAPPDATA%\Microsoft\WindowsApps`. It was checked with Windows PowerShell 5.1 and PowerShell 7.7.

## Install

```bash
npm i -g @delt/claude-jev-advisor
```

Then register the hooks:

```bash
claude-jev-advisor install
```

When the context helper is installed and no key is found, `install` asks for your TypeSafe API key. What you type is hidden. It checks the key with one small Jev call and saves it to `~/.claude/claude-jev-advisor/jev-key.env`. Press Enter to skip; `claude-jev-advisor key` asks again later. Instead of typing it, you can set `TYPESAFE_API_KEY`, or pass `--key-file <path>` to a file holding a line `TYPESAFE_API_KEY=...` (then only that path is saved). The key is never printed or logged. On Windows that file is protected by your user folder's permissions only.

Before it changes `~/.claude/settings.json`, `install` copies it to `~/.claude/backups/settings.json.<YYYY-MM-DD-HHmmss>-before-claude-jev-advisor`. If a backup from the same second already exists, it adds `-2`, `-3` and so on instead of overwriting it. It then adds or replaces only this package's entries. Running it again with the same version changes nothing. With the mod display it also binds `ctrl+x ctrl+f` in `~/.claude/keybindings.json` (see the context helper below), backing that file up the same way first.

After upgrading from 0.2 or earlier, run `claude-jev-advisor install rm` again so that the rm hook also covers the PowerShell tool. Until you do, `status` shows `Bash only`.

After upgrading from 0.3 or earlier, run `claude-jev-advisor install context` again so that it binds `ctrl+x ctrl+f` for the advice button. Until you do, `status` shows `shortcut: none - run "claude-jev-advisor install context" ...`.

The hooks also reach Claude Code sessions that are already open. The bottom-row display and the advice button start with the next new session; sessions that already show the bottom-row display pick up an upgrade by themselves. Turning a helper on or off applies at once, even to open sessions.

## Commands

| Command | What it does |
|---|---|
| `claude-jev-advisor install [rm] [context] [--lang ko\|en] [--key-file <path>] [--display mod\|statusline\|message]` | Registers the hooks (backs up `settings.json` first) and switches the helpers on |
| `claude-jev-advisor uninstall [rm] [context]` | Removes this package's hooks and display from `settings.json` |
| `claude-jev-advisor on [rm] [context]` / `off [rm] [context]` | Switches helpers on or off without touching `settings.json` |
| `claude-jev-advisor status` | Shows what is registered and on, the display, the shortcut, whether a key is set, the thresholds and the last judgment |
| `claude-jev-advisor report [--days 7] [--turns]` | Lists the advice by episode with what followed (compacted, cleared, compacted while away, auto-compacted at the limit, kept going, session deleted, transcript not found), marks band presses, and summarizes the `rm` decisions with your answers and waits |
| `claude-jev-advisor key` | Asks for the TypeSafe API key, checks it and saves it (needs an interactive terminal) |
| `claude-jev-advisor help` | Prints the usage |

If you leave out the helper names, the command applies to all helpers. The display is set up when `context` is installed; run `claude-jev-advisor install context --display <mode>` to switch it.

## The context helper

When a turn ends, a `Stop` hook reads the size of the conversation from the session transcript. If the turn's last reply is not in the transcript yet, it waits up to 3 seconds for it. From 250k tokens it asks Jev two questions about the last three requests and the last reply:

- has Claude finished or handed back the work asked for, so this is a natural break?
- does the reply close a whole stage of the work (a plan carried out and pushed, a release, a finished investigation, a design or plan saved as a document), so the next stage can start from the saved results?

The answer is saved for the display. Nothing is added to what Claude sees, so it costs no Claude tokens. If Jev does not answer within 8 seconds, only the size is shown. While a subagent or a workflow runs in the background, the turn counts as work in progress and Jev is not asked; background shells and monitors do not count.

With the mod display (the default):

| Situation | Bottom row | Above the prompt |
|---|---|---|
| Under 250k, or no judgment (no key, Jev unreachable) | `52k +12k` | |
| Work in progress | `🟢 312k +38k` | |
| A whole stage closed (from 250k) | `312k +38k` | `🟡 312k +38k 새롭게 시작하는 건 어떠세요?` and a `/clear` button |
| Work finished, stage goes on (from 250k) | `312k +38k` | `🟡 312k +38k 지금까지 정리하고 이어가는 건 어떠세요?` and a `/compact` button |
| Within 20% of auto-compact, with one of the two above | `790k +38k` | `🔴 790k +38k 18%`, the advice and its button |
| Within 20% of auto-compact otherwise | `🔴 790k +38k 18%`, then ` · 작업이 끝나면 정리하고 이어가는 건 어떠세요? /compact` while the work is still going | |

`+38k` is how much the conversation grew in the last request, counted from when it was sent. It is left out when the conversation did not grow, for example after a `/compact`. The band repeats the size so you need not look down for it while it is up; the bottom row keeps it too, so it never moves. The `statusline` and `message` displays show the whole advice on one line instead, without the increase: `🟡 312k 새롭게 시작하는 건 어떠세요? /clear` and so on.

The button runs `/compact` or `/clear` at once; a `/clear` can be undone with `/resume`. Click it, press `ctrl+x ctrl+f`, or press `ctrl+x tab` and then Enter. It is not drawn while a request runs or while Claude Code waits for your answer to a question, and once pressed it stays away until Jev judges a newer reply. A refused `/compact` (too few messages, for example) shows the reason in a toast.

`install` writes the shortcut to `~/.claude/keybindings.json` as `"ctrl+x ctrl+f": "diff:back"` in the `DiffDialog` block. Claude Code lets a mod's button take the key of one of its own actions while that action is not in use; `diff:back` has no key of its own and works only inside the diff dialog, where `ctrl+x ctrl+f` keeps doing that. If `ctrl+x ctrl+f` is already bound in your file, or the file cannot be read, `install` leaves the file alone and says so, and the button is pressed with a click or `ctrl+x tab`. Both keys are pressed with `ctrl` on purpose: with a Korean or other input method on, a plain letter after `ctrl+x` arrives as another character and the chord would not match. `uninstall context` and switching to another display take the line out again if it is still ours. To keep `install` from binding it, set `"ctrl+x ctrl+f": null` in any block of that file.

With `--lang en` the advice reads `Start fresh? /clear`, `Wrap up what you have and continue? /compact` and `When this work is done, wrap up and continue? /compact`.

Judging starts at 250k because a conversation passes 100k after a request or two, and compacting a small conversation costs more than it saves. If you set `compactMinTokens` above `minTokens`, finished work between the two stays green. The suggestion is hidden while a new request runs, and a judgment made before a `/compact` is dropped.

| `--display` | Where |
|---|---|
| `mod` (default) | At the end of the bottom row, after `⏵⏵ … mode on`, and advice that can be acted on in a band above the prompt with a button. A small Claude Code mod in the package's `mod/` folder draws both. The mod is listed in `env.CLAUDE_CODE_PLUGIN_DIRS` and told the data folder through `pluginConfigs`. |
| `statusline` | Claude Code's status line, the row above the bottom row. An existing status line of yours keeps running first, with our text after it, and is put back when you switch away or uninstall. On Windows that command runs in Git Bash when it is installed and in PowerShell otherwise, as Claude Code runs it; it gets 2 seconds. No red zone, because the auto-compact threshold is not known there. |
| `message` | A `Stop says: …` line in the transcript when there is advice. Claude does not see it. No red zone. |

With the `mod` display the band's advice is also written to `advice/<session>.json` in the data folder, as `{ "kind": "compact" | "clear" | null, "at": … }`, when it changes. [claude-alarm](https://www.npmjs.com/package/@delt/claude-alarm) 1.9 or later reads it to highlight the matching `/compact` or `/clear` button on its dashboard. A session that never had advice gets no file.

`claude-jev-advisor report` lists the advice by episode with the time, the session, the size, Jev's answers, the start of the last request and what followed: compacted, cleared, compacted while away, auto-compacted at the limit, kept going, session deleted, or transcript not found. `--turns` prints one line per advice turn. It marks the advice you pressed the band button for and ends with the `rm` decisions, your answers and how long each waited.

## The rm helper

It runs before every Bash and PowerShell tool call (`PreToolUse`, matcher `Bash|PowerShell`, 15-second timeout) and looks at:

- Bash: `rm`, `rmdir` and `xargs`
- PowerShell: `Remove-Item` and its aliases `ri`, `rm`, `del`, `erase`, `rd` and `rmdir`, `[System.IO.File]::Delete` and `[System.IO.Directory]::Delete`, and `Delete()` right on what `Get-Item` returned (`(Get-Item x).Delete()`), read as the path `Get-Item` was given, in a command that defines no function, alias or module and runs no script file. A `Get-Item` result kept in a variable first (`$i = Get-Item x; $i.Delete()`) is not read: the variable can come to hold another file in ways the reader cannot rule out. PowerShell's own parser and parameter binder read the command, so aliases, shortened parameter names, positional paths and nested blocks count as PowerShell reads them. PowerShell is started only when the command holds one of these words or a shell name, and takes about 0.3 seconds.
- shells started inside a command, up to three levels deep: `sh -c` and `bash -c`, `powershell -Command`, `pwsh -c` and `-EncodedCommand`, and `del`, `erase`, `rd` and `rmdir` in `cmd /c`

| Target | Result |
|---|---|
| Inside `%TEMP%`/`%TMP%` or `/tmp` | No decision. Claude Code's normal permission handling applies. |
| A path with a `.superpowers` folder in it | No decision |
| A path that does not exist | No decision |
| A path inside a build folder (`target`, `build`, `dist`, `out`, `node_modules`, `coverage`, `__pycache__`, `.pytest_cache`, `.gradle`, `.next`, `.nuxt`, `.turbo`, `.cache`, `bin`, `obj`) that git ignores as a folder. A file git ignores by its own name, such as `.env` in a `bin` folder git does not ignore, still counts | No decision |
| A PowerShell path on a drive that is not a file system (`Env:`, `Alias:`, `Function:`, `Variable:`, `HKCU:`, `HKLM:`, `Cert:`, `WSMan:`, `Registry::`) | No decision |
| `Remove-Item … -WhatIf` | No decision |
| A network path (`\\server\share\…`) | `ask`, without looking the path up |
| Any other existing file or folder | `ask`, with the reason `실제 파일 삭제: <paths>` ("deleting real files"), unless every target can be restored (see [When the ask is lifted](#when-the-ask-is-lifted)), or Jev lifts it |
| A PowerShell command its parser cannot read (a syntax error, PowerShell not answering within 3 seconds, a nested PowerShell command left when the hook has spent 9 seconds reading, an answer it does not expect), or one that deletes and runs code it cannot follow (`& $name`, unless the name works out to a path ending in `.ps1`, `.bat` or `.cmd` and the command defines no function, alias or module, which runs like a script written out; `Invoke-Expression`, `Start-Process` or `Set-Alias` with an argument it cannot work out, `[scriptblock]::Create`, `.Invoke()`, a `Delete()` method in a command that gets file objects from `Get-ChildItem`, `New-Item`, `-PassThru` or a `Get-Item` it cannot tie to that `Delete()`), or makes a drive with `New-PSDrive` | `ask`, with the reason `삭제 명령을 분석하지 못함: <start of the command>` ("could not read the delete command"). Jev is not asked. |
| A target it cannot work out | `deny`, with a hint to rewrite the command using literal paths |

A target cannot be worked out when it uses:

- in Bash, shell variables other than literal assignments in the same command and `TEMP`, `TMP`, `TMPDIR`, `HOME`, `USERPROFILE`, `LOCALAPPDATA` and `PWD`, except that `$$` and `$PPID`, which Bash always fills with digits, are allowed inside double quotes in a path that lands in the temp folder whatever the digits are (`rm -f "/tmp/out_$$"`); a known variable outside double quotes whose value holds a space or a tab, or any variable outside double quotes when the command names `IFS`, since Bash would split it into more paths; a word that mixes a variable with a `$` kept as text (`'$HOME'$S`, `\$x$S`), and `$'…'` or `$"…"` quoting; in PowerShell, variables other than one plain top-level assignment in the same command (a variable written any other way, such as `+=`, a loop, a function parameter, `Set-Variable`, `$script:`, `-OutVariable`, or its name handed to a command as text, is unknown, and so are variables PowerShell fills itself such as `$_` and `$args`), `$env:TEMP`, `$env:TMP`, `$env:TMPDIR`, `$env:HOME`, `$env:USERPROFILE`, `$env:LOCALAPPDATA`, `$HOME` and `$PWD` (unless the command assigns it); in `cmd`, variables other than `%TEMP%`, `%TMP%`, `%USERPROFILE%`, `%LOCALAPPDATA%` and `%CD%`
- command substitution, or in PowerShell any expression such as `(Join-Path …)`, `$(…)` or `@splat`, with two exceptions:
  - in Bash, the guard recognizes `X=$(mktemp …)` as a new name inside the temp folder when the substitution is the whole value and uses only `-d`, `-q`, `-u`, `-t`, `--tmpdir` and `--suffix=`. A plain template with at least three consecutive `X`s requires `-t` or `--tmpdir`. The value is unknown if the command touches `TMPDIR`, `PATH`, `BASH_CMDS` or `BASH_ALIASES`, uses `hash`, `enable`, `eval` or `source`, changes the function or alias named `mktemp`, writes through a name built at runtime, or declares a nameref without a target (`declare -n r`). The value is also unknown for a variable written with `read`, `printf -v`, `getopts`, `wait -p`, `coproc`, `exec {T}>…`, `${T:=…}`, `+=`, an arithmetic expression or subscript, or another assignment form the guard cannot track. A standalone assignment can leave the variable empty if `mktemp` fails. Commands chained to it by `&&` see the new name alone. After `;` or a new line the guard also checks the empty value (`"${T}src"` becomes `./src`). `rm ""` deletes nothing
  - in PowerShell, `$x = Join-Path <a> <b>` in the same command is worked out as a path when both parts are known file-system paths (not a provider path such as `Env:` or a drive-relative `C:`) and the command has no splat, redirection, extra argument or redefinition of `Join-Path`. An item command such as `New-Item`, `Set-Item` or `Copy-Item` given a path that is not fixed text counts as a possible redefinition, since that path may be `function:\Join-Path`: create the folder with `mkdir $t` instead of `New-Item -ItemType Directory $t`
- in Bash, an assignment or a `cd` that may not run (inside `if`, `case`, a loop or a function body, after `&&` or `||`, in a pipeline or in the background) is judged with every value it may leave. A variable that had no value before may also be empty. More than eight possible values or paths make the target unknown. When a `cd` can fail, commands chained to it by `&&` run in the new folder, and after `;` or a new line the guard checks the original folder too. A plain `cd` or `pushd` at the start of its list counts as successful on its branch when it has one folder operand without options and every possible value names a folder that exists when the hook runs. Negated commands, pipelines and background lists keep the original folder as a possibility. An assignment in a loop that reads a value changed in that loop (`A="$A/.."`) is unknown. In a function body, an assignment or `cd` that reads a variable is unknown
- `xargs` feeding `rm` or a shell that deletes, PowerShell pipeline input feeding `Remove-Item` (`Get-ChildItem … | Remove-Item`), or a shell given no script of its own, which reads one from a pipe, a heredoc or a here-string (`… | bash`, `bash <<EOF`, `powershell -`), in a command that holds a delete word
- brace expansion
- a wildcard in a folder name
- a `cd`, `pushd`, `Set-Location` or `Push-Location` to such a path earlier in the command, a `popd`, a `pushd` without arguments or `Pop-Location`, or a location change inside a PowerShell block; in PowerShell also a relative path inside a loop, a function or a script block when the command changes location anywhere
- in PowerShell, a variable or a relative path after the command runs a script file (`& "$W\x.ps1"`, `. "$W\x.ps1"`), which may change both, and any deletion in a loop or block of such a command
- a PowerShell drive other than a drive letter and the non-file drives above, such as one made with `New-PSDrive`
- a nested shell whose script is not fixed text and holds a delete word, or shells nested more than three deep that delete
- a nested shell argument with more than one possible value
- a Bash variable assigned only in a subshell and read after it exits
- a relative `cd`, a `popd` or a `pushd` without arguments inside a Bash loop
- in `cmd`, a delete on a line that uses `if`, `else`, `for`, `call`, `start` or unquoted parentheses, or starts a command with a name it cannot read: write plain `del` or `rd` lines instead, with names that hold parentheses in double quotes

A Bash arithmetic command (`((T=5))`, `for ((i=0; …))`) leaves each name it assigns with its old value or a number, which is read as `0`.

A Bash `cd` to a bare relative name (`cd src`, not `cd ./src`) is unknown when the hook's environment has `CDPATH` or the command names it. A `CDPATH` set only in the shell's startup files, which the hook does not read, is not seen.

It is there to catch a deletion made by mistake, not one written to get past it. A command that redefines what a name means (a function named `Remove-Item`, a function, alias or variable written under a name built from pieces, `IFS` set through a name built from pieces) can make it read a different path from the one the shell uses.

A variable assigned only in a `&&` line, with no value before it, keeps the assigned value even though a failed step before it leaves the variable empty or inherited: `false && P=/tmp/; rm -rf "${P}src"` deletes `./src` but is read as `/tmp/src`. When the guard counts a `cd` as successful based on the folder check above, removing or renaming that folder before the `cd` can cause a deletion in the original folder without asking.

It does not see deletions made any other way:

- in PowerShell, `Remove-ItemProperty`, `Clear-RecycleBin`, an object's `Delete()` in a command that gets no file objects, COM file objects (`Scripting.FileSystemObject`'s `DeleteFile` and `DeleteFolder`), provider methods such as `$ExecutionContext.InvokeProvider.Item.Remove`, and code that builds a command's name or text from pieces while it runs (`[char]` codes, joined strings); the reader is not a sandbox
- script files: `powershell -File`, `pwsh script.ps1`, `bash script.sh`, a `.bat` file
- other commands or programs, such as `find -delete`, `git clean`, or Node or Python code that deletes files

What its decisions do depends on Claude Code's permission mode:

| Mode | `ask` | `deny` | No decision |
|---|---|---|---|
| `auto` | A prompt. The auto mode classifier can still block the call but cannot approve it on its own (Claude Code 2.1.211 or later). | Blocked | The classifier decides |
| `bypassPermissions` | A prompt. Claude Code's documentation does not say this; it was seen in a test on 2026-10-03. | Blocked | Runs |
| Other modes | A prompt (`dontAsk` refuses the call instead) | Blocked | Claude Code's normal permission handling |

### When the ask is lifted

First the hook checks whether every target can be restored. This is done by code, needs no key and sends nothing to Jev. A command with more than 10 targets skips this check, and targets not reached within its time budget (8 seconds) keep the ask. `"recoverable": false` in the `rm` config switches it off.

| Target | Lifted when |
|---|---|
| A file in a git repository | It is tracked and unchanged, or its exact content is in some commit (`git log --all --find-object`). A file marked assume-unchanged or skip-worktree gets the content check. |
| A file with an identical copy | The command itself names the copy (`diff repo.md vault.md`, then the delete), or copies one file onto the deleted one (`cp`, `copy`, `Copy-Item`, `cpi`). The copy is compared by content (CRLF against LF alone does not count as a difference), up to 2 MB, and is not itself a target, not inside a target folder and not a hard link of a target. A command that also deletes something the guard passes over (temp, `.superpowers`, build folders) never counts a copy. |
| A folder in a repository | It is clean, its ignored files are only in build folders above that git ignores as folders, and it holds no assume-unchanged or skip-worktree file and no nested repository or submodule. |
| A linked worktree | Its folder is the worktree root, it is clean (no changes, no untracked files, no ignored files outside the build folders, no assume-unchanged or skip-worktree file, no nested repository), and its `HEAD` is in another local or remote branch (merged). |
| A folder outside git | It holds only merged linked worktrees or empty folders, one level deep and at most 10. |
| A folder with its own `.git` folder | Never. It always asks. |

A copy counts only when the whole command is plain: each statement is a delete, a read without options (`diff`, `fc`, `cmp`, `cat`, `type`, `Get-Content`, `Compare-Object`, `Get-FileHash`, `sha256sum`, `md5sum`, `certutil -hashfile <file> [ALG]`) or a plain copy (`cp`, `copy`, `Copy-Item`, `cpi`) of one file onto one of the deleted files. The command may use only plain characters (no redirects, variables, `$`, parentheses, braces, `#`, `@`, wildcards or curly quotes), command names written bare, and in Bash no unquoted backslash. Anything fancier asks. A copy made by the same command does not count, because the hook runs before the command does.

When everything is lifted, the hook makes no decision and shows `[jev-advisor] 되살릴 수 있어 묻지 않고 지웁니다: out.json (git), a.md (사본 b.md)` (with `--lang en`, `Recoverable, so deleted without asking: …`). When recovery lifts some targets and Jev the rest, one such line shows `(Jev 0.93)` for the Jev ones. When a target is not lifted, the ask reason gets a note for it:

| Note (`ko` / `en`) | Meaning |
|---|---|
| `git에 없음: <path>` / `not in git: <path>` | Git does not know it (also an untracked or ignored file inside a folder) |
| `바뀜: <path>` / `changed: <path>` | The file or folder has changes git does not hold |
| `병합 안 됨` / `not merged` | The worktree's branch is not merged |
| `저장소` / `a repository` | The folder is or holds a repository (`: <path>` names it when it is inside the folder) |

Then Jev sees only the targets recovery did not lift. The facts are checked by code; Jev only judges what the target is for. Jev is asked only when every one of those targets is one of these (at most five):

| Target | Checked first | Jev is asked |
|---|---|---|
| A file or folder this session made | Not tracked by git; the first call of this session that names it created it: a Write that made a new file, or a shell command whose `>` redirect, `touch`, `mkdir`, `curl -o` or `cp` makes it (for two operands, `cp` counts the source name inside a destination ending in `/` or `\`, or the destination itself with `-T` or `--no-target-directory`. An ambiguous destination does not count. With `-t` or multiple sources, `cp` counts the source names inside the destination folder; `mv` does not count; in Bash, a variable set to plain text earlier in the same call, `P=out.json; echo x > "$P"`, and a relative name after a plain `cd` chained by `&&` in the same call count too; when a subagent deletes, what that subagent made counts as well) (deletes do not count, and a Read, an Edit or any other shell command first means it was already there; PowerShell's `New-Item`, `Set-Content` and `Out-File` are not recognized yet, so a file made with them keeps the ask); a folder holding a git repository never counts; made after the session started; for a folder, every file inside too, and at most 50 files | Is it a throwaway made only to try something out? |
| A folder git ignores, outside the build folders above | It is a folder (a single ignored file such as `.env` still asks) | Is it generated output or a cache that is made again? |

When Jev answers 0.8 or more for every target, the hook makes no decision (the last column of the table above), and a line like `[jev-advisor] Jev가 이 세션의 시험 파일로 판단해 묻지 않고 지웁니다: out.json (0.93)` is shown. Otherwise the ask stays, with Jev's answer added: `실제 파일 삭제: …\out.json · Jev: 시험용 파일일 확률 0.42`. Without a key, when Jev fails, or with `"jev": false`, every real file asks as before. A `deny` is never sent to Jev.

`install rm` also replaces an older personal hook at `~/.claude/hooks/rm-guard/rm-guard.mjs` if one is registered. Its files are left in place.

If a hook of this package fails in any way, it prints nothing and exits 0, so it never blocks Claude Code. A failure during the Jev check of `rm` leaves the ask in place.

## Uninstall

npm does not run uninstall scripts, so remove the hooks before removing the package:

```bash
claude-jev-advisor uninstall
npm rm -g @delt/claude-jev-advisor
```

If the package is removed first, the hook entries point to a missing file. Claude Code keeps running, but the helpers are off. To clean up, reinstall the package and run `claude-jev-advisor uninstall`, or delete the entries from `settings.json` by hand.

A key saved by `install` or `key` stays in `~/.claude/claude-jev-advisor/jev-key.env`; delete that file if you no longer need it.

## Files

| Path | Contents |
|---|---|
| `~/.claude/claude-jev-advisor/config.json` | Switches and settings that differ from the defaults. A missing or broken file reads as the defaults. A value of the wrong type falls back to its default, so only `"enabled": false` turns a helper off. |
| `~/.claude/claude-jev-advisor/state/<session>.json` | The last judgment of each open session, read by the display. Removed when the session ends. |
| `~/.claude/claude-jev-advisor/advice/<session>.json` | The advice the band shows (`mod` display), for claude-alarm's dashboard. Removed when the session ends. |
| `~/.claude/claude-jev-advisor/presses/<session>-<time>.json` | One file per band press, kept for the report. |
| `~/.claude/claude-jev-advisor/log/YYYY-MM.jsonl` | One line per context judgment and per `rm` decision (including targets passed over and why): the size, or the tool (`Bash` or `PowerShell`) and the command, what was sent to Jev (parts of your conversation), the answers and the result. Never the key. |
| `~/.claude/claude-jev-advisor/statusline-before.json` | Your own status line while `--display statusline` is in use |
| `~/.claude/claude-jev-advisor/jev-key.env` | Your TypeSafe API key, when you typed it in `install` or `key` |
| `~/.claude/backups/settings.json.*-before-claude-jev-advisor` | Copies of `settings.json` from before each change |
| `~/.claude/keybindings.json` | The `ctrl+x ctrl+f` line, with the `mod` display |
| `~/.claude/backups/keybindings.json.*-before-claude-jev-advisor` | Copies of `keybindings.json` from before each change |

Defaults:

```json
{
  "lang": "ko",
  "keyFile": null,
  "display": "mod",
  "shortcut": null,
  "context": { "enabled": true, "minTokens": 250000, "compactMinTokens": 250000, "redRemainingPct": 20, "unitDoneYes": 0.6, "phaseDoneYes": 0.6 },
  "rm": { "enabled": true, "jev": true, "recoverable": true, "throwawayYes": 0.8, "maxDirFiles": 50 }
}
```

`minTokens` is where judging starts, `compactMinTokens` where `/compact` is suggested, `redRemainingPct` where the red zone starts, and `unitDoneYes` / `phaseDoneYes` are the Jev probabilities needed for "work finished" (`/compact`) and "stage closed" (`/clear`). For `rm`, `jev` switches the Jev check, `recoverable` switches the check that lifts the ask for what git or a copy can restore, `throwawayYes` is the probability needed to lift an ask, and `maxDirFiles` the most files a folder of this session may hold. `shortcut` is set by `install`: the key it bound, or `null` when it bound none.

`config.json` keeps only the values you changed, with `"version": 2`. A config written by 0.1.x, which saved every value, has its old default thresholds (`minTokens` 100000, `compactMinTokens` 200000, `unitDoneYes` 0.7) read as unset, so the new defaults apply.

## Development

```bash
git clone https://github.com/delt96/claude-jev-advisor.git
cd claude-jev-advisor
npm ci
npm test          # node:test via tsx; tests use temporary home folders and never call Jev
npm run typecheck
npm run build     # dist/*.js and mod/hooks/register.js
```

## License

MIT
