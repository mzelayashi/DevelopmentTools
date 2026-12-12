#!/usr/bin/env bash
# ZEO EXAMPLE — classify a change once so CI runs only what the change can affect. ADAPT the path lists below.
#
# Usage:  classify-changes.sh <base-sha|""> <head-sha> [--all] [--draft]
#         classify-changes.sh --files <file-with-paths> [--draft]     (self-test / dry analysis: one path per line)
# Components: ZEO_COMPONENTS="name:path/prefix name2:other/prefix" (env), e.g. "api:services/api web:apps/web".
# Output: key=value lines (append to $GITHUB_OUTPUT in CI):
#   code            true unless EVERY changed path is docs/tooling-only
#   components      space-separated components the change can affect ("" = none)
#   components_json the same as a JSON array (for a matrix)
#   migrations      a migration changed -> migration safety checks are mandatory
#   workflows       .github/workflows/** changed -> actionlint
#   devtools        scripts/dev/** or .claude/** changed -> run the ZEO tooling tests
#   full            false for draft pull requests (quick checks only), true otherwise
#
# FAIL SAFE: an unknown path, a missing/zero base, a failed diff or --all marks EVERYTHING as affected.
# Renames: --no-renames so a move lists BOTH the old and the new path.
set -euo pipefail

COMPONENTS="${ZEO_COMPONENTS:-app:src}"
ALL=false; DRAFT=false; FILES_FROM=""
ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --all) ALL=true ;;
    --draft) DRAFT=true ;;
    --files) FILES_FROM="$2"; shift ;;
    *) ARGS+=("$1") ;;
  esac
  shift
done

if [ -n "$FILES_FROM" ]; then
  CHANGED="$(grep -v '^[[:space:]]*$' "$FILES_FROM" || true)"
elif [ "$ALL" = false ]; then
  BASE="${ARGS[0]:-}"; HEAD="${ARGS[1]:-HEAD}"
  if [ -z "$BASE" ] || [ -z "${BASE//0/}" ] || ! git cat-file -e "${BASE}^{commit}" 2>/dev/null; then
    echo "classify: no usable base ('$BASE') -> everything" >&2; ALL=true
  elif ! CHANGED="$(git diff --no-renames --name-only "$BASE...$HEAD" 2>/dev/null)"; then
    echo "classify: diff $BASE...$HEAD failed -> everything" >&2; ALL=true
  fi
fi

code=false; migrations=false; workflows=false; devtools=false; shared=false
declare -A hit=()

if [ "$ALL" = true ]; then
  code=true; shared=true; migrations=true; workflows=true; devtools=true
else
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    matched=false
    for c in $COMPONENTS; do
      name="${c%%:*}"; prefix="${c#*:}"
      if [[ "$f" == "$prefix"/* ]]; then hit[$name]=1; code=true; matched=true; fi
    done
    $matched && continue
    case "$f" in
      # --- docs / tooling only (ADAPT) ---------------------------------------------------------------------
      scripts/dev/* | .claude/*) devtools=true ;;
      docs/* | *.md | templates/* | .zeo/* | LICENSE*) ;;
      # --- special areas (ADAPT) ---------------------------------------------------------------------------
      db/migrations/* | */migrations/*) code=true; migrations=true; shared=true ;;
      .github/workflows/* | scripts/ci/*) code=true; workflows=true; shared=true ;; # CI itself changed: run every job
      # shared code, lockfiles, root manifests -> every component (ADAPT)
      package.json | pnpm-lock.yaml | package-lock.json | yarn.lock | packages/* | tsconfig*.json) code=true; shared=true ;;
      # anything not listed: fail safe
      *) echo "classify: unlisted path '$f' -> everything" >&2; code=true; shared=true ;;
    esac
  done <<< "${CHANGED:-}"
fi

if [ "$shared" = true ]; then
  for c in $COMPONENTS; do hit[${c%%:*}]=1; done
fi
components=""
for c in $COMPONENTS; do n="${c%%:*}"; [ -n "${hit[$n]:-}" ] && components="$components $n"; done
components="${components# }"
full=true; [ "$DRAFT" = true ] && full=false

json="["; sep=""
for s in $components; do json="$json$sep\"$s\""; sep=","; done
json="$json]"

cat <<EOF
code=$code
components=$components
components_json=$json
migrations=$migrations
workflows=$workflows
devtools=$devtools
full=$full
EOF
