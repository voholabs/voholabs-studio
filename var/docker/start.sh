#!/bin/sh
# Container entrypoint: bring up the in-container Temporal dev server first,
# wait until it accepts connections, then start nginx + the Postiz processes.
set -e

# With MCP_GATEWAY_URL set (e.g. http://gateway.internal:8080), the MCP
# endpoints (/api/mcp-oauth, /api/mcp, /api/mcp/<key>) go to that gateway,
# which relays them to the backend. The URLs connected agents use stay the
# same. If the gateway cannot be reached, nginx serves the request from the
# backend directly, so agents keep working (only when nothing reached the
# gateway, so a tool call is never sent twice). Unset or malformed, the file
# is empty and nothing changes.
write_mcp_gateway_conf() {
  conf=/etc/nginx/mcp-gateway.conf
  : > "$conf"
  [ -n "$MCP_GATEWAY_URL" ] || return 0
  # scheme://host[:port] only: nginx appends the request path itself, so a
  # path here would be dropped or doubled.
  gateway=$(printf '%s' "$MCP_GATEWAY_URL" | sed -e 's#/*$##')
  if ! printf '%s' "$gateway" | grep -Eq '^https?://([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(:[0-9]{1,5})?$'; then
    echo "[start] MCP_GATEWAY_URL is not scheme://host[:port] ($MCP_GATEWAY_URL); MCP endpoints stay on the backend"
    return 0
  fi
  resolver=$(awk '/^nameserver/ { print $2; exit }' /etc/resolv.conf)
  case "$resolver" in *:*) resolver="[$resolver]" ;; esac
  echo "[start] MCP endpoints go through the gateway at $gateway"
  cat > "$conf" <<EOF
resolver $resolver valid=10s ipv6=on;

# The MCP endpoints. When the gateway cannot be reached, the backend serves
# the request directly (@mcp_direct). A POST is a tool call and must not run
# twice, so @mcp_direct only takes a request none of which reached the
# gateway (\$upstream_bytes_sent is 0, or empty when the name did not
# resolve): the connection was refused or timed out. A gateway that took the
# request and then failed gives the agent a 502/504 instead of a resend.
# nginx 1.22 cannot fail over a variable proxy_pass with proxy_next_upstream
# (that needs an upstream group, which resolves the name once at boot),
# hence the check. The gateway's own 502/504 responses pass through as they
# are (proxy_intercept_errors off) and never trigger the fallback.
location ~ ^/api/(mcp-oauth|mcp|mcp/[^/]+)/?\$ {
    set \$mcp_gateway $gateway;
    rewrite ^/api(/.*)\$ \$1 break;
    proxy_pass \$mcp_gateway;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_connect_timeout 3s;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto \$scheme;
    proxy_intercept_errors off;
    error_page 502 504 = @mcp_direct;
}

# The gateway's file links. Only the gateway has them, so there is no
# fallback: a 502 while it is down, its own 404 for a missing file. No
# add_header here, so the server's security headers apply.
location ~ ^/api/mcp-files/.+\$ {
    set \$mcp_gateway $gateway;
    rewrite ^/api(/.*)\$ \$1 break;
    proxy_pass \$mcp_gateway;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_connect_timeout 3s;
    proxy_read_timeout 300s;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto \$scheme;
}

location @mcp_direct {
    if (\$upstream_bytes_sent ~ [1-9]) {
        return 502;
    }
    rewrite ^/api(/.*)\$ \$1 break;
    proxy_pass http://localhost:3000;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto \$scheme;
    # As on /api/: only the gateway's own calls to the backend carry it.
    proxy_set_header X-Mcp-Gateway-Secret "";
}
EOF
}

TEMPORAL_DB_DIR="${TEMPORAL_DB_DIR:-/temporal}"
mkdir -p "$TEMPORAL_DB_DIR"

TEMPORAL_DB="$TEMPORAL_DB_DIR/temporal.db"
# Largest the SQLite write-ahead log may get before Temporal is restarted.
TEMPORAL_WAL_MAX_MB="${TEMPORAL_WAL_MAX_MB:-2048}"
# Shortest time between two restarts for the log size.
TEMPORAL_WAL_RESTART_GAP="${TEMPORAL_WAL_RESTART_GAP:-3600}"
# Fill level of the volume that is worth a message.
TEMPORAL_DISK_ALERT_PERCENT="${TEMPORAL_DISK_ALERT_PERCENT:-80}"

# Always logged, and posted to Discord when TEMPORAL_ALERT_WEBHOOK_URL (or
# DISCORD_WEBHOOK_URL) is set. Mentions nobody and never fails the caller.
temporal_alert() {
  echo "[temporal] $1"
  url="${TEMPORAL_ALERT_WEBHOOK_URL:-$DISCORD_WEBHOOK_URL}"
  [ -n "$url" ] || return 0
  curl -s -m 10 -o /dev/null -H 'Content-Type: application/json' \
    -d "{\"content\":\"Voholabs Studio scheduler: $1\",\"allowed_mentions\":{\"parse\":[]}}" \
    "$url" || true
}

