# TasmotaMatter Helm chart

The chart creates one bridge with the `Recreate` strategy. It mounts separate
ReadWriteOnce PVCs at `/home/node/.matter` and `/app/config`. Both must support
writing as UID/GID 1000; check your CSI driver's `fsGroup` behavior. Existing
PVCs can be supplied with `persistence.matter.existingClaim` and
`persistence.config.existingClaim`. Chart-created claims use Helm's `keep`
policy: uninstall leaves sensitive state behind; delete claims manually only
when deliberately removing the data. A PVC is not a backup.

## Prerequisites

- Kubernetes access, Helm 3, a suitable storage class or two existing claims,
  and a Linux node whose architecture matches the image.
- LAN/IPv6 reachability and mDNS between the chosen node and Matter controllers;
  UDP 5353 and 5540 must not be blocked or occupied. Host networking is enabled
  by default; your cluster must allow it. `hostNetwork: false` is supported only
  where the CNI/network provides equivalent discovery and connectivity.
- An MQTT broker with retained Tasmota discovery data. The default chart MQTT
  hostname is an example, not a broker installed by this chart. `localhost`
  refers to the node when using host networking.
- An HTTPS reverse proxy/Ingress for maintenance, with `web.secureCookie=true`.
  The application speaks HTTP behind the proxy; restrict access to the backend.
  With host networking, `web.host=127.0.0.1` limits the HTTP listener to the
  node. Run the reverse proxy locally or use an encrypted tunnel to it. This
  loopback mode requires `hostNetwork=true`; a normal cluster Service or
  Ingress cannot reach the loopback-bound listener.

The chart requires an image tag explicitly. Build and push an image containing
this revision to a registry accessible by the cluster; old published images do
not include this feature. For example, after building and publishing an image:

```bash
kubectl --context MY_CONTEXT create namespace home
kubectl --context MY_CONTEXT -n home create secret generic tasmotamatter-credentials \
  --from-literal=WEB_USERNAME=admin --from-literal=WEB_PASSWORD='REPLACE_WITH_STRONG_PASSWORD'
helm upgrade --install tasmotamatter ./charts/tasmotamatter \
  --kube-context MY_CONTEXT --namespace home \
  --set image.repository=MY_REGISTRY/tasmotamatter \
  --set image.tag=MY_FEATURE_TAG \
  --set credentials.existingSecret=tasmotamatter-credentials \
  --set mqtt.brokerUrl=mqtt://MY_BROKER:1883
```

Avoid putting real secrets into shell history: use your cluster's secret manager
or another secure provisioning method. Optional Secret keys `MQTT_USERNAME` and
`MQTT_PASSWORD` configure broker authentication. TLS ingress settings are
available in `values.yaml`; enabling an Ingress does not install a controller or
obtain a certificate.

### MicroK8s example

On a MicroK8s node, use its bundled commands instead of standalone `kubectl` and
`helm`. The example assumes a compatible image is already available on the node,
the chart has been checked out, and the credentials Secret has been provisioned:

```bash
sudo microk8s kubectl create namespace home
# Provision the tasmotamatter-credentials Secret in namespace home securely.
sudo microk8s helm3 upgrade --install tasmotamatter ./charts/tasmotamatter \
  --namespace home \
  --set image.repository=MY_REGISTRY/tasmotamatter \
  --set image.tag=MY_FEATURE_TAG \
  --set credentials.existingSecret=tasmotamatter-credentials \
  --set mqtt.brokerUrl=mqtt://MY_BROKER:1883
sudo microk8s kubectl -n home get pods,pvc
```

For a locally built image, transfer the image archive securely and import it
with `sudo microk8s ctr image import IMAGE.tar` on every node eligible to run the
Pod. Use the same repository and tag in the chart. The MicroK8s hostpath
storage class can supply the PVCs, but its data is node-local: protect the node
and maintain independent backups. Enabling an Ingress is not required for
installation, but an HTTPS reverse proxy remains necessary for maintenance.
The cluster-check script below currently requires separately configured
standalone `kubectl` and `helm` executables; the `microk8s` subcommands alone
are not detected.

### Testing images on an existing MicroK8s bridge

For an operational checklist and interactive MicroK8s image-switching script,
see [`scripts/kubernetes/README.md`](../../scripts/kubernetes/README.md).

Every push to a `feature/**` branch runs **Publish test image**. After tests
pass, it publishes a Docker Hub image for ARM64 and AMD64 tagged
`test-<full-commit-sha>-<run-id>-<attempt>`. Find the exact image name in the
successful GitHub Actions run summary. Tags are unique per run; this workflow
does not update `latest` or release tags. It uses the repository's existing
`DOCKERHUB_TOKEN` secret and publishes the image to the Docker Hub repository
with its existing visibility. Branches with another name need a manual
workflow dispatch; GitHub exposes manual dispatch only after the workflow exists
on the default branch. The workflow never runs on pull request events.

