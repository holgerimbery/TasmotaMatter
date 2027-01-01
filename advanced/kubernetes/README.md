# Advanced Kubernetes installation, upgrades and tools

The [Helm chart reference](../../charts/tasmotamatter/README.md) covers general Kubernetes prerequisites, storage and networking. The scripts remain in `advanced/kubernetes`.

## MicroK8s installation and upgrade

These commands run on a Linux MicroK8s node from a checkout containing the chart.
They use `tasmotamatter` as both the example Helm release name and namespace;
substitute the actual names for your installation. You need:

- MicroK8s with the `helm3` and `hostpath-storage` add-ons, an MQTT broker, and
  an image built from a version that includes this chart and maintenance feature.
  Earlier published images do not contain maintenance. Use an explicit available
  image tag for the node's architecture.
- LAN access to the controller, working IPv6 and mDNS, and free UDP ports 5353
  and 5540. The chart uses host networking and runs one bridge. Never run two
  bridges with the same Matter identity.
- A trusted HTTPS reverse proxy for the web interface. The application serves
  HTTP; maintenance requires HTTPS and secure cookies. Limit backend access to
  the node. In a multi-node cluster, pin the bridge and proxy to the same node.

Obtain the chart from the repository tag matching the release image. Replace
`YOUR_RELEASE_TAG` with an **actually published, compatible** tag, and use an
unused directory:

```bash
git clone --branch YOUR_RELEASE_TAG --single-branch \
  https://github.com/holgerimbery/TasmotaMatter.git \
  ~/tasmotamatter-release &&
cd ~/tasmotamatter-release
```

For example, `v0.4.0` can be used only if that release is published and
compatible. A release tag identifies an exact commit, normally on `main` after
the feature is merged; checking out the tag does not track the moving `main`
branch. This separate checkout does not change an existing checkout or the
running bridge. If the destination already exists, choose another unused path.
Run the chart commands below from this checkout's repository root.

1. Check MicroK8s and enable the required add-ons if needed:

   ```bash
   sudo microk8s status --wait-ready
   sudo microk8s enable helm3 hostpath-storage
   sudo microk8s kubectl get storageclass
   sudo microk8s kubectl create namespace tasmotamatter
   ```

   If the namespace already exists, do not create it again. The MicroK8s
   hostpath provisioner stores data on the selected node, not across nodes;
   adding a node does not provide automatic data replication or failover.

2. Create the web credentials Secret without placing the password in the shell
   history or command arguments. Run these commands in the same shell:

   ```bash
   (
   set -e
   umask 077
   secret_dir=$(mktemp -d)
   trap 'rm -f -- "$secret_dir/WEB_USERNAME" "$secret_dir/WEB_PASSWORD"; rmdir -- "$secret_dir"' EXIT
   read -r -p 'Web username: ' web_user
   read -r -s -p 'Web password: ' web_password; printf '\n'
   [ -n "$web_user" ] && [ -n "$web_password" ] || { echo 'Both credentials are required.' >&2; exit 1; }
   printf '%s' "$web_user" > "$secret_dir/WEB_USERNAME"
   printf '%s' "$web_password" > "$secret_dir/WEB_PASSWORD"
   unset web_user web_password
   sudo microk8s kubectl -n tasmotamatter create secret generic tasmotamatter-credentials \
     --from-file=WEB_USERNAME="$secret_dir/WEB_USERNAME" \
     --from-file=WEB_PASSWORD="$secret_dir/WEB_PASSWORD"
   )
   ```

   Choose non-empty credentials. Restrict access to Kubernetes Secrets. If the
   broker requires authentication, also provision `MQTT_USERNAME` and
   `MQTT_PASSWORD` as keys in this Secret using your secure secret-management
   method.

3. Create a private `microk8s-values.yaml` outside the repository. Replace the
   image, tag, broker address, and node name with your own:

   ```yaml
   image:
     repository: holgerimbery/tasmotamatter
     tag: YOUR_COMPATIBLE_IMAGE_TAG
   credentials:
     existingSecret: tasmotamatter-credentials
   mqtt:
     brokerUrl: mqtt://YOUR_BROKER:1883
   web:
     host: 127.0.0.1
     secureCookie: true
   nodeSelector:
     kubernetes.io/hostname: YOUR_MICROK8S_NODE_NAME
   ```

   Find the node name with `sudo microk8s kubectl get nodes`. The image must be
   accessible to that node. The chart creates separate Matter and configuration
   PVCs; both must be writable by UID/GID 1000. See the chart guide for existing
   claims and storage options.