temporal_wal_mb() {
  [ -f "$TEMPORAL_DB-wal" ] || { echo 0; return 0; }
  bytes=$(wc -c < "$TEMPORAL_DB-wal" || echo 0)
  echo $(( ${bytes:-0} / 1048576 ))
}

# WAL with synchronous=normal makes SQLite sync to disk at checkpoints rather
# than on every commit, so a slow volume does not time Temporal out.
# gRPC and the web UI listen on loopback only: the backend and orchestrator in
# this container reach it at localhost:7233, and the UI stays reachable from a
# shell inside the container (railway ssh) without being exposed to anything
# else on the private network.
run_temporal() {
  temporal server start-dev \
    --ip 127.0.0.1 \
    --port 7233 \
    --ui-ip 127.0.0.1 \
    --ui-port 8233 \
    --db-filename "$TEMPORAL_DB" \
    --namespace default \
    --sqlite-pragma journal_mode=wal \
    --sqlite-pragma synchronous=normal \
    --log-level error &
  temporal_pid=$!
}

stop_temporal() {
  kill -TERM "$temporal_pid" 2>/dev/null || true
  n=0
  while kill -0 "$temporal_pid" 2>/dev/null && [ "$n" -lt 30 ]; do
    n=$((n + 1))
    sleep 1
  done
  kill -KILL "$temporal_pid" 2>/dev/null || true
  wait "$temporal_pid" 2>/dev/null || true
}

# Only while Temporal is stopped: move everything in the write-ahead log into
# the database file and empty the log. Nothing is lost if this fails, the log
# is then read again on the next start.
compact_temporal_db() {
  [ -f "$TEMPORAL_DB" ] || return 0
  python3 -c '
import sqlite3, sys
db = sqlite3.connect(sys.argv[1], timeout=60)
db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchall()
db.close()
' "$TEMPORAL_DB" || echo "[temporal] could not empty the write-ahead log (continuing)"
}

# Keeps the Temporal dev server running for the life of the container.
# A while after it starts, the dev server keeps a read lock on its SQLite
# write-ahead log, so the log is never emptied while the process lives and it
# grows until the volume is full, at which point nothing can be scheduled or
# published. Restarting only Temporal (a few seconds, the app processes stay
# up and reconnect) releases the lock, so this restarts it whenever the log
# passes TEMPORAL_WAL_MAX_MB. It also starts Temporal again if it exits, and
# says so when the volume is filling up for any other reason.
supervise_temporal() {
  last_alert=0
  last_disk_alert=0
  while true; do
    compact_temporal_db
    run_temporal
    started=$(date +%s)
    reason=exit
    while kill -0 "$temporal_pid" 2>/dev/null; do
      sleep "${TEMPORAL_CHECK_SECONDS:-60}"
      now=$(date +%s)
      wal=$(temporal_wal_mb)
      if [ "$wal" -ge "$TEMPORAL_WAL_MAX_MB" ] && [ $((now - started)) -ge "$TEMPORAL_WAL_RESTART_GAP" ]; then
        echo "[temporal] write-ahead log is ${wal} MB (limit ${TEMPORAL_WAL_MAX_MB} MB): restarting Temporal to empty it"
        reason=wal
        stop_temporal
        break
      fi
      used=$(df -P "$TEMPORAL_DB_DIR" 2>/dev/null | awk 'NR==2 { sub("%", "", $5); print $5 }')
      if [ "${used:-0}" -ge "$TEMPORAL_DISK_ALERT_PERCENT" ] && [ $((now - last_disk_alert)) -ge 21600 ]; then
        last_disk_alert=$now
        temporal_alert "the Temporal volume is ${used}% full (write-ahead log ${wal} MB). Publishing stops when it is full."
      fi
    done
    if [ "$reason" = exit ]; then
      wait "$temporal_pid" 2>/dev/null || true
      now=$(date +%s)
      # at most one message every 30 minutes, also when it keeps exiting
      if [ $((now - last_alert)) -ge 1800 ]; then
        last_alert=$now
        temporal_alert "the Temporal server stopped on its own after $((now - started))s and is being started again."
      fi
      sleep 5
    fi
  done
}

echo "[start] launching Temporal dev server..."
supervise_temporal &

# Wait for Temporal to accept connections (up to ~90s) so the backend's
# search-attribute registration doesn't race it on boot.
i=0
while [ "$i" -lt 90 ]; do
  if temporal operator namespace describe default --address 127.0.0.1:7233 >/dev/null 2>&1; then
    echo "[start] Temporal dev server ready"
    break
  fi
  i=$((i + 1))
  sleep 1
done

# Bound Temporal history growth so the /temporal volume doesn't fill up.
# Retention only purges CLOSED workflow history; running and future-scheduled
# workflows are never affected. 24h is Temporal's minimum. Best-effort: never
# block startup if the CLI flag differs across versions.
temporal operator namespace update -n default --retention 24h --address 127.0.0.1:7233 >/dev/null 2>&1 \
  || temporal operator namespace update default --retention 24h --address 127.0.0.1:7233 >/dev/null 2>&1 \
  || echo "[start] warning: could not set Temporal retention (continuing)"

write_mcp_gateway_conf

echo "[start] starting nginx + app processes..."
nginx
pnpm run pm2
