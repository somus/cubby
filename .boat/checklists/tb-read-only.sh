# Sourced by imap-thunderbird after its other steps, or alone with its `read-only` argument: the
# checklist's "Read-only app password" section. Thunderbird starts again on a second profile whose
# one account holds a read-only app password for the primary User (ADR 0056), made through the
# admin API; the server's state is read over JMAP with the User's full password. Each refused
# change records what Thunderbird showed (its alerts and prompts, a screenshot), what it holds
# locally, the IMAP commands it sent and the server's answers.
# shellcheck shell=bash disable=SC2154 # out, here and plain/news/report come from lib.sh

tb_stop
own_messages tbro
CUBBY_READONLY=$CUBBY_PRIMARY
CUBBY_READONLY_PASSWORD=$(cubby read-only-password primary)
export CUBBY_READONLY CUBBY_READONLY_PASSWORD
mkdir -p "$out/read-only"
profile="$out/read-only/profile"
tb_log="$out/read-only/thunderbird.log"
protocol_log="$out/read-only/protocol.log"
tb_start
tb watch-alerts >/dev/null
section="Read-only app password"
# An alert over the main window (a server's NO) is accepted as the next command starts, its text
# kept by watch-alerts; a prompt in another window (the compose window's errors) stays open for
# `tb alerts close` to read.
export MARIONETTE_PROMPTS=accept

log_mark() { imap_log | wc -l; }
# What Thunderbird sent since log line $1, tags dropped, IDLE, DONE and NOOP left out, and each
# NO or BAD the server answered; one line, in order, each once.
imap_since() {
  imap_log | tail -n +"$(($1 + 1))" |
    grep -oE '(SendData: [0-9]+ .*|CreateNewLineFromSocket: [0-9]+ (NO|BAD) .*)' |
    sed -E 's/^(SendData|CreateNewLineFromSocket): [0-9]+ //' |
    grep -viE '^(idle|done|noop|login|authenticate)' | awk '!seen[$0]++' | paste -sd ';' - || true
}
# The alerts Thunderbird raised since the last call and the prompts it opened, dismissed in turn.
shown() { tb alerts close | jq -c '{alerts, prompts}'; }
# Where Thunderbird shows the message, as folder (read, starred).
local_state() {
  tb state "$1" | jq -r 'map("\(.folder) (\(if .read then "read" else "unread" end)\(if .flagged then ", starred" else "" end)\(if .deleted then ", deleted" else "" end))") | join(", ")'
}
server_state() { echo "$(mailboxes_of primary "$1") [$(keywords_of primary "$1")]"; }

ro_connect() {
  tb setup READONLY Read-only | tee "$out/read-only/folders.json"
  shot ro-connect
  sleep 5
  local rights
  rights=$(imap_log | grep -oE 'CreateNewLineFromSocket: \* MYRIGHTS .*|CreateNewLineFromSocket: [0-9]+ OK \[READ-(ONLY|WRITE)\].*' |
    sed -E 's/^CreateNewLineFromSocket: //' | awk '!seen[$0]++' | paste -sd ';' -)
  echo "folders: $(jq -r 'map(.name) | join(", ")' "$out/read-only/folders.json"); the server answered: ${rights:-no MYRIGHTS or SELECT yet}; shown: $(shown)"
}
check "$section" "The account connects with the read-only password and the folder pane shows the folders" ro_connect

ro_open() {
  tb show-inbox >/dev/null
  local before mark text
  before=$(server_state "$plain")
  mark=$(log_mark)
  text=$(tb open "$plain")
  shot ro-open
  grep -q "$word" <<<"$text"
  sleep 10
  local after local_after
  after=$(server_state "$plain")
  local_after=$(local_state "$plain")
  tb get-messages >/dev/null
  echo "the body shows; Thunderbird holds it as $local_after, and after Get Messages as $(local_state "$plain"); the server's Email is $before before and $after after (JMAP, full password); sent: $(imap_since "$mark"); shown: $(shown)"
  grep -qv '\$seen' <<<"$after"
}
check "$section" "Open an unread message: it shows, and the server keeps it unread" ro_open