Testing on the active bridge causes an interruption and can change Matter
state, device configuration, or physical devices. **Before upgrading**, make
and independently retain a backup with the currently running image, record its
image/tag and Helm revision, and check that the target image can use that state.
The web backup requires HTTPS and maintenance mode; leaving maintenance starts
the original bridge again. Never run a second bridge with the same identity.
Backups exclude credentials and the separate HTTPS proxy's CA.

On the MicroK8s node, substitute the actual namespace and release name. These
read-only commands show the release history and deployed image:

```bash
sudo microk8s helm3 history tasmotamatter -n tasmotamatter-test
sudo microk8s kubectl -n tasmotamatter-test get deployment \
  tasmotamatter-tasmotamatter -o jsonpath='{.spec.template.spec.containers[0].image}{"\n"}'
```

Record the current **deployed** revision and verify that its exact image is
available before continuing. For the existing installation, the baseline image
was imported locally as `tasmotamatter:feature-f37fd72-20261231143342`; it is
**not** a published release image. Retain its image archive and the offline
backup separately, and do not prune the node's image. If the image must be
re-imported after cleanup, use `sudo microk8s ctr image import IMAGE.tar`.

To try a published test image, use the same compatible chart checkout and copy
the **exact tag** from the successful Actions summary:

```bash
sudo microk8s helm3 upgrade tasmotamatter ./charts/tasmotamatter \
  -n tasmotamatter-test --reuse-values \
  --set image.repository=holgerimbery/tasmotamatter \
  --set image.tag=TEST_TAG_FROM_ACTIONS \
  --wait --timeout 5m
sudo microk8s kubectl -n tasmotamatter-test get pods,pvc -o wide
```

This reuses the existing claims, credentials, networking and proxy settings;
the Pod is recreated. Check the HTTPS status endpoint, MQTT connectivity,
controller and devices after startup: Helm readiness checks only the web
listener. A failed upgrade or failed checks require inspection; do not delete
the PVCs. The chart and image must be compatible with the existing release.

To return to the exact recorded revision, after checking data compatibility:

```bash
sudo microk8s helm3 history tasmotamatter -n tasmotamatter-test
sudo microk8s helm3 rollback tasmotamatter RECORDED_REVISION \
  -n tasmotamatter-test --wait --timeout 5m
sudo microk8s kubectl -n tasmotamatter-test get pods,pvc -o wide
```

**Helm rollback does not restore persistent data.** If the test image changed
the data format, the older image might not start or might misbehave: stop the
bridge and restore the matching pre-test backup using a compatible version
before resuming. Restoring discards changes made since the backup. A Helm
rollback returns to the image recorded in that revision, not necessarily a
released image. Use a published release only after verifying that release
supports the existing state and chart; in particular, `v0.3.0` predates the
current maintenance feature. Recheck the controller after any rollback.

`hostNetwork` shares the node's ports: two bridges on the same node or another
service using the web or Matter port can conflict. `ReadWriteOnce` is not a
distributed lock. Never run multiple bridges with the same Matter identity or
share a state volume between active bridges. Use node selectors as appropriate.

## Cluster checks

Run from the repository root with an explicit context and namespace:

```bash
bash scripts/kubernetes/check-cluster.sh --context MY_CONTEXT --namespace home
bash scripts/kubernetes/check-cluster.sh --context MY_CONTEXT --namespace home \
  --active --node MY_NODE --mqtt-host MY_BROKER --mqtt-port 1883 \
  --storage-class MY_STORAGE_CLASS
```

The read-only mode checks access, renders the chart, and performs server-side
dry runs; it still needs permissions for those resources. Active mode creates a
temporary PVC and host-network Pod, runs it twice to check persistence, tests
write access, local IPv6, a UDP port bind and MQTT TCP connectivity, then deletes
its own resources. It pulls `node:22-bookworm-slim` and needs network access,
Pod/PVC permissions and node access. It can fail because of policy, unavailable
images or storage, even if a different setup would work. Run it on each candidate
node and storage class. It does not test MQTT credentials, TLS, controller-to-node
IPv6, multicast discovery, Matter pairing, Ingress, or every port conflict.
Exit codes: 0 all checks passed, 1 failed, 2 inconclusive/manual checks remain.
Currently both modes end with 2 because Matter commissioning requires manual
testing with a real controller.

Use the web maintenance page for encrypted backup and restore, as described in
the main README. Readiness/liveness check the website, not bridge connectivity,
so maintenance mode is not restarted by Kubernetes.
