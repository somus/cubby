# Sourced by the Thunderbird drivers after lib.sh: a fresh profile that trusts the run's CA (as
# importing it in Certificate Manager with "This certificate can identify websites" does),
# Thunderbird on the sandbox's X display with Marionette, its IMAP protocol log (MOZ_LOG), and its
# SMTP client's log, which Thunderbird writes to the console (thunderbird.log).
# shellcheck shell=bash disable=SC2154 # out and here come from lib.sh

# The read-only steps (tb-read-only.sh) set these to a second profile's before their tb_start.
profile="$out/profile"
tb_log="$out/thunderbird.log"
protocol_log="$out/protocol.log"
export DISPLAY=${DISPLAY:-:0}

tb_start() {
  mkdir -p "$profile"
  if [ ! -f "$profile/cert9.db" ]; then
    certutil -N -d "sql:$profile" --empty-password
    certutil -A -d "sql:$profile" -n cubby-run-ca -t C,, -i "$CUBBY_CA"
    cat >"$profile/user.js" <<'EOF'
user_pref("marionette.port", 2828);
user_pref("mail.shell.checkDefaultClient", false);
user_pref("mail.provider.suppress_dialog_on_startup", true);
user_pref("mailnews.start_page.enabled", false);
user_pref("datareporting.policy.dataSubmissionPolicyBypassNotification", true);
user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);
user_pref("mail.rights.version", 1);
user_pref("mailnews.smtp.loglevel", "All");
user_pref("devtools.console.stdout.chrome", true);
EOF
  fi
  MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1 MOZ_LOG=IMAP:5,timestamp,sync MOZ_LOG_FILE="$protocol_log" \
    setsid thunderbird --profile "$profile" --no-remote --marionette >"$tb_log" 2>&1 &
  tb_pid=$!
  until_true 60 sh -c 'ss -ltn | grep -q ":2828 "'
  sleep 3
}

tb_stop() {
  [ -n "${tb_pid:-}" ] && kill -- "-$tb_pid" 2>/dev/null || true
  until_true 20 sh -c '! ss -ltn | grep -q ":2828 "' || true
}

# tb <action> [argument ...]: runs that action of tb/ops.js, prints its result as JSON.
tb() {
  local json=()
  for arg in "$@"; do json+=("$(jq -cn --arg v "$arg" '$v')"); done
  cat "$here/tb/prelude.js" "$here/tb/ops.js" >"$out/.script.js"
  bun "$here/marionette.ts" exec "$out/.script.js" "${json[@]}"
}

# shot <name> [window type]: a screenshot of a Thunderbird window into the evidence folder; one
# that does not return in 60 s (seen with a prompt open over a compose window) is skipped.
shot() { timeout 60 bun "$here/marionette.ts" screenshot "$out/$1.png" "${2:-mail:3pane}" && echo "$1.png" || echo "no $1.png"; }

tb_connections() { ss -tnp state established "( dport = :$CUBBY_IMAP_PORT )" | grep -c thunderbird || true; }

# Thunderbird's IMAP protocol log (MOZ_LOG names it protocol.log.moz_log), with each line it sent
# and read.
imap_log() { cat "$protocol_log.moz_log" 2>/dev/null || true; }

# The SMTP client's log, read from the given line on, for what the client and server said.
log_lines() { wc -l <"$tb_log" 2>/dev/null || echo 0; }
log_since() { tail -n +"$(($1 + 1))" "$tb_log" 2>/dev/null || true; }
