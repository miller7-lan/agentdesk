#!/bin/sh
# Installs the repair assistant (0.7.0) on VPS2. Run from the repository root as root, after install-ubuntu.sh has
# copied orchestrator/*.js (repair.js among them) to /opt/agentdesk-orchestrator. Safe to run again.
set -eu
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
STATE=/var/lib/agentdesk-orchestrator
install -m 0755 ops/repair-incidents/collector.py /usr/local/sbin/agentdesk-repairs
install -m 0644 ops/repair-incidents/agentdesk-repair-incidents.service ops/repair-incidents/agentdesk-repair-incidents.timer /etc/systemd/system/
install -m 0644 orchestrator/agentdesk-repair.service /etc/systemd/system/
# Configuration: the example only when there is none (the allow lists are configuration, not code).
[ -f /etc/agentdesk-orchestrator/repair.json ] || install -m 0640 -o root -g agentdesk orchestrator/repair.example.json /etc/agentdesk-orchestrator/repair.json
# Where the repair sandbox mounts its material, helpers and control socket.
install -d -m 0755 /repair /repair/incident /repair/bin /repair/control
# Reports from the desktops (written by agentdesk-cli.js as agentdesk) and the status the desktops read back.
install -d -m 0700 -o agentdesk -g agentdesk "$STATE/repair-spool" "$STATE/repair-status"
install -d -m 0700 /var/lib/agentdesk-repairs
systemctl daemon-reload
systemctl enable --now agentdesk-repair-incidents.timer
systemctl enable agentdesk-repair.service
echo "installed; start with: systemctl restart agentdesk-repair.service"
