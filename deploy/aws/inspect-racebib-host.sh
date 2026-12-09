#!/usr/bin/env bash
# Run on the authorized target through its existing operator access. Read-only.
set -euo pipefail
root=/opt/racebib

printf '\nOS and runtime\n'
sed -n 's/^PRETTY_NAME=//p' /etc/os-release
docker version --format '{{.Server.Version}}'
docker compose version --short
nginx -v
swapon --show=NAME,TYPE,SIZE,USED
df -h "$root"
ss -lnt
for public in /etc/ssh/ssh_host_*_key.pub; do
    [[ ! -f "$public" ]] || ssh-keygen -lf "$public"
done

printf '\nApplication and database containers\n'
docker ps -a --filter label=com.docker.compose.project=racebib-production \
    --format '{{.Names}} {{.Image}} {{.Status}} {{.Ports}}'
for id in $(docker ps -aq --filter label=com.docker.compose.project=racebib-production); do
    docker inspect --format '{{.Name}} {{.Image}} {{json .HostConfig.PortBindings}} {{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}' "$id"
done
docker volume ls --filter label=com.docker.compose.project=racebib-production \
    --format '{{.Name}} {{.Driver}}'
for id in $(docker ps -aq --filter label=com.docker.compose.project=racebib-production --filter label=com.docker.compose.service=mysql); do
    docker inspect --format '{{range .Mounts}}{{if eq .Destination "/var/lib/mysql"}}{{.Type}} {{.Name}} {{.Source}} {{.Destination}}{{end}}{{end}}' "$id"
done

printf '\nRelease state and configuration permissions\n'
for file in "$root"/.env "$root"/state/release-state.json "$root"/state/database.json "$root"/checkpoint; do
    [[ ! -e "$file" ]] || stat -c '%A %U:%G %n' "$file"
done
if [[ -f "$root/state/release-state.json" ]]; then
    python3 - "$root/state/release-state.json" <<'PY'
import json
import sys
from pathlib import Path

state = json.loads(Path(sys.argv[1]).read_text())
summary = {"maintenance_inflight": bool(state.get("inflight"))}
for name in ("current", "previous"):
    release = state.get(name)
    fields = ("source_sha", "api", "web")
    summary[name] = ({key: release["manifest"].get(key) for key in fields} |
                     {key: release.get(key) for key in ("release_tag", "manifest_digest")}) if release else None
print(json.dumps(summary, indent=2))
PY
fi
if [[ -L "$root/checkpoint/current" ]]; then
    readlink "$root/checkpoint/current"
fi
printf '\nReview firewall rules, tester allowlists and SSH forced command privately through approved operator access.\n'
