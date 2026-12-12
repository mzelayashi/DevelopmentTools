<#
.SYNOPSIS
  ZEO parallel-agent worktrees: new | list | status | remove

.DESCRIPTION
  One task = one branch = one worktree = one Claude Code session. Worktrees live OUTSIDE the repository (default: a
  sibling folder '<repo>-wt\<TASK-ID>', setting worktrees.root in zeo.config.json) so repo-wide tools (linters,
  formatters, Docker build contexts, the owner's dev server) never see them. The owner's main checkout is never
  modified by this script.

  Settings (zeo.config.json): tasks.idPattern, tasks.disposablePattern, git.base, git.branchPattern, agents.roles,
  worktrees.root, worktrees.envTemplate, worktrees.install.

  Safety:
    - never deletes a branch; never discards uncommitted or unpushed work (remove refuses);
    - copies only the env TEMPLATE (e.g. .env.example) into a worktree, never real credential files;
    - -Disposable (force-remove) is allowed only for task ids matching tasks.disposablePattern (throwaway tests).

.EXAMPLE
  pnpm zeo:wt new ZEO-101 dev "zip radius search"
  pnpm zeo:wt list
  pnpm zeo:wt status ZEO-101
  pnpm zeo:wt remove ZEO-101
#>
param(
  [Parameter(Position = 0)][ValidateSet('new', 'list', 'status', 'remove', 'help')][string]$Command = 'help',
  [Parameter(Position = 1)][string]$Task = '',
  [Parameter(Position = 2)][string]$Role = 'task',
  [Parameter(Position = 3)][string]$Title = '',
  [string]$Base = '',
  [switch]$NoInstall,
  [switch]$Disposable
)

$ErrorActionPreference = 'Continue'
function Say($m, $c = 'Gray') { Write-Host $m -ForegroundColor $c }
function Ok($m) { Say "  [ok] $m" 'Green' }
function Warn($m) { Say "  [!]  $m" 'Yellow' }
function Fail($m) { Say "  [x]  $m" 'Red'; exit 1 }

# Main repository root, also when this script runs from inside a worktree.
$common = (git -C $PSScriptRoot rev-parse --path-format=absolute --git-common-dir 2>$null)
$Repo = if ($common) { Split-Path (Resolve-Path $common).Path -Parent } else { (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path }

# One source of settings: zeo-config.mjs prints the merged zeo.config.json (defaults included).
$cfgJson = (& node (Join-Path $PSScriptRoot 'zeo-config.mjs') 2>$null) -join "`n"
if (-not $cfgJson) { Fail 'could not read zeo.config.json (is Node.js installed?)' }
$Cfg = $cfgJson | ConvertFrom-Json
$WtRoot = $Cfg.worktreeRoot
if (-not $Base) { $Base = $Cfg.git.base }
$RoleMap = @{}
foreach ($p in $Cfg.agents.roles.PSObject.Properties) { $RoleMap[$p.Name] = $p.Value }
$Roles = @($RoleMap.Keys) + @('task')
$MetaDir = '.zeo'

function Assert-TaskId($id) {
  if ($id -cnotmatch $Cfg.tasks.idPattern) { Fail "task id must match $($Cfg.tasks.idPattern) (e.g. $($Cfg.tasks.prefix)101; got '$id')" }
}
function Get-WtPath($id) { Join-Path $WtRoot $id }

function Get-State($path) {
  $branch = (git -C $path rev-parse --abbrev-ref HEAD 2>$null)
  $dirty = @(git -C $path status --porcelain 2>$null).Count
  $upstream = (git -C $path rev-parse --abbrev-ref '@{u}' 2>$null)
  $baseOk = [bool](git -C $path rev-parse --verify --quiet "$Base^{commit}" 2>$null)
  # -1 = unknown (base ref missing, e.g. no remote yet): callers must treat it as "not safe".
  $unpushed = if ($upstream) { [int](git -C $path rev-list --count '@{u}..HEAD' 2>$null) } elseif ($baseOk) { [int](git -C $path rev-list --count "$Base..HEAD" 2>$null) } else { -1 }
  $behind = if ($baseOk) { [int](git -C $path rev-list --count "HEAD..$Base" 2>$null) } else { '?' }
  [pscustomobject]@{ Branch = $branch; Dirty = $dirty; Upstream = $upstream; Unpushed = $unpushed; BehindBase = $behind; Head = (git -C $path rev-parse --short HEAD 2>$null) }
}

function Get-BranchName($role, $task, $title) {
  $slug = if ($title) { ($title.ToLower() -replace '[^a-z0-9]+', '-').Trim('-') } else { 'work' }
  if ($slug.Length -gt 40) { $slug = $slug.Substring(0, 40).Trim('-') }
  if (-not $slug) { $slug = 'work' }
  $Cfg.git.branchPattern.Replace('{role}', $role).Replace('{task}', $task.ToLower()).Replace('{slug}', $slug)
}

# Render a template. Windows PowerShell 5.1 reads BOM-less files as the ANSI code page and its `-Encoding utf8` writes
# a BOM, so read and write explicitly as UTF-8 without BOM.
function Write-Template($templatePath, $outPath, $values) {
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  $tpl = [IO.File]::ReadAllText($templatePath, $utf8)
  foreach ($k in $values.Keys) { $tpl = $tpl.Replace("{{$k}}", [string]$values[$k]) }
  [IO.File]::WriteAllText($outPath, $tpl, $utf8)
}

function New-Worktree {
  Assert-TaskId $Task
  if ($Role -notin $Roles) { Fail "role must be one of: $($Roles -join ', ') (agents.roles in zeo.config.json)" }
  $path = Get-WtPath $Task
  if (Test-Path $path) { Fail "$path already exists (pnpm zeo:wt status $Task)" }
  $branch = Get-BranchName $Role $Task $Title
  if (git -C $Repo rev-parse --verify --quiet "refs/heads/$branch") { Fail "branch $branch already exists" }

  Say "Creating worktree for $Task ($Role)" 'Cyan'
  if (git -C $Repo remote) { git -C $Repo fetch --quiet origin }
  $baseSha = (git -C $Repo rev-parse --short $Base 2>$null)
  if (-not $baseSha) { Fail "base $Base not found (set git.base in zeo.config.json, or pass -Base main)" }
  New-Item -ItemType Directory -Force $WtRoot | Out-Null
  git -C $Repo worktree add -b $branch $path $Base
  if ($LASTEXITCODE) { Fail 'git worktree add failed' }
  Ok "$path on branch $branch from $Base ($baseSha)"

  # Local-only settings: the env TEMPLATE only, never real credential files.
  $envTpl = $Cfg.worktrees.envTemplate
  if ($envTpl -and (Test-Path (Join-Path $Repo $envTpl))) {
    Copy-Item (Join-Path $Repo $envTpl) (Join-Path $path '.env')
    Ok ".env created from $envTpl (local-only defaults)"
  }
  $state = Join-Path $path $MetaDir
  New-Item -ItemType Directory -Force $state | Out-Null
  [pscustomobject]@{ task = $Task; role = $Role; title = $Title; branch = $branch; base = $Base; baseCommit = $baseSha; created = (Get-Date).ToString('s') } |
    ConvertTo-Json | ForEach-Object { [IO.File]::WriteAllText((Join-Path $state 'worktree.json'), $_, (New-Object System.Text.UTF8Encoding($false))) }

  # Handoff file (committed on the branch; the fresh session reads it first). Templates from this script's checkout,
  # so a worktree based on an older base still gets them.
  $tplDir = Join-Path $PSScriptRoot '..\..\docs\handoffs'
  $handoff = Join-Path $path "docs\handoffs\$Task.md"
  New-Item -ItemType Directory -Force (Split-Path $handoff) | Out-Null
  if (-not (Test-Path $handoff) -and (Test-Path (Join-Path $tplDir 'TEMPLATE.md'))) {
    Write-Template (Join-Path $tplDir 'TEMPLATE.md') $handoff @{
      TASK = $Task; ROLE = $Role; TITLE = $(if ($Title) { $Title } else { '(objective)' }); BRANCH = $branch; WORKTREE = $path
      BASE = "$Base @ $baseSha"; DATE = (Get-Date).ToString('yyyy-MM-dd')
    }
    Ok "handoff docs/handoffs/$Task.md created (fill in objective, ownership, acceptance criteria)"
  }
  $statusFile = Join-Path $path "docs\handoffs\$Task.status.json"
  $statusTpl = Join-Path $tplDir 'TEMPLATE.status.json'
  if ((Test-Path $statusTpl) -and -not (Test-Path $statusFile)) {
    Write-Template $statusTpl $statusFile @{ TASK = $Task; ROLE = $Role; DATE = (Get-Date).ToString('yyyy-MM-dd') }
    Ok "status docs/handoffs/$Task.status.json created (state: assigned)"
  }

  # Commit the handoff + status on the task branch (local only), so the worktree starts clean and recovery sees them.
  git -C $path add -- "docs/handoffs/$Task.md" "docs/handoffs/$Task.status.json" 2>$null
  git -C $path commit --quiet -m "${Task}: handoff and status" -- "docs/handoffs/$Task.md" "docs/handoffs/$Task.status.json" 2>$null
  if ($LASTEXITCODE) { Warn 'could not commit the handoff (git user.name/user.email set?) - commit it inside the worktree' } else { Ok 'handoff + status committed on the task branch (local only)' }

  $install = $Cfg.worktrees.install
  if (-not $NoInstall -and $install -and (Test-Path (Join-Path $path 'package.json'))) {
    Say "Installing dependencies: $install" 'Cyan'
    Push-Location $path; Invoke-Expression $install; $rc = $LASTEXITCODE; Pop-Location
    if ($rc) { Warn 'install failed - run it inside the worktree' } else { Ok 'dependencies installed' }
  }

  $agent = $RoleMap[$Role]
  Say ''
  Say 'Next:' 'Cyan'
  Say "  cd $path"
  if ($agent) { Say "  claude --agent $agent `"Read docs/handoffs/$Task.md and continue.`"" } else { Say "  claude `"Read docs/handoffs/$Task.md and continue.`"" }
  Say "  or, from the main checkout (background, survives closing the terminal): pnpm zeo:agents run $Task $Role `"Read docs/handoffs/$Task.md and continue.`""
}

function Show-List {
  Say 'Worktrees' 'Cyan'
  git -C $Repo worktree list
  if (-not (Test-Path $WtRoot)) { return }
  Say ''
  foreach ($d in Get-ChildItem $WtRoot -Directory) {
    $s = Get-State $d.FullName
    $meta = Join-Path $d.FullName "$MetaDir\worktree.json"
    $role = if (Test-Path $meta) { (Get-Content $meta -Raw | ConvertFrom-Json).role } else { '?' }
    Say ("  {0,-10} {1,-12} {2,-48} head {3}  dirty {4}  unpushed {5}  behind-base {6}" -f $d.Name, $role, $s.Branch, $s.Head, $s.Dirty, $s.Unpushed, $s.BehindBase)
  }
}

function Show-Status {
  Assert-TaskId $Task
  $path = Get-WtPath $Task
  if (-not (Test-Path $path)) { Fail "no worktree $path" }
  $s = Get-State $path
  Say "$Task  $path" 'Cyan'
  Say "  branch $($s.Branch)  head $($s.Head)  upstream $($s.Upstream)"
  Say "  uncommitted files $($s.Dirty)  unpushed commits $($s.Unpushed)  behind $Base by $($s.BehindBase)"
  git -C $path status --short | Select-Object -First 20
}

function Remove-Wt {
  Assert-TaskId $Task
  $path = Get-WtPath $Task
  if (-not (Test-Path $path)) { Fail "no worktree $path" }
  $s = Get-State $path
  if ($Disposable) {
    # Throwaway test tasks only: discard the worktree; the branch is kept (branch deletion is not allowed).
    if (-not $Cfg.tasks.disposablePattern -or $Task -cnotmatch $Cfg.tasks.disposablePattern) { Fail "-Disposable is only for test tasks matching $($Cfg.tasks.disposablePattern)" }
    git -C $Repo worktree remove --force $path
    if ($LASTEXITCODE) { Fail 'git refused to remove the worktree' }
    Ok "removed disposable worktree $path (branch $($s.Branch) kept)"
    return
  }
  if ($s.Dirty -gt 0) { Fail "$Task has $($s.Dirty) uncommitted file(s). Commit or stash them inside the worktree first - nothing was removed." }
  if (-not $s.Upstream -and $s.Unpushed -ne 0) {
    # Release train: a task branch merged into the (pushed or local) integration branch is safe even if never pushed.
    $sha = (git -C $path rev-parse HEAD)
    $holders = @(git -C $Repo for-each-ref --contains $sha refs/heads refs/remotes --format='%(refname:short)' 2>$null | Where-Object { $_ -and $_ -ne $s.Branch })
    $n = if ($s.Unpushed -lt 0) { "commits (base $Base not found, count unknown)" } else { "$($s.Unpushed) commit(s)" }
    if (-not $holders) { Fail "$Task's branch $($s.Branch) has $n that no other branch contains. Merge it into the integration branch or push it first - nothing was removed." }
    Ok "commits are also on: $($holders[0..2] -join ', ')"
  }
  if ($s.Upstream -and $s.Unpushed -gt 0) { Fail "$Task has $($s.Unpushed) unpushed commit(s). Push first - nothing was removed." }
  git -C $Repo worktree remove $path
  if ($LASTEXITCODE) { Fail 'git refused to remove the worktree (see message above) - nothing else was changed' }
  Ok "removed worktree $path (branch $($s.Branch) kept)"
}

# Dot-sourcing loads the functions only (for tests).
if ($MyInvocation.InvocationName -ne '.') {
  switch ($Command) {
    'new' { New-Worktree }
    'list' { Show-List }
    'status' { Show-Status }
    'remove' { Remove-Wt }
    default { Get-Help $PSCommandPath -Detailed | Out-String | Write-Host }
  }
}
