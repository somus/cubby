# Sourced by the checklist drivers: the run's endpoints and credentials (written by .boat/up), the
# result file each driver fills (README.md, "Results"), and tmux helpers for terminal clients.
# shellcheck shell=bash

run=${CUBBY_RUN:-$HOME/cubby-run}
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd "$here/../.." && pwd)
set -a
# shellcheck source=/dev/null
. "$run/env"
set +a

cubby() { bun "$here/cubby.ts" "$@"; }

# start_result <checklist> <client and version>: a fresh result file and evidence folder.
start_result() {
  checklist=$1
  out="$run/checklists/$checklist"
  rm -rf "$out"
  mkdir -p "$out"
  result="$out/result.json"
  step_no=0
  jq -n --arg checklist "$1" --arg client "$2" --arg date "$(date -u +%F)" \
    --arg commit "${CUBBY_COMMIT:-$(git -C "$repo" rev-parse --short HEAD)}" \
    --arg os "$(. /etc/os-release && echo "$PRETTY_NAME")" \
    '{checklist: $checklist, client: $client, date: $date, commit: $commit, os: $os, steps: [], notes: []}' \
    >"$result"
}

# record <section> <step> <pass|fail|not run> <detail> [evidence file ...]
record() {
  local section=$1 title=$2 status=$3 detail=$4
  shift 4
  jq --arg section "$section" --arg title "$title" --arg status "$status" --arg detail "$detail" \
    --args '.steps += [{section: $section, title: $title, status: $status, detail: $detail, evidence: $ARGS.positional}]' \
    "$@" <"$result" >"$result.new"
  mv "$result.new" "$result"
  echo "[$checklist] $status: $section: $title${detail:+ ($detail)}"
}

note() {
  jq --arg note "$1" '.notes += [$note]' <"$result" >"$result.new"
  mv "$result.new" "$result"
}

# check <section> <step> <command ...>: runs the command, its output kept as the step's log. Passes
# on exit 0 and fails otherwise; the last line it printed is the step's detail (a measured value,
# or why it failed).
check() {
  local section=$1 title=$2
  shift 2
  step_no=$((step_no + 1))
  local log
  log="step-$(printf '%02d' "$step_no").log"
  # errexit is ignored inside an `if` or `||` condition, so the subshell runs outside one.
  local code
  set +e
  (
    set -e
    "$@"
  ) >"$out/$log" 2>&1
  code=$?
  set -e
  if [ "$code" = 0 ]; then
    record "$section" "$title" pass "$(tail -1 "$out/$log")" "$log"
  else
    record "$section" "$title" fail "$(tail -1 "$out/$log")" "$log"
  fi
}

# not_run <section> <step> <reason>
not_run() { record "$1" "$2" "not run" "$3"; }

# The server's view, for checks: the Mailboxes an Email is in and its Keywords.
mailboxes_of() { cubby email "$1" "$2" | jq -r '[.[].mailboxes[]] | unique | join(",")'; }
keywords_of() { cubby email "$1" "$2" | jq -r '[.[].keywords[]] | unique | join(",")'; }

# until_true <seconds> <command ...>: polls the command once a second.
until_true() {
  local deadline=$((SECONDS + $1))
  shift
  until "$@"; do
    if ((SECONDS >= deadline)); then return 1; fi
    sleep 1
  done
}

# The Reconnect steps' reload. `touch` alone does not rebuild: esbuild's watch compares contents.
# So a newline goes on the end of the Worker's entry and comes off again, each a rebuild that
# writes the bundle under .wrangler/tmp anew (wrangler logs its reload below --log-level info).
reload_worker() {
  local entry="$repo/packages/worker/src/index.ts" marker="$run/reload.marker" edit
  for edit in "printf '\n' >>'$entry'" "truncate -s -1 '$entry'"; do
    touch "$marker"
    sh -c "$edit"
    until_true 120 sh -c "find '$repo/packages/worker/.wrangler/tmp' -newer '$marker' -type f | grep -q ." || {
      echo "wrangler dev did not rebuild the Worker"
      return 1
    }
  done
  sleep 5
}

# Terminal clients run in a detached tmux session; each screen a check waits for is appended to
# the transcript.
tui_start() { # <session> <command>
  session=$1
  tmux kill-session -t "$session" 2>/dev/null || true
  tmux new-session -d -s "$session" -x 180 -y 50 "$2"
}
keys() { tmux send-keys -t "$session" "$@"; }
type_line() { tmux send-keys -t "$session" -l "$1" && tmux send-keys -t "$session" Enter; }
screen() { tmux capture-pane -p -t "$session" 2>/dev/null; }
snapshot() { { echo "----- $session: $1 ($(date -u +%T))"; screen; } >>"$out/transcript.txt"; }
# wait_screen <extended regex> [seconds]: until the screen matches; snapshots it either way.
wait_screen() {
  local deadline=$((SECONDS + ${2:-20}))
  until screen | grep -qE "$1"; do
    if ((SECONDS >= deadline)); then
      snapshot "timed out waiting for /$1/"
      echo "timed out after ${2:-20} s waiting for /$1/ on screen"
      return 1
    fi
    sleep 0.3
  done
  snapshot "/$1/"
}
# aerc outlives the hangup of a killed session and keeps a core busy, so the pane's processes are
# stopped by pid too.
tui_stop() {
  local pid
  pid=$(tmux list-panes -t "$session" -F '#{pane_pid}' 2>/dev/null || true)
  tmux kill-session -t "$session" 2>/dev/null || true
  [ -z "$pid" ] || pkill -P "$pid" 2>/dev/null || true
  [ -z "$pid" ] || kill "$pid" 2>/dev/null || true
}

# own_messages <tag>: delivers this driver's own three messages, so drivers sharing one server (and
# its bulk Inbox) never touch each other's: $plain (its body holds the word $word), $news and
# $report.
own_messages() {
  plain="$1 plain"
  news="$1 newsletter"
  report="$1 report"
  word="${1}avocado"
  cubby deliver primary "$plain" "$word"
  cubby deliver primary "$news" pomegranate
  cubby deliver primary "$report" quarterly
}
