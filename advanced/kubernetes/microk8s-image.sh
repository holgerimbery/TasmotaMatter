#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  bash advanced/kubernetes/microk8s-image.sh status NAMESPACE RELEASE
  bash advanced/kubernetes/microk8s-image.sh upgrade NAMESPACE RELEASE IMAGE_REPOSITORY IMAGE_TAG
  bash advanced/kubernetes/microk8s-image.sh rollback NAMESPACE RELEASE REVISION BACKUP_ARCHIVE

Upgrade stops the bridge through its HTTPS maintenance API, downloads an
encrypted backup and verifies a copy on a separate mounted filesystem before
upgrading. Rollback stops the bridge, rolls back the Helm revision, restores
the matching backup using that revision's app version, then starts the bridge.

Requires curl, python3, sudo, and microk8s. TLS is verified using the supplied
CA file or the system trust store. Keep the backup and passphrase secure.
EOF
}

if (($# == 0)) || [[ "$1" == "--help" || "$1" == "-h" ]]; then usage; exit 0; fi
action=$1
case "$action" in
  status) [[ $# == 3 ]] || { usage >&2; exit 1; };;
  upgrade) [[ $# == 5 ]] || { usage >&2; exit 1; };;
  rollback) [[ $# == 5 ]] || { usage >&2; exit 1; };;
  *) usage >&2; exit 1;;
esac
namespace=$2
release=$3
[[ ${#namespace} -le 63 && "$namespace" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ &&
   ${#release} -le 53 && "$release" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]] || {
  echo 'Invalid namespace or Helm release name.' >&2; exit 1;
}

chart="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/charts/tasmotamatter"
if [[ "$action" == upgrade ]]; then
  repository=$4
  tag=$5
  [[ ${#repository} -le 255 && "$repository" =~ ^[a-z0-9][a-z0-9._:/-]*[a-z0-9]$ &&
     "$tag" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ && "$tag" != latest ]] || {
    echo 'Specify a valid image repository and an explicit, non-latest tag.' >&2; exit 1;
  }
  [[ -f "$chart/Chart.yaml" ]] || { echo "Chart not found at $chart" >&2; exit 1; }
fi
if [[ "$action" == rollback && ! "$4" =~ ^[1-9][0-9]*$ ]]; then
  echo 'Rollback revision must be a positive integer from Helm history.' >&2; exit 1
fi
for command in sudo microk8s python3; do
  command -v "$command" >/dev/null || { echo "Missing required command: $command" >&2; exit 1; }
done
if [[ "$action" != status ]]; then
  command -v curl >/dev/null || { echo 'Missing required command: curl' >&2; exit 1; }
  sudo -v
  umask 077
fi
k=(sudo microk8s kubectl -n "$namespace")
h=(sudo microk8s helm3)
deployment=$("${k[@]}" get deployments -o json | python3 -c '
import json, sys
release, namespace = sys.argv[1:]
deployments = json.load(sys.stdin)["items"]
matches = []
for item in deployments:
    metadata = item.get("metadata", {})
    annotations = metadata.get("annotations", {})
    labels = item.get("spec", {}).get("template", {}).get("metadata", {}).get("labels", {})
    if (annotations.get("meta.helm.sh/release-name") == release and
        annotations.get("meta.helm.sh/release-namespace") == namespace and
        labels.get("app.kubernetes.io/instance") == release and
        labels.get("app.kubernetes.io/name") == "tasmotamatter"):
        matches.append(metadata.get("name", ""))
if len(matches) != 1:
    sys.exit("Expected exactly one Helm-owned TasmotaMatter Deployment in the namespace.")
print("deployment.apps/" + matches[0])
' "$release" "$namespace")
[[ "$deployment" =~ ^deployment\.apps/[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]] || {
  echo 'Invalid TasmotaMatter Deployment name.' >&2; exit 1;
}
echo "Namespace: $namespace"
echo "Release: $release"
echo "Deployment: $deployment"
printf 'Current configured bridge image: '
current_image=$("${k[@]}" get "$deployment" -o 'jsonpath={.spec.template.spec.containers[?(@.name=="bridge")].image}')
printf '%s\n' "$current_image"
echo 'Helm history:'
"${h[@]}" history "$release" -n "$namespace"

if [[ "$action" == status ]]; then
  echo 'Pods and persistent volume claims:'
  "${k[@]}" get pods,pvc -o wide
  exit 0
fi

if [[ "$action" == upgrade ]]; then
  echo "Target image: $repository:$tag"
  echo "Chart used for upgrade: $chart"
  if git -C "$chart" rev-parse --show-toplevel >/dev/null 2>&1; then
    printf 'Chart checkout commit: '
    git -C "$chart" rev-parse HEAD
    echo 'Chart file changes (including untracked):'
    git -C "$chart" status --short -- .
  else
    echo 'Chart is not in a Git checkout; inspect it carefully.'
  fi
  echo 'Helm will render this checkout and reuse existing values; chart changes can affect other resources.'
else
  revision=$4
  if ! "${h[@]}" history "$release" -n "$namespace" -o json | python3 -c '
import json, sys
revision = int(sys.argv[1])
history = json.load(sys.stdin)
if not any(int(item["revision"]) == revision for item in history):
    print("Revision not found in Helm history.", file=sys.stderr)
    sys.exit(1)
' "$revision"; then
    exit 1
  fi
  printf 'Target revision %s configured image: ' "$revision"
  "${h[@]}" get values "$release" -n "$namespace" --revision "$revision" --all -o json |
    python3 -c '
import json, sys
values = json.load(sys.stdin)
image = values.get("image", {})
repository, tag = image.get("repository"), image.get("tag")
if not isinstance(repository, str) or not isinstance(tag, str) or not repository or not tag:
    sys.exit("Unable to determine target image from revision values.")
print(f"{repository}:{tag}")
'
fi

tmpdir=$(mktemp -d "${TMPDIR:-/tmp}/tasmotamatter-microk8s.XXXXXXXX")
chmod 700 "$tmpdir"
operation_active=0
backup_complete=0
backup_owned=0
backup=
cleanup() {
  local result=$?
  if ((result != 0 && operation_active)); then
    echo 'Operation failed or was cancelled after maintenance began. The bridge may be stopped; inspect its maintenance page and Helm history before recovery.' >&2
    if ((backup_complete)); then echo "Encrypted backup: $backup" >&2; fi
  fi
  if ((backup_owned && !backup_complete)); then rm -f -- "$backup"; fi
  rm -rf -- "$tmpdir"
}
trap cleanup EXIT
cookie="$tmpdir/cookies.txt"
body="$tmpdir/request.json"
response="$tmpdir/response.json"
origin=
ca_file=
username=
web_password=
archive_passphrase=

read -r -p 'Bridge HTTPS origin (example https://192.168.1.50:8443): ' origin
origin=${origin%/}
[[ "$origin" =~ ^https://[A-Za-z0-9._:-]+$ ]] || {
  echo 'Use an HTTPS origin containing only the scheme, host and optional port.' >&2; exit 1;
}
read -r -p 'Path to trusted Caddy CA certificate (blank uses system trust): ' ca_file
if [[ -n "$ca_file" && ! -r "$ca_file" ]]; then
  echo 'CA certificate is not readable.' >&2; exit 1
fi
read -r -p 'Web username: ' username
[[ -n "$username" ]] || { echo 'Web username cannot be empty.' >&2; exit 1; }
read -r -s -p 'Web password: ' web_password
printf '\n'
read -r -s -p 'Backup passphrase (12-128 characters): ' archive_passphrase
printf '\n'
[[ ${#archive_passphrase} -ge 12 && ${#archive_passphrase} -le 128 ]] || {
  echo 'Backup passphrase must be 12-128 characters.' >&2; exit 1;
}
if [[ "$action" == upgrade ]]; then
  read -r -s -p 'Repeat backup passphrase: ' confirm_passphrase
  printf '\n'
  [[ "$archive_passphrase" == "$confirm_passphrase" ]] || {
    echo 'Passphrases do not match.' >&2; exit 1;
  }
  unset confirm_passphrase
fi

curl_args=(--silent --show-error --fail-with-body --max-time 180)
if [[ -n "$ca_file" ]]; then curl_args+=(--cacert "$ca_file"); fi
api() {
  local method=$1 path=$2 data=${3:-} output=${4:-"$response"}
  local args=("${curl_args[@]}" --request "$method" --cookie "$cookie" --cookie-jar "$cookie"
    --header "Origin: $origin" --output "$output")
  if [[ -n "$data" ]]; then args+=(--header 'Content-Type: application/json' --data-binary "@$data"); fi
  : > "$output"
  if ! curl "${args[@]}" "$origin$path"; then
    echo "Request to $path failed." >&2
    if [[ "$path" != /api/admin/maintenance/backup && -s "$output" ]]; then
      python3 -c '
import sys
data=open(sys.argv[1],"rb").read(4097)
if len(data) <= 4096:
    text=data.decode("utf-8", errors="replace")
    if all(c.isprintable() or c in "\r\n\t" for c in text):
        print(text, file=sys.stderr)
' "$output"
    fi
    return 1
  fi
}
make_json() {
  local mode=$1 output=$2 archive_path=${3:-}
  if [[ "$mode" == login ]]; then
    printf '%s\0%s' "$username" "$web_password" |
      python3 -c 'import json,sys; u,p=sys.stdin.buffer.read().split(b"\0",1); json.dump({"username":u.decode(),"password":p.decode()},open(sys.argv[1],"w"))' "$output"
  elif [[ "$mode" == passphrase ]]; then
    printf '%s' "$archive_passphrase" |
      python3 -c 'import json,sys; json.dump({"passphrase":sys.stdin.read()},open(sys.argv[1],"w"))' "$output"
  elif [[ "$mode" == restore ]]; then
    printf '%s' "$archive_passphrase" |
      python3 -c '
import base64,json,sys
phrase=sys.stdin.read()
with open(sys.argv[1],"rb") as f: archive=base64.b64encode(f.read()).decode("ascii")
with open(sys.argv[2],"w") as f: json.dump({"passphrase":phrase,"archive":archive,"confirmed":True},f)
' "$archive_path" "$output"
  fi
  chmod 600 "$output"
}
login() {
  make_json login "$body"
  api POST /api/login "$body" >/dev/null
}
maintenance_state() {
  api GET /api/admin/maintenance
  python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("phase","unknown"))' "$response"
}
stop_bridge() {
  local state
  state=$(maintenance_state)
  if [[ "$state" != maintenance ]]; then
    printf '{}\n' > "$body"; chmod 600 "$body"
    operation_active=1
    api POST /api/admin/maintenance/stop "$body" >/dev/null
  fi
  operation_active=1
  assert_stopped
}
assert_stopped() {
  api GET /api/admin/maintenance
  python3 -c '
import json,sys
state=json.load(open(sys.argv[1]))
if state.get("phase") != "maintenance" or state.get("stopped") is not True:
    sys.exit("Bridge has not stopped cleanly; refusing to continue.")
' "$response"
}
wait_for_stopped() {
  local state
  for ((attempt=0; attempt<120; attempt++)); do
    api GET /api/admin/maintenance
    state=$(python3 -c '
import json,sys
s=json.load(open(sys.argv[1]))
phase=s.get("phase")
print("stopped" if phase == "maintenance" and s.get("stopped") is True else phase)
' "$response")
    case "$state" in
      stopped) return 0;;
      starting|maintenance) sleep 1;;
      *) echo "Bridge has not stopped cleanly after Pod replacement (phase: $state)." >&2; return 1;;
    esac
  done
  echo 'Timed out waiting for clean maintenance after Pod replacement.' >&2
  return 1
}
start_bridge() {
  assert_stopped
  printf '{}\n' > "$body"; chmod 600 "$body"
  api POST /api/admin/maintenance/start "$body" >/dev/null
}

echo
echo 'Logging in to the bridge over verified HTTPS...'
echo "Confirm that $origin reaches release $release in namespace $namespace before proceeding."
login
phase=$(maintenance_state)
[[ "$phase" == running || "$phase" == maintenance ]] || {
  echo "Bridge phase is '$phase'; refusing to continue." >&2; exit 1;
}

if [[ "$action" == upgrade ]]; then
  current_revision=$("${h[@]}" history "$release" -n "$namespace" -o json |
    python3 -c 'import json,sys; h=json.load(sys.stdin); d=[x for x in h if x.get("status")=="deployed"]; print(d[0]["revision"] if len(d)==1 else "")')
  [[ "$current_revision" =~ ^[1-9][0-9]*$ ]] || {
    echo 'Could not identify exactly one deployed Helm revision.' >&2; exit 1;
  }
  backup_dir="$HOME/tasmotamatter-backups"
  mkdir -p "$backup_dir"
  chmod 700 "$backup_dir"
  read -r -p 'Independent backup directory (external or network filesystem already mounted): ' backup_copy_dir
  python3 - "$backup_dir" "$backup_copy_dir" <<'PY'
import os, sys
local, external = sys.argv[1:]
if not os.path.isdir(external) or not os.access(external, os.W_OK):
    sys.exit("Independent backup directory must exist and be writable.")
if os.stat(local).st_dev == os.stat(external).st_dev:
    sys.exit("Independent backup directory must be on a different mounted filesystem.")
PY
  echo 'A different filesystem alone does not guarantee independent storage.'
  echo "Keep the old image available independently: $current_image"
  read -r -p 'Type RECOVERY to confirm the copy location and old image are independently retained: ' answer
  [[ "$answer" == RECOVERY ]] || { echo 'Cancelled; no changes made.' >&2; exit 1; }
  echo 'Checking for an unresolved previous restore on the bridge...'
  "${k[@]}" exec "$deployment" -c bridge -- node -e '
const fs = require("node:fs");
const path = require("node:path");
const config = process.env.DEVICES_FILE;
const root = process.env.MATTER_STORAGE_PATH;
if (!config || !root) throw new Error("Cannot verify restore state: storage paths are missing.");
fs.accessSync(root, fs.constants.R_OK | fs.constants.X_OK);
fs.accessSync(path.dirname(config), fs.constants.R_OK | fs.constants.X_OK);
const matter = path.join(root, "tasmota-bridge");
for (const file of [config + ".restore-journal", config + ".rollback", matter + ".rollback"]) {
  if (fs.existsSync(file)) {
    console.error("A previous restore has an unresolved rollback copy. Verify it and resolve it using the maintenance page before upgrading.");
    process.exit(1);
  }
}
'
  echo "The script will stop the bridge and save an encrypted archive under: $backup_dir"
  echo "Keep the archive and passphrase safe; this is the pre-upgrade recovery point."
  echo 'The target image MUST support the persistent maintenance marker and API;'
  echo 'otherwise it may start against incompatible live data before recovery is possible.'
  read -r -p 'Type COMPATIBLE to confirm the endpoint, target image/chart and maintenance support were reviewed: ' answer
  [[ "$answer" == COMPATIBLE ]] || { echo 'Cancelled; no changes made.' >&2; exit 1; }
  read -r -p 'Type BACKUP to create the encrypted backup and proceed: ' answer
  [[ "$answer" == BACKUP ]] || { echo 'Cancelled; no changes made.' >&2; exit 1; }
  stop_bridge
  backup=$(mktemp "$backup_dir/${release}-revision-${current_revision}-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXXXX.tmbackup")
  backup_owned=1
  make_json passphrase "$body"
  api POST /api/admin/maintenance/backup "$body" "$backup"
  chmod 600 "$backup"
  python3 - "$backup" <<'PY'
import os, sys
path=sys.argv[1]
with open(path,"rb") as f: header=f.read(8)
if header != b"TMBACK01" or os.path.getsize(path) > 16*1024*1024:
    os.unlink(path)
    sys.exit("Backup response failed archive verification; file removed.")
PY
  make_json restore "$body" "$backup"
  api POST /api/admin/maintenance/inspect "$body" >/dev/null
  backup_complete=1
  cat > "$backup.metadata.txt" <<EOF
Helm release: $release
Namespace: $namespace
Pre-upgrade Helm revision: $current_revision
Pre-upgrade bridge image: ${current_image:-unknown}
Upgrade chart checkout: $(git -C "$chart" rev-parse HEAD 2>/dev/null || echo unknown)
Archive created: $(date -u +%FT%TZ)
EOF
  chmod 600 "$backup.metadata.txt"
  echo "Encrypted backup created and authenticated: $backup"
  backup_copy=$(mktemp "$backup_copy_dir/${backup##*/}.XXXXXXXX")
  if ! cp -- "$backup" "$backup_copy" || ! cmp -s -- "$backup" "$backup_copy"; then
    rm -f -- "$backup_copy"
    echo "Independent backup copy failed verification; local backup: $backup" >&2
    exit 1
  fi
  chmod 600 "$backup_copy"
  if ! cp -- "$backup.metadata.txt" "$backup_copy.metadata.txt" ||
     ! cmp -s -- "$backup.metadata.txt" "$backup_copy.metadata.txt"; then
    echo "Independent metadata copy failed verification; encrypted archive copy: $backup_copy" >&2
    exit 1
  fi
  chmod 600 "$backup_copy.metadata.txt"
  echo "Verified independent backup copy: $backup_copy"
  echo 'Keep the passphrase separately. The bridge remains stopped until the new Pod is ready.'
  read -r -p 'Type UPGRADE to upgrade the production release: ' answer
  [[ "$answer" == UPGRADE ]] || { echo "Cancelled; bridge remains stopped. Backup: $backup" >&2; exit 1; }
  "${h[@]}" upgrade "$release" "$chart" -n "$namespace" --reuse-values \
    --set-string "image.repository=$repository" --set-string "image.tag=$tag" \
    --wait --timeout 5m
  "${k[@]}" rollout status "$deployment" --timeout=120s
  : > "$cookie"
  echo 'Re-authenticating after Pod replacement...'
  login
  wait_for_stopped
  start_bridge
  operation_active=0
  "${k[@]}" get pods,pvc -o wide
  echo "Pre-upgrade encrypted backup: $backup"
  echo 'Verify HTTPS, MQTT, Matter controller and devices. Pod readiness checks only the web listener.'
else
  revision=$4
  backup=$5
  [[ -f "$backup" && -r "$backup" ]] || { echo 'Backup archive is not readable.' >&2; exit 1; }
  python3 - "$backup" <<'PY'
import os, sys
path=sys.argv[1]
with open(path,"rb") as f: header=f.read(8)
if header != b"TMBACK01" or os.path.getsize(path) > 16*1024*1024:
    sys.exit("Not a valid TasmotaMatter encrypted backup or archive exceeds 16 MiB.")
PY
  echo "This will stop the test bridge, roll back Helm to revision $revision, restore"
  echo "the pre-test archive, then start the bridge. Restore REPLACES current Matter/config data."
  echo 'The target revision MUST support the persistent maintenance marker and API.'
  echo 'An older image without that support may start immediately with current PVC data.'
  read -r -p 'Type COMPATIBLE to confirm endpoint, target maintenance support and archive/revision match: ' answer
  [[ "$answer" == COMPATIBLE ]] || { echo 'Cancelled; no changes made.' >&2; exit 1; }
  read -r -p 'Type RESTORE to confirm you understand current post-backup changes will be discarded: ' answer
  [[ "$answer" == RESTORE ]] || { echo 'Cancelled; no changes made.' >&2; exit 1; }
  stop_bridge
  read -r -p 'Type ROLLBACK to apply the selected Helm revision: ' answer
  [[ "$answer" == ROLLBACK ]] || { echo 'Cancelled; bridge remains stopped.' >&2; exit 1; }
  "${h[@]}" rollback "$release" "$revision" -n "$namespace" --wait --timeout 5m
  "${k[@]}" rollout status "$deployment" --timeout=120s
  : > "$cookie"
  echo 'Re-authenticating to the rolled-back application before restoring the matching archive...'
  login
  wait_for_stopped
  make_json restore "$body" "$backup"
  api POST /api/admin/maintenance/inspect "$body" >/dev/null
  echo 'Archive authenticated and matches the rolled-back app/Matter versions.'
  read -r -p 'Type RESTORE again to replace PVC data with this archive: ' answer
  [[ "$answer" == RESTORE ]] || { echo 'Restore cancelled; bridge remains stopped in maintenance.' >&2; exit 1; }
  api POST /api/admin/maintenance/restore "$body" >/dev/null
  start_bridge
  operation_active=0
  "${k[@]}" get pods,pvc -o wide
  echo 'Pre-test archive restored and bridge started. Verify HTTPS, MQTT, Matter controller and devices.'
  echo 'Keep the archive until recovery is confirmed.'
fi
