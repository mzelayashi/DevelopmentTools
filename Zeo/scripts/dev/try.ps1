<#
.SYNOPSIS
  pnpm zeo:try: switch the owner's main checkout between main and a pending version (an open pull request or the
  integration branch) by picking it from a numbered list, then optionally start the owner's app.

.DESCRIPTION
  Automates the manual procedure step by step and prints every git command it runs:
    1. git status --porcelain            show unsaved files (untracked / unrelated changes are fine; git decides)
    2. git fetch origin                  download the latest branches (changes no files of yours)
    3. pick a version                    main first, then open PRs (gh pr list); the "ready" label first
    4. switch                            pending: git switch --detach origin/<branch>
                                         main:    git switch main ; git pull --ff-only
    5. install                           only when a lockfile or a package.json changed between the two commits
    6. summary + optional "Start the app now? [Y/n]" (ownerStack.startCommand); go back with the printed command

  Going back works from ANY version, even one whose code has no zeo:try: before switching, this script copies itself
  (plus its settings) to %LOCALAPPDATA%\zeo\<project>\ and prints the exact return command (plus the manual fallback).
  Refuses to leave a detached HEAD that carries commits of your own that no branch holds (they would be orphaned).

  Never commits, pushes, merges, resets, stashes, cleans, discards changes, deletes branches or touches a database.
  Mutating git calls go through Invoke-GitChange, which only allows: fetch origin, switch, pull --ff-only.

  Owner only, main checkout only: refused under Claude Code / agents, in worktrees, outside the owner root
  (ownerStack.root in zeo.config.json, default: the main checkout) and while the owner stack runs (ownerStack.ports).
  -DryRun prints the plan and changes nothing (allowed anywhere).

.EXAMPLE
  pnpm zeo:try                 # numbered list, pick one
  pnpm zeo:try main            # back to main
  pnpm zeo:try ZEO-113         # the open PR whose branch/title carries ZEO-113 (or: pnpm zeo:try 25 for PR #25)
  pnpm zeo:try ZEO-113 -DryRun # show what would happen, change nothing
  pnpm zeo:try -SelfTest       # offline self-test (no git changes, no network)
#>
param(
  [Parameter(Position = 0)][string]$Target = '',
  [switch]$DryRun,
  [switch]$SelfTest
)

$ErrorActionPreference = 'Continue'

# ------------------------------------------------------------------ settings
# From the repo: zeo-config.mjs next to this script. From the stable copy: the zeo-try.json sidecar written with it.
function Read-TrySettings {
  $s = $null
  $cfgScript = Join-Path $PSScriptRoot 'zeo-config.mjs'
  if (Test-Path -LiteralPath $cfgScript) {
    $json = (& node $cfgScript 2>$null) -join "`n"
    if ($json) {
      $c = $json | ConvertFrom-Json
      $s = [pscustomobject]@{
        Project    = [string]$c.project.name
        OwnerRoot  = $(if ($c.ownerStack.root) { [string]$c.ownerStack.root } else { [string]$c.repoRoot })
        Ports      = @($c.ownerStack.ports | Where-Object { $_ })
        StartCmd   = [string]$c.ownerStack.startCommand
        Install    = $(if ($c.worktrees.install) { [string]$c.worktrees.install } else { 'pnpm install' })
        ReadyLabel = [string]$c.delivery.readyLabel
        IdPrefix   = ([string]$c.tasks.prefix).TrimEnd('-').ToUpper()
        MainBranch = $(if ($c.git.mainBranch) { [string]$c.git.mainBranch } else { 'main' })
      }
    }
  }
  if (-not $s) {
    $side = Join-Path $PSScriptRoot 'zeo-try.json'
    if (Test-Path -LiteralPath $side) { $s = Get-Content -Raw -LiteralPath $side | ConvertFrom-Json }
  }
  $s
}

function Say($m, $c = 'Gray') { Write-Host $m -ForegroundColor $c }
function Ok($m) { Say "  [ok] $m" 'Green' }
function Warn($m) { Say "  [!]  $m" 'Yellow' }
function Step($n, $m) { Say ''; Say "Step ${n}: $m" 'Cyan' }
function Show-Cmd($c) { Say "  > $c" 'DarkCyan' }