4. Configure an HTTPS proxy **on that same node**, listening on a LAN-reachable
   address and forwarding to `127.0.0.1:8080`. For example, a separately
   installed [Caddy](https://caddyserver.com/docs/install) instance can use:

   ```caddyfile
   https://YOUR_NODE_IP_OR_DNS_NAME:8443 {
     tls internal
     reverse_proxy 127.0.0.1:8080
   }
   ```

   Replace the host, configure and start Caddy using its installation
   instructions, and trust its public local CA certificate on each client
   accessing the site. See [Caddy local HTTPS](https://caddyserver.com/docs/automatic-https#local-https).
   Do not share the CA private key. Restrict proxy access to trusted clients.
   The proxy and its certificates have their own lifecycle and backup needs.

5. From the repository root, install the chart using the values file:

   ```bash
   sudo microk8s helm3 upgrade --install tasmotamatter ./charts/tasmotamatter \
     --namespace tasmotamatter --values /path/to/microk8s-values.yaml \
     --wait --timeout 5m
   sudo microk8s kubectl -n tasmotamatter get pods,pvc -o wide
   ```

   Open `https://YOUR_NODE_IP_OR_DNS_NAME:8443`, sign in, and verify MQTT and
   the controller. On a new installation, commission the bridge if needed; for
   migration, follow the [migration procedure](../README.md#migrate-between-installation-methods) instead of commissioning it.
   Readiness only verifies the web listener, not Matter or MQTT.

For an **upgrade**, first make and independently retain the
[maintenance backup](../README.md#back-up-through-the-web-page), record the
current image and check the release history. Replace the example release name
and namespace with your actual values:

```bash
sudo microk8s helm3 history tasmotamatter -n tasmotamatter
```

Confirm the output identifies the intended existing release; if not, stop.
Check the new image, chart and stored data for compatibility, then update the
image tag and any required settings in your values file. Review the existing
and new chart values: `--reuse-values` retains previous values, so newly required
chart settings may need to be supplied explicitly. From the repository root
of the matching chart checkout, upgrade the existing release:

```bash
sudo microk8s helm3 upgrade tasmotamatter ./charts/tasmotamatter \
  --namespace tasmotamatter --reuse-values \
  --values /path/to/microk8s-values.yaml --wait --timeout 5m
```

This deliberately omits `--install`: if the release does not exist in the
specified namespace, Helm fails instead of creating it. A wrong name could
still target a different existing release, so verify both. Check the Pod, MQTT,
Matter controller and devices afterward. Normal upgrades retain the PVCs, but
**Helm rollback does not restore their data**. Do not delete the PVCs
when troubleshooting. If restoring an older version and its matching backup,
first stop the bridge in maintenance, roll back to an image that honors the
persistent maintenance marker, then restore before starting it. If that image
does not support maintenance, use a separately verified offline recovery
procedure instead. Keep the old image available.

## Kubernetes migration

Use the [shared backup, restore and migration procedure](../README.md#migrate-between-installation-methods).
Configure the target chart, PVCs, credentials and HTTPS separately, and do not
commission a new identity before restoring. Keep the source stopped until
migration is verified.

## MicroK8s image-management scripts

Run the script commands below from `advanced/kubernetes`, not the repository root used for the chart commands above.

Namespace names are chosen by the operator: `tasmotamatter` can be used for
production and `tasmotamatter-test` for testing, but Kubernetes does not assign
those roles automatically. The existing bridge in `tasmotamatter-test` controls
real devices and must be treated as production. Separate namespaces do not
isolate shared Matter identities, node ports, MQTT devices or physical devices.
Never run two bridges with the same Matter identity.

For a published release, use its matching chart and scripts. If you have not
already obtained that release checkout, replace `YOUR_RELEASE_TAG` with an
actually published, compatible tag and run:

```bash
git clone --branch YOUR_RELEASE_TAG --single-branch \
  https://github.com/holgerimbery/TasmotaMatter.git \
  ~/tasmotamatter-release &&
cd ~/tasmotamatter-release/advanced/kubernetes
```

If the directory already exists, choose another unused path. If you already
cloned the release above, only the `cd` is needed. A tag selects
the exact release commit rather than tracking `main`. For a test image, use the
chart checkout compatible with that image instead.

## Production test-image checklist

Testing an image restarts the live bridge and may change its Matter state or
control real devices. Only one instance may use a Matter identity at a time.
**No script can guarantee recovery** if backups, passphrases, old images,
storage or cluster configuration are lost, or if an image ignores maintenance.
Do not perform simultaneous maintenance, Helm upgrades, or changes from
Portainer or another terminal while the script runs.

Pushes to `feature/**` run **Publish test image**. After tests pass, it publishes
ARM64/AMD64 images tagged `test-<full-commit-sha>-<run-id>-<attempt>` without
changing `latest` or release tags. Use the exact tag in the successful Actions
run summary. The workflow uses `DOCKERHUB_TOKEN` and does not run on pull
request events; manual dispatch requires the workflow on the default branch.

- [ ] Check that the **Publish test image** GitHub Actions run succeeded. Copy
  the exact `test-...` tag from its summary. The registry must be reachable
  from the MicroK8s node.
- [ ] Run the status command below. Record the **deployed revision** and exact
  configured image. Verify that image is still pullable or independently
  retain its image archive and a working way to re-import it. The first
  MicroK8s baseline, `tasmotamatter:feature-f37fd72-20261231143342`, was locally
  imported; it is not a published release image. Retain the archive off the node;
  if needed, re-import it with `sudo microk8s ctr image import IMAGE.tar`.
- [ ] Check that the target image and this chart checkout are compatible with
  the current release and its stored data. Both the target and rollback images
  **must support the persistent maintenance marker and API**. An older image
  without them can start immediately against the existing PVC data; the script
  cannot detect or prevent that. `upgrade` renders the chart in this
  checkout, so unrelated chart changes can also affect the release. Review its
  Git commit and changes before proceeding.
- [ ] Confirm the HTTPS endpoint reaches this release, not another bridge. The
  script cannot independently associate the URL with the Helm deployment.
- [ ] Keep the HTTPS maintenance page/proxy reachable. The `upgrade` command
  prompts for its URL, optional trusted CA certificate, web credentials, backup
  passphrase and an existing writable directory on a separate mounted filesystem.
  Mount genuinely independent external or network storage there **before**
  starting. A different filesystem alone does not prove independence.
- [ ] Resolve any earlier restore's rollback copy after verifying it and keeping
  independent backups. The script checks for one and refuses to switch until
  it is resolved.
- [ ] The script stops the bridge, downloads and authenticates an encrypted
  backup under `~/tasmotamatter-backups/`, copies it and its revision metadata to
  the supplied filesystem, and compares the archive copies before allowing the
  upgrade. Keep the passphrase separately; the script does not save it.
- [ ] The bridge stays in maintenance while Helm replaces the Pod. The script
  re-authenticates and starts it only after the new Pod is ready.
- [ ] After upgrading, verify HTTPS, MQTT connection, controller access and
  representative devices. Helm readiness checks the website only; it does not
  establish that Matter or MQTT work.

### 1. Inspect the active release

```bash
bash microk8s-image.sh status tasmotamatter-test tasmotamatter
```

This prints the configured bridge image, Helm history, Pods and PVCs. The script
uses `sudo microk8s`; it does not need a standalone `kubectl` or `helm`.

### 2. Prepare independent storage and retain the current image

The upgrade script saves an encrypted **data backup** locally and copies it to
an independent directory before it switches images. Separately, retain the
**current container image** so it can be re-imported if it is no longer
available on the node. The image archive does not contain the bridge's data.

#### Prepare an external backup directory

For example, connect a USB drive with a Linux filesystem supporting Unix
ownership and permissions. Inspect its name, size, transport and mount points,
and check which device backs the system root:

```bash
lsblk -o NAME,PATH,SIZE,MODEL,TRAN,FSTYPE,LABEL,MOUNTPOINTS
findmnt -no SOURCE /
```

Identify the USB drive by its model, size and transport. Device names can
change; do not assume `/dev/sda` is the USB drive. If the root device is a
logical volume or its backing disk is unclear, stop and identify its underlying
disks before proceeding.

##### Optional: partition and format a USB stick

Skip this step if the drive already has a suitable filesystem or contains data
you want to keep. **Partitioning and formatting destroy all data on the
selected drive. Selecting the wrong drive can destroy the system or other
data.** Back up its contents first and proceed only after positively identifying
the USB drive and confirming none of its partitions is in use. Unmount each
mounted partition of that USB drive individually before starting, for example
`sudo umount /dev/sdX1` only if that confirmed USB partition is mounted.

The following is an example for a USB disk named `/dev/sdX`; replace both
`/dev/sdX` and `/dev/sdX1` with the confirmed disk and its new partition.
Never use the system disk:

1. Run `sudo fdisk /dev/sdX`. In `fdisk`, enter `g` to create a GPT partition
   table, then `n` and accept the defaults to create one partition using the
   drive. Review the result with `p`; use `q` to quit without writing if
   anything is wrong. Enter `w` only when certain to write the changes.
2. Run `lsblk -f /dev/sdX` and verify the new partition's actual name. If it
   does not appear, stop and resolve that before continuing.
3. Format **that partition**, not the whole disk:

   ```bash
   sudo mkfs.ext4 -L TASMOTABACKUP /dev/sdX1
   ```

After confirming the partition is not already mounted and `/mnt/usb` is not
already a mount point, mount the confirmed partition (replace the placeholder):

```bash
sudo mkdir -p /mnt/usb
sudo mount /dev/sdX1 /mnt/usb
findmnt -M /mnt/usb
```

For an already formatted drive, use its existing mount or mount its confirmed
partition as above. The following example assumes it is mounted at `/mnt/usb`;
replace that path with the actual mount point. Run these commands in the same
shell:

```bash
USB_MOUNT=/mnt/usb
mountpoint -q "$USB_MOUNT" &&
BACKUP_DIR="$USB_MOUNT/tasmotamatter-backup" &&
sudo mkdir "$BACKUP_DIR" &&
sudo chown "$(id -u):$(id -g)" "$BACKUP_DIR" &&
chmod 700 "$BACKUP_DIR" &&
printf 'Backup directory: %s\n' "$BACKUP_DIR"
```

These commands create a **new** directory; they do not change ownership of an
existing one. If it already exists, use a different name or an existing private,
writable directory on that drive. Stop if a command fails. When the upgrade
script prompts for the independent backup directory, enter the printed path.
The script requires a different filesystem from its local backup directory,
but that alone does not prove the storage is physically independent: do not use
another partition on the node's disk. Keep the drive safe outside the node after
the backup is complete. A secure, independently hosted network mount can also
be used if it supports the required permissions.

#### Retain the current image

Use the image and deployed revision printed by `status` above. If you already
have the matching image archive, retain a verified copy on independent storage.
Otherwise list the images available to MicroK8s:

```bash
sudo microk8s ctr images ls
```

Find the **exact reference in the first column** that matches the current
configured image. For the original locally imported baseline, the list can be
filtered with:

```bash
sudo microk8s ctr images ls | grep -F 'feature-f37fd72-20261231143342'
```

The current image may have changed; do not assume the baseline is still active.
In the same shell, replace the placeholder with the exact reference from the
list, and use the `$BACKUP_DIR` prepared above:

```bash
IMAGE_REF='REPLACE_WITH_EXACT_IMAGE_REFERENCE'
test "$IMAGE_REF" != 'REPLACE_WITH_EXACT_IMAGE_REFERENCE' &&
mountpoint -q "$USB_MOUNT" &&
test -d "$BACKUP_DIR" &&
IMAGE_ARCHIVE=$(mktemp "$HOME/tasmotamatter-previous-image-XXXXXXXX.tar") &&
sudo microk8s ctr images export "$IMAGE_ARCHIVE" "$IMAGE_REF" &&
tar -tf "$IMAGE_ARCHIVE" >/dev/null &&
IMAGE_COPY=$(mktemp "$BACKUP_DIR/previous-image-XXXXXXXX.tar") &&
cp "$IMAGE_ARCHIVE" "$IMAGE_COPY" &&
cmp -s "$IMAGE_ARCHIVE" "$IMAGE_COPY" &&
printf 'Local image: %s\nIndependent image copy: %s\n' "$IMAGE_ARCHIVE" "$IMAGE_COPY"
```

Stop if any command fails; only the final message confirms that the two archive
files were created and compared successfully. Record the reference, revision
and paths. A matching copy and readable tar archive do not prove the image will
run; verify recovery on a separate system when possible. During recovery the
image can be imported with `sudo microk8s ctr image import IMAGE.tar`. Do not
re-import or change the running bridge merely to prepare the backup.

### 3. Switch to a test or compatible release image

Replace the repository and tag with the exact image you intend to run. The
script refuses `latest`, creates a pre-upgrade encrypted backup through the
maintenance API, asks compatibility/production confirmations, and reuses the
release's existing Helm values and PVCs. A successful copy check is required
before the final upgrade confirmation:

```bash
bash microk8s-image.sh upgrade tasmotamatter-test tasmotamatter \
  holgerimbery/tasmotamatter TEST_TAG_FROM_ACTIONS
```

A release image can be selected using its explicit release tag instead, but
only after checking its compatibility with the current chart and persisted
state. The older `v0.3.0` release predates the maintenance feature and is not
equivalent to the locally built baseline. Do not select an image without the
maintenance marker and API. The script cannot verify image compatibility or
guarantee an image remains available.

The script asks for the HTTPS origin, optional CA certificate path, web username
and password, archive passphrase and independent backup directory. Confirm the
URL is this release's endpoint. The password/passphrase are hidden during
entry and are not saved; the backup passphrase must be entered twice. For this MicroK8s proxy, the origin is typically
`https://192.168.1.50:8443`; use the public Caddy CA file previously exported
from the proxy PVC. Blank CA path uses the system trust store. The local backup,
external copy and accompanying metadata use mode 0600. Record both printed
paths, the revision and the passphrase securely. A disconnected or unwritable
external destination prevents the upgrade.

### 4. Return to the recorded revision and restore

Give the backup archive path printed by the `upgrade` command and the saved
Helm revision:

```bash
bash microk8s-image.sh rollback tasmotamatter-test tasmotamatter \
  RECORDED_REVISION ~/tasmotamatter-backups/ARCHIVE_NAME.tmbackup
```

The guided rollback stops the bridge, checks the revision exists, rolls back
the Helm release, re-authenticates to the older app, verifies that the archive
matches that app/Matter version, restores Matter/config data while the bridge
remains stopped, then starts the bridge. It asks for explicit confirmations
before the rollback and restore. Restore **replaces** Matter state and device
configuration; changes since the backup are lost. Verify the controller and
devices and keep the archive until recovery is confirmed.

The archive covers Matter state and device configuration, not the entire PVC,
Helm values, Kubernetes Secrets, proxy certificates, or other cluster resources.
Keep separate backups of those as appropriate. A mounted location can still be
on the same machine or underlying device; ensure it really survives node loss.
Keep the archive passphrase separately and securely.

The maintenance restore keeps an internal rollback copy. If one already exists
from an earlier restore, another restore is refused. After verifying the earlier
restore and preserving any needed independent backups, explicitly discard that
old rollback copy using the maintenance page before attempting another restore.
The script does not automatically discard it.

If an upgrade or rollback fails, inspect `helm history`, Pod events and logs
before taking further action. The script does not automatically undo a failed
upgrade or restore. A failure after stopping may leave the bridge in maintenance;
an incompatible image could instead have started the bridge. Check its actual
state before recovery. Do not delete the namespace, PVCs or rollback image.
If the HTTPS endpoint is unreachable, the backup archive cannot be authenticated,
the chart/images are incompatible, or the older image lacks the maintenance API,
the script stops; it cannot guarantee the bridge is stopped. Use the web
maintenance page or a separately verified offline recovery procedure; never start two
instances sharing this Matter identity.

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
