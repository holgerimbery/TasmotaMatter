# Kubernetes scripts

Run these commands from this directory. The examples below use the current
MicroK8s installation's namespace `tasmotamatter-test` and Helm release
`tasmotamatter`. Replace them if your installation differs.

## Production test-image checklist

Testing an image restarts the live bridge and may change its Matter state or
control real devices. Only one instance may use a Matter identity at a time.

- [ ] Check that the **Publish test image** GitHub Actions run succeeded. Copy
  the exact `test-...` tag from its summary. The registry must be reachable
  from the MicroK8s node.
- [ ] Use the current bridge's HTTPS maintenance page to stop it cleanly and
  download an encrypted backup. Keep the archive and passphrase separately and
  securely, outside the node. Web backup excludes MQTT/web credentials and
  the HTTPS proxy's CA; protect those separately.
- [ ] Run the status command below. Record the **deployed revision** and exact
  configured image. Verify that image is still pullable or is retained locally
  and that its matching backup is available. The first MicroK8s baseline was
  locally imported; it is not a published release image.
- [ ] Check that the target image and this chart checkout are compatible with
  the current release and its stored data. `upgrade` renders the chart in this
  checkout, so unrelated chart changes can also affect the release. Review its
  Git commit and changes before proceeding.
- [ ] Stop the bridge through its HTTPS maintenance page and keep it stopped
  until the new Pod is running. Maintenance mode persists through the upgrade.
  Then start the bridge from the maintenance page.
- [ ] After upgrading, verify HTTPS, MQTT connection, controller access and
  representative devices. Helm readiness checks the website only; it does not
  establish that Matter or MQTT work.

### 1. Inspect the active release

```bash
bash microk8s-image.sh status tasmotamatter-test tasmotamatter
```

This prints the configured bridge image, Helm history, Pods and PVCs. The script
uses `sudo microk8s`; it does not need a standalone `kubectl` or `helm`.

### 2. Switch to a test or compatible release image

Replace the repository and tag with the exact image you intend to run. The
script refuses `latest`, asks for confirmations, and reuses the release's
existing Helm values and PVCs:

```bash
bash microk8s-image.sh upgrade tasmotamatter-test tasmotamatter \
  holgerimbery/tasmotamatter TEST_TAG_FROM_ACTIONS
```

A release image can be selected using its explicit release tag instead, but
only after checking its compatibility with the current chart and persisted
state. The older `v0.3.0` release predates the maintenance feature and is not
equivalent to the locally built baseline. The script cannot verify compatibility,
confirm a backup exists, or guarantee an image remains available.

### 3. Return to the recorded revision

First stop the bridge in maintenance, check the pre-test backup, and verify
that the target revision's image can safely read the **current** data. If it
cannot, restore the matching pre-test backup while the bridge is offline
**before** starting the older image; this discards changes since the backup.
The web restore accepts matching application and Matter versions only. If the
target image lacks the maintenance feature or cannot restore that backup, use a
separately verified offline restore procedure instead. Do not rely on Helm
rollback to restore data.

Only when the target can safely start with the on-disk data, replace
`RECORDED_REVISION` with the number saved in step 1:

```bash
bash microk8s-image.sh rollback tasmotamatter-test tasmotamatter RECORDED_REVISION
```

The script shows the target revision's configured image before confirmation.
Helm creates a new revision and restores that revision's Kubernetes manifests
and values, **not the contents of PVCs**. If the active bridge was stopped in
maintenance, start it from the maintenance page afterward. Verify the controller
and devices again. Keep the backup until recovery is confirmed.

If an upgrade or rollback fails, inspect `helm history`, Pod events and logs
before taking further action. Neither the script nor Helm automatically restores
data. Do not delete the namespace, PVCs or rollback image to troubleshoot.

## Cluster capability checks

`check-cluster.sh` supports standalone `kubectl` and Helm with an explicit
context; MicroK8s subcommands alone are not detected. Its default mode performs
server-side dry runs without creating objects. The opt-in active mode creates
and deletes temporary resources and still cannot prove Matter commissioning:

```bash
bash check-cluster.sh --help
```

See the [Helm chart guide](../../charts/tasmotamatter/README.md) for network,
storage, security and MicroK8s prerequisites.