# ------------------------------------------------------------------ pure logic (covered by -SelfTest)
function Get-GuardProblems([hashtable]$EnvVars, [string]$Root, [bool]$IsWorktree, [bool]$InputRedirected) {
  # Claude Code exports these variables to every tool subprocess.
  $p = @()
  $set = @('CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_PID', 'CLAUDE_CODE_AGENT') |
    Where-Object { $EnvVars[$_] }
  if ($set) { $p += "running under Claude Code ($($set -join ', ') set) - only the owner switches the main checkout, from their own terminal" }
  if ($InputRedirected) { $p += 'input is redirected/piped - zeo:try is interactive and run by the owner at a console' }
  if ($IsWorktree) { $p += 'this is a linked Git worktree (agent workspace) - zeo:try only switches the main checkout' }
  if ($script:OwnerRoot -and ($Root.TrimEnd('\', '/').Replace('/', '\').ToLower() -ne $script:OwnerRoot.TrimEnd('\', '/').Replace('/', '\').ToLower())) { $p += "repo root is $Root, not $($script:OwnerRoot)" }
  $p
}

# Which repo root to act on. From the stable copy the script's own folder may sit inside an unrelated repo (e.g. a
# Git repo in the user profile), so ignore it and the current directory and use only the owner root. From the repo,
# use the script's repo, else the current directory. $Toplevel maps a dir ('' = cwd) to `git rev-parse --show-toplevel`
# output (or $null); injected so -SelfTest can exercise it without git.
function Resolve-TryRoot([string]$ScriptPath, [string]$StablePath, [string]$ScriptDir, [scriptblock]$Toplevel, [bool]$OwnerRootExists) {
  if ($StablePath -and $ScriptPath -and ($ScriptPath -ieq $StablePath)) {
    if ($OwnerRootExists) { return (& $Toplevel $script:OwnerRoot) }
    return $null
  }
  $r = & $Toplevel $ScriptDir
  if (-not $r) { $r = & $Toplevel '' }
  return $r
}

function Get-Slug([string]$Name) { $s = ($Name.ToLower() -replace '[^a-z0-9]+', '-').Trim('-'); if ($s) { $s } else { 'project' } }
function Get-StableCopyPath([string]$LocalAppData, [string]$Slug) { Join-Path (Join-Path (Join-Path $LocalAppData 'zeo') $Slug) 'zeo-try.ps1' }

function Get-ReturnHelp([string]$StablePath) {
  # Printed before and after every switch. The stable copy lives outside the repo, so it exists whatever version is checked out.
  @(
    'Go back to main any time (works from any version, even one without zeo:try):',
    "  powershell -NoProfile -ExecutionPolicy Bypass -File `"$StablePath`" main",
    "Manual fallback (plain git, from $($script:OwnerRoot)):",
    "  git switch $($script:MainBranch)",
    '  git pull --ff-only'
  )
}

function Get-MissingTryWarning([string]$Ref) {
  "$Ref has no scripts/dev/try.ps1, so 'pnpm zeo:try main' will not exist there. Use the return command below instead."
}

function Test-DetachedWorkAtRisk([string]$CurrentBranch, [string[]]$ContainingRefs, [string]$LastReflogSubject) {
  # True when HEAD is detached, no branch/remote/tag contains it, and HEAD last moved by something other than a
  # checkout/switch (i.e. a commit, amend, cherry-pick, merge... made here). Switching away would orphan that work.
  if ($CurrentBranch) { return $false }
  if (@($ContainingRefs | Where-Object { $_ }).Count) { return $false }
  -not ([string]$LastReflogSubject -like 'checkout:*')
}

function Get-FallbackRefArgs {
  # Without gh: only remote branches NOT yet merged into origin/<main> (merged PRs are already in main).
  @('for-each-ref', '--no-merged', "origin/$($script:MainBranch)", 'refs/remotes/origin', '--format=%(refname:short)')
}

function Get-TaskId([string]$Branch, [string]$Title) {
  $pre = [regex]::Escape($script:IdPrefix)
  foreach ($s in $Branch, $Title) { $m = [regex]::Match([string]$s, "(?i)\b$pre-(\d{1,5})\b"); if ($m.Success) { return "$($script:IdPrefix)-$($m.Groups[1].Value)" } }
  ''
}

function ConvertFrom-GhPrJson([string]$Json) {
  $prs = ConvertFrom-Json -InputObject $Json  # PS 5.1 emits a JSON array as ONE object; foreach unrolls it
  $items = foreach ($pr in $prs) {
    if (-not $pr) { continue }
    $labels = @($pr.labels | ForEach-Object { $_.name })
    [pscustomobject]@{
      Kind = 'pr'; Number = [int]$pr.number; Title = [string]$pr.title; Branch = [string]$pr.headRefName
      Draft = [bool]$pr.isDraft; Ready = [bool]($script:ReadyLabel -and ($labels -contains $script:ReadyLabel)); TaskId = (Get-TaskId $pr.headRefName $pr.title); Current = $false
    }
  }
  # ready label first, then newest PR first
  @($items | Sort-Object @{ Expression = { -not $_.Ready } }, @{ Expression = { $_.Number }; Descending = $true })
}

function ConvertFrom-RemoteBranches([string[]]$Refs) {
  # Fallback without gh: origin/<role>/<prefix>-<n>-<slug> and integration branches
  $pre = $script:IdPrefix.ToLower()
  @($Refs | Where-Object { $_ -like "origin/*/$pre-*" -or $_ -like 'origin/integration/*' } | Sort-Object -Descending | ForEach-Object {
      $b = $_.Substring(7)
      [pscustomobject]@{ Kind = 'pr'; Number = 0; Title = '(no PR info - gh unavailable; branch not merged into main)'; Branch = $b; Draft = $false; Ready = $false; TaskId = (Get-TaskId $b ''); Current = $false }
    })
}

function New-VersionList($Pending, [string]$CurrentBranch, [string]$HeadSha, [hashtable]$RemoteShas) {
  $mb = $script:MainBranch
  $main = [pscustomobject]@{ Kind = 'main'; Number = 0; Title = "$mb - merged work (what is live)"; Branch = $mb; Draft = $false; Ready = $false; TaskId = ''; Current = ($CurrentBranch -eq $mb) }
  $list = @($main)
  foreach ($p in @($Pending)) {
    $p.Current = (-not $CurrentBranch -and $HeadSha -and $RemoteShas["origin/$($p.Branch)"] -eq $HeadSha)
    $list += $p
  }
  $list
}

function Format-Version($v) {
  if ($v.Kind -eq 'main') { return $v.Title }
  $id = if ($v.TaskId) { $v.TaskId } else { '(no task id)' }
  $pr = if ($v.Number) { "PR #$($v.Number)" } else { 'branch' }
  $s = "$id  $pr  $($v.Title)  [$($v.Branch)]"
  if ($v.Draft) { $s += '  (draft)' }
  if ($v.Ready) { $s += '  <- ready for your test' }
  $s
}

function Resolve-Version($List, [string]$Choice) {
  $c = $Choice.Trim()
  if (-not $c) { return $null }
  if ($c -ieq 'main' -or $c -ieq $script:MainBranch) { return $List[0] }
  if ($c -match "^(?i)$([regex]::Escape($script:IdPrefix))-\d+$") { return @($List | Where-Object { $_.TaskId -ieq $c })[0] }
  if ($c -match '^#(\d+)$') { return @($List | Where-Object { $_.Number -eq [int]$Matches[1] })[0] }
  if ($c -match '^\d+$') {
    # A list position (1..n) when interactive; otherwise a PR number.
    $byPr = @($List | Where-Object { $_.Number -eq [int]$c })[0]
    if ($script:Interactive -and [int]$c -ge 1 -and [int]$c -le $List.Count) { return $List[[int]$c - 1] }
    return $byPr
  }
  @($List | Where-Object { $_.Branch -ieq $c })[0]
}

function Test-LibrariesChanged([string[]]$ChangedFiles) {
  [bool](@($ChangedFiles | Where-Object { $_ -in @('pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'package.json') -or $_ -like '*/package.json' }).Count)
}

function Get-SwitchCommands($Version) {
  if ($Version.Kind -eq 'main') { return , @(@('switch', $script:MainBranch), @('pull', '--ff-only')) }
  , @(, @('switch', '--detach', "origin/$($Version.Branch)"))
}

function Get-Plan($Version, [bool]$GhOk, [string]$StablePath) {
  $lines = @('git status --porcelain            (show unsaved files; refuse if a detached HEAD holds commits no branch has)', 'git fetch origin                  (download the latest branches)')
  $lines += "copy zeo:try to $StablePath (so the way back works from any version)"
  foreach ($a in (Get-SwitchCommands $Version)) { $lines += "git $($a -join ' ')" }
  $lines += "git diff --name-only <old> <new>  -> $($script:Install) only if a lockfile or a package.json changed"
  if ($script:StartCmd) { $lines += "ask: Start the app now? [Y/n]     -> $($script:StartCmd)" }
  $lines
}

$AllowedGit = @('fetch origin', 'switch *', 'switch --detach origin/*', 'pull --ff-only')
function Test-GitAllowed([string[]]$GitArgs) {
  $s = $GitArgs -join ' '
  [bool](@($AllowedGit | Where-Object { $s -like $_ }).Count) -and $s -notmatch '(?i)(--force|-f\b|--discard|--hard|--merge\b|-c\b|-C\b|--create)'
}

function Get-GitRefusalHelp([string]$Output, [bool]$HeadMoved = $false) {
  if ($Output -match 'would be overwritten') { return 'You have unsaved changes in files that are different in the version you picked. Git refused so it would not overwrite your work. Nothing changed. Save those changes (or ask the lead), then try again.' }
  if ($Output -match '(?i)not possible to fast-forward|diverg') { return 'Your local main has commits that are not on the remote main. Git will not merge them automatically. You are on main; ask the lead how to reconcile it.' }
  if ($Output -match '(?i)invalid reference|not a commit|unknown revision') { return 'That branch does not exist on the remote (any more) - maybe the PR was merged or comes from a fork. Pick another version.' }
  if ($Output -match '(?i)could not resolve host|unable to access|timed out') {
    if ($HeadMoved) { return 'Git could not reach the remote. You ARE switched to main, but it is not updated. Check your internet connection, then run the return command again.' }
    return 'Git could not reach the remote. Check your internet connection and try again.'
  }
  if ($HeadMoved) { return 'Git refused this step (message above). The earlier switch DID happen - see "where you are now" below.' }
  'Git refused this step (message above). Nothing else was changed.'
}

# ------------------------------------------------------------------ self-test (offline, no git changes)
function Invoke-SelfTest {
  function Check($name, $cond) { if ($cond) { Ok $name } else { Say "  [x]  $name" 'Red'; $script:stFail++ } }
  $script:stFail = 0
  # Fixed settings so the self-test does not depend on zeo.config.json.
  $script:OwnerRoot = 'C:\proj'; $script:IdPrefix = 'ZEO'; $script:MainBranch = 'main'; $script:ReadyLabel = 'ready-for-owner-test'
  $script:Install = 'pnpm install'; $script:StartCmd = 'pnpm dev'
  Say 'zeo:try self-test (offline; no git changes, no network)' 'Cyan'

  $p = @(Get-GuardProblems @{ CLAUDECODE = '1' } 'C:\proj' $false $false)
  Check 'refuses under Claude Code' ($p.Count -eq 1 -and $p[0] -like 'running under Claude Code*')
  $p = @(Get-GuardProblems @{} 'C:\proj-wt\ZEO-172' $true $false)
  Check 'refuses in a worktree / outside the main checkout' ($p.Count -eq 2)
  $p = @(Get-GuardProblems @{} 'C:\other\proj' $false $false)
  Check 'refuses in another clone' ($p.Count -eq 1 -and $p[0] -like 'repo root is*')
  $p = @(Get-GuardProblems @{} 'C:/PROJ/' $false $false)
  Check 'allows the owner root (case- and slash-insensitive)' ($p.Count -eq 0)
  $p = @(Get-GuardProblems @{} 'C:\proj' $false $true)
  Check 'refuses piped input' ($p.Count -eq 1)

  $json = @'
[{"number":24,"title":"ZEO-170: lead read-only tools","headRefName":"lead/zeo-170-tools","isDraft":false,"labels":[]},
 {"number":26,"title":"Radar backend","headRefName":"dev/zeo-113-radar","isDraft":true,"labels":[{"name":"ready-for-owner-test"}]},
 {"number":27,"title":"no id here","headRefName":"fix/typo","isDraft":false,"labels":[{"name":"docs"}]}]
'@
  $prs = ConvertFrom-GhPrJson $json
  Check 'parses 3 PRs from gh JSON' ($prs.Count -eq 3)
  Check 'ready label sorted first' ($prs[0].Number -eq 26 -and $prs[0].Ready)
  Check 'then newest first' ($prs[1].Number -eq 27 -and $prs[2].Number -eq 24)
  Check 'task id from branch/title' ($prs[0].TaskId -eq 'ZEO-113' -and $prs[2].TaskId -eq 'ZEO-170' -and $prs[1].TaskId -eq '')
  Check 'draft flag' ($prs[0].Draft -and -not $prs[2].Draft)
  Check 'label shown as ready for your test' ((Format-Version $prs[0]) -like '*<- ready for your test')

  $list = New-VersionList $prs '' 'abc123' @{ 'origin/dev/zeo-113-radar' = 'abc123'; 'origin/lead/zeo-170-tools' = 'def' }
  Check 'main is first' ($list[0].Kind -eq 'main' -and $list.Count -eq 4)
  Check 'marks the checked-out pending version' ($list[1].Current -and -not $list[0].Current -and -not $list[3].Current)
  $list2 = New-VersionList (ConvertFrom-GhPrJson $json) 'main' 'zzz' @{}
  Check 'marks main when on main' ($list2[0].Current -and -not ($list2 | Where-Object { $_.Kind -eq 'pr' -and $_.Current }))

  $script:Interactive = $false
  Check 'resolve main' ((Resolve-Version $list 'main').Kind -eq 'main')
  Check 'resolve ZEO-113 (case-insensitive)' ((Resolve-Version $list 'zeo-113').Number -eq 26)
  Check 'resolve PR number 24 (direct)' ((Resolve-Version $list '24').Number -eq 24)
  Check 'resolve #27' ((Resolve-Version $list '#27').Number -eq 27)
  Check 'unknown id resolves to nothing' ($null -eq (Resolve-Version $list 'ZEO-999'))
  $script:Interactive = $true
  Check 'interactive: list position 2' ((Resolve-Version $list '2').Number -eq 26)
  $script:Interactive = $false

  $fb = ConvertFrom-RemoteBranches @('origin/main', 'origin/HEAD', 'origin/dev/zeo-172-try', 'origin/lead/zeo-170-tools', 'origin/feature-x', 'origin/integration/wave-3')
  Check 'gh fallback: task branches + integration branches only' ($fb.Count -eq 3 -and ($fb | Where-Object { $_.Branch -eq 'dev/zeo-172-try' -and $_.TaskId -eq 'ZEO-172' }) -and ($fb | Where-Object { $_.Branch -eq 'integration/wave-3' }))

  Check 'lockfile change -> install' (Test-LibrariesChanged @('src/a.tsx', 'pnpm-lock.yaml'))
  Check 'npm lockfile change -> install' (Test-LibrariesChanged @('package-lock.json'))
  Check 'nested package.json change -> install' (Test-LibrariesChanged @('services/a/package.json'))
  Check 'source-only change -> install skipped' (-not (Test-LibrariesChanged @('src/package.json.ts', 'docs/x.md')))
  Check 'no change -> install skipped' (-not (Test-LibrariesChanged @()))

  $sp = Get-StableCopyPath 'C:\Users\x\AppData\Local' (Get-Slug 'My Project')
  $plan = Get-Plan $list[1] $true $sp
  Check 'DryRun plan: detach switch to origin branch' (($plan -join "`n") -like '*git switch --detach origin/dev/zeo-113-radar*')
  $planMain = Get-Plan $list[0] $true $sp
  Check 'DryRun plan for main: switch main + pull --ff-only' (($planMain -join "`n") -like '*git switch main*git pull --ff-only*')
  Check 'plan never mentions forbidden git verbs' (-not (($plan + $planMain) -join ' ' | Select-String -Pattern '(?i)git (commit|push|merge|reset|stash|clean|checkout|branch|restore|rm)\b' -Quiet))

  Check 'git allowlist: fetch/switch/pull allowed' ((Test-GitAllowed @('fetch', 'origin')) -and (Test-GitAllowed @('switch', '--detach', 'origin/a/zeo-1')) -and (Test-GitAllowed @('switch', 'main')) -and (Test-GitAllowed @('pull', '--ff-only')))
  Check 'git allowlist: reset/stash/clean/push/commit/force/create refused' (-not ((Test-GitAllowed @('reset', '--hard')) -or (Test-GitAllowed @('stash')) -or (Test-GitAllowed @('clean', '-fd')) -or (Test-GitAllowed @('push')) -or (Test-GitAllowed @('commit', '-m', 'x')) -or (Test-GitAllowed @('switch', '--detach', 'origin/x', '--force')) -or (Test-GitAllowed @('switch', '--discard-changes', 'main')) -or (Test-GitAllowed @('switch', '-c', 'new'))))
  $src = Get-Content -Raw -LiteralPath $PSCommandPath
  $direct = [regex]::Matches($src, '(?m)^[^#\r\n]*?(?<![-\w])git (commit|push|merge|reset|stash|clean|restore|rm|branch -[dD]|checkout)\b') | Where-Object { $_.Value -notmatch "Pattern|'git \(" }
  Check 'script source runs no forbidden git command' (-not $direct)

  Check 'refusal help: overwritten files' ((Get-GitRefusalHelp 'error: Your local changes to the following files would be overwritten by checkout') -like 'You have unsaved changes*')
  Check 'refusal help: ff-only' ((Get-GitRefusalHelp 'fatal: Not possible to fast-forward, aborting.') -like 'Your local main*')

  # The way back works from any version
  Check 'stable copy lives outside the repo in %LOCALAPPDATA%\zeo\<project>' ($sp -eq 'C:\Users\x\AppData\Local\zeo\my-project\zeo-try.ps1')
  $rh = (Get-ReturnHelp $sp) -join "`n"
  Check 'return help: exact command runs the stable copy with main' ($rh -like '*-File "C:\Users\x\AppData\Local\zeo\my-project\zeo-try.ps1" main*')
  Check 'return help: manual fallback git switch main + pull --ff-only' ($rh -like '*git switch main*git pull --ff-only*')
  Check 'target lacks zeo:try: clear warning' ((Get-MissingTryWarning 'origin/dev/zeo-112-x') -like "origin/dev/zeo-112-x has no scripts/dev/try.ps1*'pnpm zeo:try main'*will not exist*")
  Check 'DryRun plan mentions the stable copy' (($plan -join "`n") -like '*zeo\my-project\zeo-try.ps1*')
  # Stable copy under a profile that is itself a Git repo
  $fakeTop = { param($d) switch ($d) { 'C:\Users\x\AppData\Local\zeo\my-project' { 'C:/Users/x' } '' { 'C:/Users/x' } 'C:\proj' { 'C:/proj' } 'C:\proj\scripts\dev' { 'C:/proj' } default { $null } } }
  Check 'stable copy inside a profile repo resolves the owner root, not the profile' ((Resolve-TryRoot $sp $sp 'C:\Users\x\AppData\Local\zeo\my-project' $fakeTop $true) -eq 'C:/proj')
  Check 'stable copy path match is case-insensitive' ((Resolve-TryRoot $sp.ToUpper() $sp 'C:\Users\x\AppData\Local\zeo\my-project' $fakeTop $true) -eq 'C:/proj')
  Check 'stable copy without the owner root -> no root (fails closed)' ($null -eq (Resolve-TryRoot $sp $sp 'C:\Users\x\AppData\Local\zeo\my-project' $fakeTop $false))
  Check 'run from the repo resolves the script repo' ((Resolve-TryRoot 'C:\proj\scripts\dev\try.ps1' $sp 'C:\proj\scripts\dev' $fakeTop $true) -eq 'C:/proj')
  Check 'guard still refuses a profile-repo root' ((Get-GuardProblems @{} 'C:\Users\x' $false $false) -like '*repo root is C:\Users\x*')

  # pull fails after switch main succeeded
  Check 'refusal help after HEAD moved: says the switch happened' ((Get-GitRefusalHelp 'fatal: unable to access https://example.invalid/' $true) -like '*ARE switched to main, but it is not updated*')
  Check 'refusal help after HEAD moved: never says nothing changed' ((Get-GitRefusalHelp 'weird' $true) -notlike '*Nothing else was changed*')

  Check 'gh fallback lists only branches not merged into origin/main' (((Get-FallbackRefArgs) -join ' ') -eq 'for-each-ref --no-merged origin/main refs/remotes/origin --format=%(refname:short)')

  # Commits on a detached HEAD
  Check 'detached + own commit + no ref contains HEAD -> refuse' (Test-DetachedWorkAtRisk '' @() 'commit: try a fix')
  Check 'detached + amend, no ref -> refuse' (Test-DetachedWorkAtRisk '' @('') 'commit (amend): x')
  Check 'detached right after switch, PR force-pushed -> allowed' (-not (Test-DetachedWorkAtRisk '' @() 'checkout: moving from main to origin/a/zeo-1'))
  Check 'detached but a ref contains HEAD -> allowed' (-not (Test-DetachedWorkAtRisk '' @('refs/remotes/origin/a/zeo-1') 'commit: x'))
  Check 'on a branch -> allowed' (-not (Test-DetachedWorkAtRisk 'main' @() 'commit: x'))

  if ($script:stFail) { Say "  FAILED: $($script:stFail) check(s)" 'Red'; exit 1 }
  Say '  [ok] all zeo:try self-test checks passed' 'Green'
  exit 0
}

if ($SelfTest) { Invoke-SelfTest }

# ------------------------------------------------------------------ real run
$Settings = Read-TrySettings
if (-not $Settings) { Say 'zeo:try: settings not found (zeo.config.json via scripts/dev/zeo-config.mjs, or the zeo-try.json next to the stable copy)' 'Red'; exit 2 }
$script:OwnerRoot = [string]$Settings.OwnerRoot
$script:IdPrefix = if ($Settings.IdPrefix) { [string]$Settings.IdPrefix } else { 'ZEO' }
$script:MainBranch = if ($Settings.MainBranch) { [string]$Settings.MainBranch } else { 'main' }
$script:ReadyLabel = [string]$Settings.ReadyLabel
$script:Install = if ($Settings.Install) { [string]$Settings.Install } else { 'pnpm install' }
$script:StartCmd = [string]$Settings.StartCmd
$StackPorts = @($Settings.Ports | Where-Object { $_ })
$StablePath = Get-StableCopyPath $env:LOCALAPPDATA (Get-Slug ([string]$Settings.Project))

$gitToplevel = { param($d) if ($d) { git -C $d rev-parse --show-toplevel 2>$null } else { git rev-parse --show-toplevel 2>$null } }
$Root = Resolve-TryRoot $PSCommandPath $StablePath $PSScriptRoot $gitToplevel ([bool]$script:OwnerRoot -and (Test-Path -LiteralPath $script:OwnerRoot))
if (-not $Root) { Say "zeo:try: not inside a Git checkout (and $($script:OwnerRoot) not found)" 'Red'; exit 2 }
$Root = (Resolve-Path $Root).Path
Set-Location -LiteralPath $Root
$gitDir = (git rev-parse --path-format=absolute --git-dir 2>$null)
$gitCommon = (git rev-parse --path-format=absolute --git-common-dir 2>$null)
$IsWorktree = [bool]($gitDir -and $gitCommon -and ($gitDir.ToLower() -ne $gitCommon.ToLower()))
$envMap = @{}
foreach ($n in 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_PID', 'CLAUDE_CODE_AGENT') { $envMap[$n] = [Environment]::GetEnvironmentVariable($n) }
$problems = @(Get-GuardProblems $envMap $Root $IsWorktree ([Console]::IsInputRedirected))

function Test-Port($port) { $c = New-Object Net.Sockets.TcpClient; try { $c.Connect('127.0.0.1', [int]$port); $true } catch { $false } finally { $c.Dispose() } }
$busy = @($StackPorts | Where-Object { Test-Port $_ })
if ($busy) { $problems += "the owner stack is running (ports $($busy -join ', ') in use) - stop it first" }

Say "zeo:try - switch this checkout between main and a pending version  ($Root)" 'Cyan'
if ($DryRun) { Say '  DRY RUN - prints the plan, changes nothing (no fetch, no switch, no install)' 'Yellow' }
if ($problems) {
  if ($DryRun) { foreach ($p in $problems) { Warn "a real run would be refused: $p" } }
  else { foreach ($p in $problems) { Say "  [x]  refused: $p" 'Red' }; exit 1 }
}
$script:Interactive = (-not $Target)

function Invoke-GitChange([string[]]$GitArgs, [bool]$HeadMoved = $false) {
  if (-not (Test-GitAllowed $GitArgs)) { Say "  [x]  internal guard: 'git $($GitArgs -join ' ')' is not an allowed zeo:try command" 'Red'; exit 3 }
  Show-Cmd "git $($GitArgs -join ' ')"
  $out = & git @GitArgs 2>&1 | ForEach-Object { "$_" }
  $code = $LASTEXITCODE
  foreach ($l in $out) { Say "    $l" 'DarkGray' }
  if ($code) {
    Say "  [x]  git refused (exit $code)." 'Red'
    Say "  What this means: $(Get-GitRefusalHelp ($out -join "`n") $HeadMoved)" 'Yellow'
    return $false
  }
  $true
}

# Step 1 - unsaved files
Step 1 'what is unsaved in this checkout (git status --porcelain)'
Show-Cmd 'git status --porcelain'
$dirty = @(git status --porcelain 2>$null)
if ($dirty) {
  foreach ($l in $dirty) { Say "    $l" 'Yellow' }
  Say '  These stay as they are. New (??) or unrelated files are fine; if one of them differs in the version you pick, git refuses and nothing changes.' 'Gray'
} else { Ok 'nothing unsaved' }
$OldSha = (git rev-parse HEAD 2>$null)
$OldBranch = (git branch --show-current 2>$null)
if (-not $OldBranch) {
  $holders = @(git for-each-ref --contains HEAD --format='%(refname)' 2>$null)
  $lastMove = (git reflog -n 1 --format=%gs HEAD 2>$null)
  if (Test-DetachedWorkAtRisk $OldBranch $holders $lastMove) {
    $m = "you are on a pending version (detached HEAD) and made commits here that no branch holds (last: '$lastMove'). Switching away would hide them (only the reflog would remember them). Keep them first with: git branch keep-$($OldSha.Substring(0, 7))  - then run zeo:try again (or ask the lead)."
    if ($DryRun) { Warn "a real run would be refused: $m" } else { Say "  [x]  refused: $m" 'Red'; Say '  Nothing changed.' 'Yellow'; exit 1 }
  } else { Ok 'detached HEAD holds no commits of your own - safe to switch' }
}

# Step 2 - fetch
Step 2 'download the latest versions (git fetch origin)'
if ($DryRun) { Show-Cmd 'git fetch origin'; Say '    (dry run: skipped - the list below uses what was last fetched)' 'DarkGray' }
elseif (-not (Invoke-GitChange @('fetch', 'origin'))) { exit 1 }

# Step 3 - list
Step 3 'pick the version to run'
$gh = (Get-Command gh -ErrorAction SilentlyContinue).Source
$pending = @(); $ghOk = $false
if ($gh) {
  $json = & $gh pr list --state open --limit 50 --json number,title,headRefName,isDraft,labels 2>$null
  if (-not $LASTEXITCODE -and $json) { try { $pending = @(ConvertFrom-GhPrJson ($json -join "`n")); $ghOk = $true } catch { } }
}
if (-not $ghOk) {
  Warn 'GitHub CLI (gh) unavailable or not signed in - listing task/integration branches not yet merged into main instead (no PR titles or labels)'
  $fbArgs = Get-FallbackRefArgs
  $pending = @(ConvertFrom-RemoteBranches @(& git @fbArgs 2>$null))
}
$remoteShas = @{}
foreach ($l in @(git for-each-ref refs/remotes/origin --format='%(refname:short) %(objectname)' 2>$null)) { $a = $l -split ' ', 2; if ($a.Count -eq 2) { $remoteShas[$a[0]] = $a[1] } }
$List = New-VersionList $pending $OldBranch $OldSha $remoteShas
for ($i = 0; $i -lt $List.Count; $i++) {
  $v = $List[$i]
  $mark = if ($v.Current) { '  * you are here' } else { '' }
  $color = if ($v.Ready) { 'Green' } elseif ($v.Current) { 'White' } else { 'Gray' }
  Say ("  [{0,2}] {1}{2}" -f ($i + 1), (Format-Version $v), $mark) $color
}
if ($Target) { $choice = $Target }
elseif ($DryRun) { Say ''; Say "  Dry run: pick a version on the command line, e.g. pnpm zeo:try $($script:IdPrefix)-113 -DryRun" 'Yellow'; exit 0 }
else { $choice = Read-Host "Number to run (1-$($List.Count)), a task id, or Enter to cancel" }
if (-not $choice) { Say '  cancelled - nothing changed' 'Yellow'; exit 0 }
$Pick = Resolve-Version $List $choice
if (-not $Pick) { Say "  [x]  '$choice' is not in the list (open PRs only; merged work is in main). Nothing changed." 'Red'; exit 1 }
Ok "picked: $(Format-Version $Pick)"
if ($Pick.Current -and $Pick.Kind -eq 'pr') { Say '  (already checked out - switching again just refreshes it to the latest push)' 'Gray' }

if ($DryRun) {
  Say ''; Say 'Plan (nothing was run):' 'Cyan'
  foreach ($l in (Get-Plan $Pick $ghOk $StablePath)) { Show-Cmd $l }
  $ref = if ($Pick.Kind -eq 'main') { "origin/$($script:MainBranch)" } else { "origin/$($Pick.Branch)" }
  $refSha = (git rev-parse --verify --quiet "$ref^{commit}" 2>$null)
  if ($refSha) {
    git cat-file -e "${ref}:scripts/dev/try.ps1" 2>$null
    if ($LASTEXITCODE) { Warn (Get-MissingTryWarning $ref) }
    $would = Test-LibrariesChanged @(git diff --name-only $OldSha $refSha 2>$null)
    Say "  libraries vs $ref (as last fetched): $(if ($would) { 'changed -> install would run' } else { 'unchanged -> install would be skipped' })" 'Gray'
  } else { Warn "$ref is not fetched yet - a real run fetches it first" }
  foreach ($l in (Get-ReturnHelp $StablePath)) { Say "  $l" 'Gray' }
  Ok 'dry run - nothing changed'
  exit 0
}

# Step 4 - switch
Step 4 "switch to $(if ($Pick.Kind -eq 'main') { $script:MainBranch } else { "$($Pick.TaskId) $(if ($Pick.Number) { "(PR #$($Pick.Number))" } else { "[$($Pick.Branch)]" })" })"
if ($Pick.Kind -eq 'pr') { Say '  "--detach" = look at that exact commit without creating a local branch; you cannot lose work by doing this.' 'DarkGray' }
# Way back from any version: copy this script (and its settings) outside the repo before HEAD moves.
if ($PSCommandPath -ine $StablePath) {
  try {
    New-Item -ItemType Directory -Force -Path (Split-Path $StablePath) | Out-Null
    Copy-Item -LiteralPath $PSCommandPath -Destination $StablePath -Force
    $Settings | ConvertTo-Json | Set-Content -LiteralPath (Join-Path (Split-Path $StablePath) 'zeo-try.json') -Encoding ASCII
    Ok "saved a copy of zeo:try outside the repo: $StablePath"
  } catch { Warn "could not copy zeo:try to $StablePath ($($_.Exception.Message)) - use the manual fallback below to go back" }
}
$pickRef = if ($Pick.Kind -eq 'main') { "origin/$($script:MainBranch)" } else { "origin/$($Pick.Branch)" }
git cat-file -e "${pickRef}:scripts/dev/try.ps1" 2>$null
if ($LASTEXITCODE) { Warn (Get-MissingTryWarning $pickRef) }
foreach ($l in (Get-ReturnHelp $StablePath)) { Say "  $l" 'Gray' }
$SwitchFailed = $false
foreach ($a in (Get-SwitchCommands $Pick)) {
  $now = (git rev-parse HEAD 2>$null)
  $HeadMoved = ($now -ne $OldSha)
  if (-not (Invoke-GitChange $a $HeadMoved)) {
    if (-not $HeadMoved) { Say "  You are still on: $(git branch --show-current 2>$null) @ $(git rev-parse --short HEAD 2>$null)" 'Yellow'; exit 1 }
    $SwitchFailed = $true; break
  }
}
$NewSha = (git rev-parse HEAD 2>$null)

# Step 5 - install only if needed
Step 5 "libraries ($($script:Install) only if they changed)"
Show-Cmd "git diff --name-only $($OldSha.Substring(0, 7)) $($NewSha.Substring(0, 7))"
$changed = @(git diff --name-only $OldSha $NewSha 2>$null)
if (Test-LibrariesChanged $changed) {
  Say '  a lockfile or a package.json changed -> installing' 'Gray'
  Show-Cmd $script:Install
  Invoke-Expression $script:Install
  if ($LASTEXITCODE) { Warn 'install failed - fix that before starting the app (your switch is done)' }
} else { Ok 'libraries unchanged, install skipped' }

# Step 6 - summary
Step 6 'where you are now'
$short = (git rev-parse --short HEAD 2>$null)
if ($Pick.Kind -eq 'main') { Ok "$($script:MainBranch) @ $short" }
else { Ok "$(if ($Pick.TaskId) { $Pick.TaskId } else { $Pick.Branch }) - $(if ($Pick.Number) { "PR #$($Pick.Number): " })$($Pick.Title) @ $short" }
foreach ($l in (Get-ReturnHelp $StablePath)) { Say "  $l" 'Gray' }
if ($SwitchFailed) {
  Say "  [x]  switched to $($script:MainBranch), but it is NOT updated - the later step failed (see above). Libraries were checked against the code you have now." 'Red'
  Say '  Fix the cause (network / diverged main), then run the return command again. The app was not started.' 'Yellow'
  exit 1
}
if ($script:StartCmd) {
  $a = Read-Host 'Start the app now? [Y/n]'
  if ($a -eq '' -or $a -match '^(?i)y') { Show-Cmd $script:StartCmd; Invoke-Expression $script:StartCmd }
  else { Say "  Not started. Start later with: $($script:StartCmd)" 'Gray' }
} else { Say '  Start your app as usual (set ownerStack.startCommand in zeo.config.json to be offered this here).' 'Gray' }
