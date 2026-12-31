#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "Usage: bash $0 --context NAME --namespace NAME [--active --node NAME --mqtt-host HOST [--mqtt-port PORT] [--storage-class NAME]]"
  echo "Read-only by default. Active checks create temporary PVC/pods; they never install the bridge."
}
context= namespace= node= mqtt_host= storage_class=
mqtt_port=1883
active=false
while (($#)); do
  case "$1" in
    --context|--namespace|--node|--mqtt-host|--mqtt-port|--storage-class)
      [[ $# -ge 2 ]] || { usage; exit 1; }
      case "$1" in
        --context) context=$2;; --namespace) namespace=$2;; --node) node=$2;;
        --mqtt-host) mqtt_host=$2;; --mqtt-port) mqtt_port=$2;; --storage-class) storage_class=$2;;
      esac
      shift 2;;
    --active) active=true; shift;;
    --help) usage; exit 0;;
    *) usage; exit 1;;
  esac
done
[[ -n "$context" && "$namespace" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]] || { usage; exit 1; }
for tool in kubectl helm; do command -v "$tool" >/dev/null || { echo "FAIL: missing $tool" >&2; exit 1; }; done
k=(kubectl --context "$context" --namespace "$namespace")
trap 'echo "FAIL: check failed at line $LINENO" >&2' ERR
"${k[@]}" get namespace "$namespace" >/dev/null
echo "PASS: selected cluster and namespace are reachable"
"${k[@]}" get nodes -o custom-columns=NAME:.metadata.name,READY:.status.conditions[-1].status,ARCH:.status.nodeInfo.architecture
"${k[@]}" get storageclass
chart="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)/charts/tasmotamatter"
helm lint "$chart" --set credentials.existingSecret=preflight --set image.tag=preflight >/dev/null
helm template preflight "$chart" --set credentials.existingSecret=preflight --set image.tag=preflight |
  "${k[@]}" apply --dry-run=server -f - >/dev/null
echo "PASS: chart renders and admission accepts its default resources (no resources created)"
if ! $active; then
  echo "INCONCLUSIVE: volume provisioning, MQTT, IPv6/multicast and commissioning require active/manual checks"
  exit 2
fi
[[ "$node" =~ ^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$ &&
   "$mqtt_host" =~ ^[A-Za-z0-9.:_-]+$ &&
   "$mqtt_port" =~ ^[0-9]+$ && ${#mqtt_port} -le 5 &&
   "$storage_class" =~ ^[a-z0-9.-]*$ ]] || { usage; exit 1; }
((10#$mqtt_port > 0 && 10#$mqtt_port <= 65535)) || { usage; exit 1; }
arch=$("${k[@]}" get node "$node" -o jsonpath='{.status.nodeInfo.architecture}')
[[ "$arch" == amd64 || "$arch" == arm64 ]] || { echo "FAIL: unsupported image architecture $arch"; exit 1; }
hostname=$("${k[@]}" get node "$node" -o jsonpath='{.metadata.labels.kubernetes\.io/hostname}')
[[ "$hostname" =~ ^[a-zA-Z0-9]([-a-zA-Z0-9.]*[a-zA-Z0-9])?$ ]] || { echo "FAIL: node hostname label is missing"; exit 1; }
for resource in pods persistentvolumeclaims; do
  for verb in create get delete; do
    [[ $("${k[@]}" auth can-i "$verb" "$resource") == yes ]] || { echo "FAIL: missing $verb $resource"; exit 1; }
  done
done
name="tasmotamatter-check-$(date +%s)-${RANDOM}"
pvc_created=false
pod_created=false
cleanup() {
  if $pod_created; then
    "${k[@]}" delete pod "$name" --ignore-not-found --wait=true --timeout=90s || echo "FAIL: manually remove pod $name" >&2
  fi
  if $pvc_created; then
    "${k[@]}" delete pvc "$name" --ignore-not-found --wait=false || echo "FAIL: manually remove PVC $name" >&2
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
{
  cat <<EOF
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: $name
spec:
  accessModes: [ReadWriteOnce]
EOF
  if [[ -n "$storage_class" ]]; then printf '  storageClassName: "%s"\n' "$storage_class"; fi
  cat <<EOF
  resources:
    requests:
      storage: 128Mi
EOF
} | "${k[@]}" create -f - >/dev/null
pvc_created=true
run_probe() {
  local mode=$1
  cat <<EOF | "${k[@]}" create -f - >/dev/null
apiVersion: v1
kind: Pod
metadata:
  name: $name
spec:
  restartPolicy: Never
  hostNetwork: true
  dnsPolicy: ClusterFirstWithHostNet
  nodeSelector:
    kubernetes.io/hostname: "$hostname"
  automountServiceAccountToken: false
  securityContext:
    runAsNonRoot: true
    runAsUser: 1000
    runAsGroup: 1000
    fsGroup: 1000
  containers:
    - name: probe
      image: node:22-bookworm-slim
      securityContext:
        allowPrivilegeEscalation: false
        capabilities:
          drop: ["ALL"]
      command: [node, --input-type=module, -e]
      args:
        - |
          import { readFile, writeFile } from 'node:fs/promises';
          import { networkInterfaces } from 'node:os';
          import { createConnection } from 'node:net';
          import { createSocket } from 'node:dgram';
          if ('$mode' === 'write') await writeFile('/data/check', '$name', {mode: 0o600});
          else if (await readFile('/data/check', 'utf8') !== '$name') throw Error('Persistence mismatch');
          await new Promise((resolve, reject) => {
            const s = createConnection({host: '$mqtt_host', port: $mqtt_port});
            s.setTimeout(5000, () => s.destroy(Error('MQTT TCP timeout')));
            s.once('error', reject); s.once('connect', () => {s.destroy(); resolve();});
          });
          const interfaces = Object.values(networkInterfaces()).flat();
          if (!interfaces.some(i => i && i.family === 'IPv6' && !i.internal)) throw Error('No non-loopback IPv6 interface');
          await new Promise((resolve, reject) => {
            const s = createSocket({type: 'udp6', reuseAddr: true});
            s.once('error', reject);
            s.bind(5540, '::', () => s.close(resolve));
          });
          console.log('PASS: writable/persistent volume, MQTT TCP, local IPv6 and UDP 5540 bind');
      volumeMounts:
        - name: data
          mountPath: /data
  volumes:
    - name: data
      persistentVolumeClaim:
        claimName: $name
EOF
  pod_created=true
  if ! "${k[@]}" wait --for=jsonpath='{.status.phase}'=Succeeded "pod/$name" --timeout=180s >/dev/null; then
    "${k[@]}" logs "$name" || true
    "${k[@]}" describe pod "$name"
    return 1
  fi
  "${k[@]}" logs "$name"
  "${k[@]}" delete pod "$name" --wait=true --timeout=90s >/dev/null
  pod_created=false
}
run_probe write
run_probe read
echo "INCONCLUSIVE: MQTT authentication/TLS, mDNS round-trip and controller IPv6 reachability need a real deployment test"
echo "Run on every candidate node/storage class; test commissioning and retained MQTT discovery manually."
exit 2
