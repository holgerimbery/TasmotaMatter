#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  bash scripts/kubernetes/microk8s-image.sh status NAMESPACE RELEASE
  bash scripts/kubernetes/microk8s-image.sh upgrade NAMESPACE RELEASE IMAGE_REPOSITORY IMAGE_TAG
  bash scripts/kubernetes/microk8s-image.sh rollback NAMESPACE RELEASE REVISION

Runs MicroK8s commands through sudo. Upgrade and rollback interrupt the bridge.
Back up state independently and verify version compatibility before proceeding.
EOF
}

if (($# == 0)) || [[ "$1" == "--help" || "$1" == "-h" ]]; then usage; exit 0; fi
action=$1
case "$action" in
  status) [[ $# == 3 ]] || { usage >&2; exit 1; };;
  upgrade) [[ $# == 5 ]] || { usage >&2; exit 1; };;
  rollback) [[ $# == 4 ]] || { usage >&2; exit 1; };;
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
sudo -v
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
"${k[@]}" get "$deployment" -o 'jsonpath={.spec.template.spec.containers[?(@.name=="bridge")].image}{"\n"}'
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

echo
echo 'The bridge will restart. Helm cannot restore Matter or device data.'
echo 'Record the currently deployed revision and retain its exact image and a separate, verified backup.'
echo 'If storage formats changed, restore the matching pre-upgrade backup before starting the older image.'
read -r -p 'Type BACKUP to confirm an independent backup and rollback image are available: ' answer
[[ "$answer" == BACKUP ]] || { echo 'Cancelled; no changes made.' >&2; exit 1; }
read -r -p 'Type COMPATIBLE to confirm chart, image, and stored-state compatibility have been checked: ' answer
[[ "$answer" == COMPATIBLE ]] || { echo 'Cancelled; no changes made.' >&2; exit 1; }
read -r -p "Type ${action^^} to modify this production release: " answer
[[ "$answer" == "${action^^}" ]] || { echo 'Cancelled; no changes made.' >&2; exit 1; }

if [[ "$action" == upgrade ]]; then
  "${h[@]}" upgrade "$release" "$chart" -n "$namespace" --reuse-values \
    --set-string "image.repository=$repository" --set-string "image.tag=$tag" \
    --wait --timeout 5m
else
  "${h[@]}" rollback "$release" "$revision" -n "$namespace" --wait --timeout 5m
fi
"${k[@]}" rollout status "$deployment" --timeout=120s
"${k[@]}" get pods,pvc -o wide
echo 'Check HTTPS, MQTT, Matter controller and device operation; Pod readiness checks only the web listener.'