# refused <shot> <subject> <target folder or -> <tb action ...>: makes the change, then records
# what Thunderbird shows, where it holds the message (after the change, after Get Messages, and
# after opening the target folder), what it sent and was answered, and the server's state, which
# must not change.
refused() {
  local name=$1 subject=$2 target=$3 before mark
  before=$(server_state "$subject")
  mark=$(log_mark)
  shift 3
  tb "$@" >/dev/null || true
  sleep 10
  shot "$name"
  local local_after seen
  local_after=$(local_state "$subject")
  seen=$(shown)
  tb get-messages >/dev/null
  sleep 5
  local refreshed opened=""
  refreshed=$(local_state "$subject")
  if [ "$target" != - ]; then
    tb open-folder "$target" >/dev/null
    opened=", and after opening $target as $(local_state "$subject")"
  fi
  local after
  after=$(server_state "$subject")
  echo "Thunderbird shows it as $local_after, after Get Messages as $refreshed$opened; the server's Email is $before before and $after after; sent: $(imap_since "$mark"); shown: $seen"
  [ "$before" = "$after" ]
}
check "$section" "Star a message: refused, and the server's Email is unchanged" refused ro-flag "$news" - mark flag "$news"
check "$section" "Delete a message: refused, and the server's Email stays in the Inbox" refused ro-delete "$news" Trash delete "$news"
check "$section" "Move a message to Archive: refused, and the server's Email stays in the Inbox" refused ro-move "$report" Archive move "$report" Archive

ro_draft() {
  local mark
  mark=$(log_mark)
  tb save-draft "tbro draft" 15 >/dev/null
  # Read before the screenshot, which switches to the compose window and accepts its prompts.
  local seen
  seen=$(tb alerts)
  shot ro-draft msgcompose
  seen=$(jq -c --argjson after "$(tb alerts close)" '.compose = $after.compose | .prompts += $after.prompts | .alerts += $after.alerts' <<<"$seen")
  tb close-compose >/dev/null
  local copies
  copies=$(cubby email primary "tbro draft" | jq length)
  echo "sent: $(imap_since "$mark"); alerts: $(jq -c .alerts <<<"$seen"); prompts: $(jq -c .prompts <<<"$seen"); the compose window then: $(jq -c .compose <<<"$seen"); $copies copies on the server"
  [ "$copies" = 0 ] && [ "$(jq '[.compose[] | select(.saving or .sending)] | length' <<<"$seen")" = 0 ]
}
check "$section" "Save a draft: refused with a message, the compose window stays open and usable, nothing is written" ro_draft

ro_send() {
  local mark smtp_from result
  mark=$(log_mark)
  smtp_from=$(log_lines)
  result=$(tb send "$(jq -cn --arg to "$CUBBY_SECONDARY" '{to: $to, subject: "tbro send", body: "From a read-only password."}')")
  # Read before the screenshot, which switches to the compose window and accepts its prompts.
  local seen
  seen=$(tb alerts)
  shot ro-send msgcompose
  seen=$(jq -c --argjson after "$(tb alerts close)" '.compose = $after.compose | .prompts += $after.prompts | .alerts += $after.alerts' <<<"$seen")
  tb close-compose >/dev/null
  local smtp
  smtp=$(log_since "$smtp_from" | grep -oE '(C: MAIL FROM[^"]*|S: 5[0-9][0-9] [^"]*)' | sed 's/\\r\\n//' | awk '!seen[$0]++' | paste -sd ';' - || true)
  echo "$result; SMTP: ${smtp:-nothing logged}; IMAP sent: $(imap_since "$mark"); alerts: $(jq -c .alerts <<<"$seen"); prompts: $(jq -c .prompts <<<"$seen"); the compose window then: $(jq -c .compose <<<"$seen"); $(cubby email primary "tbro send" | jq length) copies on the server"
  [ "$(jq .sent <<<"$result")" = false ]
}
check "$section" "Send a message: refused at MAIL with a message, so no copy reaches Sent, and the compose window stays open" ro_send

ro_idle() {
  tb show-inbox >/dev/null
  cubby deliver primary "tbro live" tangerine
  local ms
  ms=$(tb wait-message "tbro live" 120)
  shot ro-idle
  echo "listed $((ms / 1000)) s after delivery, with no refresh"
}
check "$section" "With the Inbox open and idle, deliver one message: it appears within seconds" ro_idle

ro_connections() {
  local first logins
  first=$(tb_connections)
  sleep 60
  logins=$(imap_log | grep -cE 'SendData: [0-9]+ (login|authenticate)' || true)
  echo "$first connections after the refusals, $(tb_connections) a minute later; $logins logins in the whole session; shown: $(shown)"
  [ "$(tb_connections)" -le 5 ]
}
check "$section" "After the refusals it holds no more connections than with a full password and does not log in again in a loop" ro_connections
