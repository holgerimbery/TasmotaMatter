#!/usr/bin/env bash
set -euo pipefail
chart="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/charts/tasmotamatter"
base=(--set credentials.existingSecret=test-credentials --set image.tag=test)
helm lint "$chart" "${base[@]}" >/dev/null
rendered=$(helm template test "$chart" "${base[@]}")
for expected in \
  'replicas: 1' 'type: Recreate' 'hostNetwork: true' \
  'mountPath: /home/node/.matter' 'mountPath: /app/config' \
  'claimName: test-tasmotamatter-matter' 'claimName: test-tasmotamatter-config' \
  'name: test-credentials' 'helm.sh/resource-policy: keep'; do
  grep -Fq "$expected" <<<"$rendered" || { echo "Missing: $expected" >&2; exit 1; }
done
alternate=$(helm template test "$chart" "${base[@]}" \
  --set hostNetwork=false --set persistence.matter.existingClaim=existing-matter \
  --set persistence.config.existingClaim=existing-config \
  --set ingress.enabled=true --set ingress.host=bridge.example)
for expected in 'hostNetwork: false' 'dnsPolicy: ClusterFirst' \
  'claimName: existing-matter' 'claimName: existing-config' 'kind: Ingress'; do
  grep -Fq "$expected" <<<"$alternate" || { echo "Missing: $expected" >&2; exit 1; }
done
if grep -Fq 'kind: PersistentVolumeClaim' <<<"$alternate"; then
  echo 'Existing claims must not create PVCs.' >&2; exit 1
fi
loopback=$(helm template test "$chart" "${base[@]}" --set web.host=127.0.0.1)
[[ $(grep -c 'host: 127.0.0.1' <<<"$loopback") -eq 2 ]] || {
  echo 'Host-network loopback needs loopback health probes.' >&2; exit 1
}
grep -Fq 'value: "127.0.0.1"' <<<"$loopback" || {
  echo 'Loopback binding must reach the container.' >&2; exit 1
}
if helm template test "$chart" "${base[@]}" --set hostNetwork=false --set web.host=127.0.0.1 >/dev/null 2>&1; then
  echo 'Loopback binding without host networking is unsupported.' >&2; exit 1
fi
if helm template test "$chart" --set credentials.existingSecret=test-credentials >/dev/null 2>&1 ||
   helm template test "$chart" --set image.tag=test >/dev/null 2>&1; then
  echo 'Image tag and existing credentials Secret must be required.' >&2; exit 1
fi
echo 'Helm rendering checks passed.'
