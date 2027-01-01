# Advanced Docker and Docker Compose

This guide covers source-built Docker Compose installations, Caddy HTTPS,
updates, recovery and migration.

This guide is for the Linux Docker Compose installation built from this
repository. It covers the optional Caddy HTTPS profile. For a published image
instead, use [Updating a published Docker image](../../README.md#updating-a-published-docker-image).

An update interrupts Matter and MQTT, may replace the bridge container, and can
change stored data. Never run two bridges with the same Matter identity. Keep
any other installation, including a Kubernetes copy, stopped until you have
deliberately migrated back to it.

## Migration

Docker and Node.js installations can migrate to each other or to Kubernetes
through the maintenance archive:

1. Use a target with the same application and Matter library versions.
   Configure MQTT, credentials, network access and HTTPS separately.
2. Stop the source bridge and create an encrypted `.tmbackup` archive through
   the maintenance page.
3. Independently back up the source's Docker volume and
   `config/devices.json`, or the Node.js `DEVICES_FILE` and Matter storage.
   The archive does not include these external credentials or configuration.
4. Stop the target bridge, review and restore the archive, then start only the
   target. Never run two bridges with the same Matter identity.
5. Verify MQTT, the controller and representative devices. Keep the source
   stopped until migration is verified, then resolve the target's rollback copy
   according to the maintenance procedure.

For Kubernetes targets, follow the
[advanced Kubernetes migration and upgrade guide](../kubernetes/README.md).

## Updating a source-built Docker Compose installation

### 1. Check the installation and prepare

1. On the Docker host, go to the **existing installation's** repository
   directory, not a fresh checkout. For example:

   ```bash
   cd ~/tasmotamatter
   git status --short --branch
   ```

   Use your actual path. Note the branch and local changes; do not overwrite
   local or untracked files. `git pull --ff-only` later updates the current
   branch, not necessarily a release. For a release, first verify its tag,
   source and image/data compatibility; use the matching code and a planned
   checkout procedure that preserves this installation's config directory.
2. Record the current container image, its mounts and restart policy:

   ```bash
   docker inspect tasmotamatter --format 'image={{.Config.Image}} id={{.Image}} restart={{.HostConfig.RestartPolicy.Name}}'
   docker inspect tasmotamatter --format \
     '{{range .Mounts}}{{printf "%s name=%s source=%s destination=%s\n" .Type .Name .Source .Destination}}{{end}}'
   ```

   The examples below assume the `tasmotamatter` named volume is mounted at
   `/home/node/.matter`, and `config` in **this directory** is mounted at
   `/app/config`. Stop if the mounts differ and adapt the recovery plan.
   Never delete the volume or assume an empty `config` directory is correct.
3. Check that the target source is compatible with the current stored data
   and supports the persistent maintenance marker and API. If it does not,
   the replacement may start immediately with current data. Do not proceed on
   an assumption: the script and Compose cannot verify compatibility.
4. Confirm the current image has the maintenance page, a trusted HTTPS proxy
   is running, and both web credentials are set. The optional profile setup and
   CA trust instructions are in the [root README](../../README.md#optional-https-for-docker-compose).
   If the current image lacks maintenance, use a separately verified **offline**
   backup and migration procedure; do not rely on the web steps below.

### 2. Create and retain recovery copies

1. Sign in to the **current** bridge's HTTPS maintenance page, select
   **Stop bridge**, and confirm it is stopped. Enter a passphrase, select
   **Download backup**, then select the downloaded archive, re-enter the
   passphrase and choose **Review archive**. Store the archive independently
   of the host and the passphrase separately and securely.
2. The archive covers Matter state and device configuration, not `.env`,
   MQTT credentials, other config files or Caddy's CA and private key. Keep
   secure independent backups of the required files and proxy volumes too.
   If a previous restore has an unresolved rollback copy, retain it and
   decide how to resolve it before another restore; do not discard it merely
   to update.
3. Save the **currently running container's exact image** before rebuilding
   can replace its tag. Run these commands in the same shell from the host:

   ```bash
   OLD_IMAGE=$(docker inspect --format '{{.Image}}' tasmotamatter) &&
   IMAGE_ARCHIVE=$(mktemp "$HOME/tasmotamatter-previous-image-XXXXXXXX.tar") &&
   docker image save -o "$IMAGE_ARCHIVE" "$OLD_IMAGE" &&
   tar -tf "$IMAGE_ARCHIVE" >/dev/null &&
   printf 'Old image ID: %s\nImage archive: %s\n' "$OLD_IMAGE" "$IMAGE_ARCHIVE"
   ```

   For example, if independent storage is **already mounted** at `/mnt/backup`
   and `/mnt/backup/tasmotamatter` is a private writable directory:

   ```bash
   mountpoint -q /mnt/backup &&
   IMAGE_COPY=$(mktemp /mnt/backup/tasmotamatter/previous-image-XXXXXXXX.tar) &&
   cp "$IMAGE_ARCHIVE" "$IMAGE_COPY" &&
   cmp -s "$IMAGE_ARCHIVE" "$IMAGE_COPY" &&
   printf 'Verified copy: %s\n' "$IMAGE_COPY"
   ```

   Replace both paths with your actual independent mount and directory. Check
   that it is genuinely separate from the host; a different mount does not
   prove this. Record the image ID and restart policy. A readable tar file does
   not prove the image will run; test recovery separately when possible. Stop
   if any step fails. Keep the bridge in maintenance.

### 3. Update and rebuild

1. Check the target change and your checkout before updating it. For a
   fast-forward update of the current branch:

   ```bash
   git status --short --branch
   git pull --ff-only
   ```

   If the pull fails, stop and resolve the conflict or divergence; do not force
   it. Check the resulting commit and review any changed Compose, Caddy,
   `.env` and configuration requirements. Do not print or share passwords.
2. For the HTTPS profile, build and start the services from the same existing
   directory:

   ```bash
   docker compose -f compose.yaml -f compose.https.yaml --profile https up -d --build
   docker compose -f compose.yaml -f compose.https.yaml --profile https ps
   ```

   `up --build` builds the bridge and recreates services as needed; `ps` only
   reports status. The profile keeps the bridge's HTTP listener on loopback and
   enables secure cookies. For an installation using a different HTTPS proxy,
   follow its own Compose configuration instead; the default Compose file alone
   does not provide equivalent HTTPS protection.
3. Open the HTTPS maintenance page. The new app should remain **stopped in
   maintenance**. If it is not, stop and investigate rather than assuming it
   is safe. Once confirmed and any other bridge with the identity is stopped,
   select **Start bridge**. Check MQTT, the controller and representative
   devices; container status alone does not prove they work.
4. Keep the backup, passphrase, old image and other recovery copies until you
   have verified the update. Do not use `docker compose down -v`: it can
   delete the Matter and Caddy volumes.

### 4. If recovery is needed

Do not delete PVCs, Docker volumes, config directories or backups. Stop the
current bridge cleanly using its maintenance page if available; keep every
other copy stopped. Check container logs and identify the original image and
matching backup. If the web page is unreachable, use a separately verified
offline recovery procedure rather than assuming the bridge stopped cleanly.

For the standard mounts described above, the saved previous image can be
loaded with `docker image load -i /path/to/previous-image.tar`. Once the
current bridge is confirmed stopped in maintenance, the following example
stops and preserves the failed container, then starts the recorded old image
with the standard storage and HTTPS settings. Run from the same installation
directory, replace the placeholder with the recorded image ID, and choose an
unused name for the failed container:

```bash
OLD_IMAGE='REPLACE_WITH_RECORDED_IMAGE_ID'
test "$OLD_IMAGE" != 'REPLACE_WITH_RECORDED_IMAGE_ID' &&
docker image inspect "$OLD_IMAGE" >/dev/null &&
docker stop tasmotamatter &&
docker update --restart=no tasmotamatter &&
docker rename tasmotamatter tasmotamatter-failed &&
docker run -d --name tasmotamatter \
  --network host --restart unless-stopped \
  -v tasmotamatter:/home/node/.matter \
  -v "$PWD/config:/app/config" \
  --env-file .env -e WEB_HOST=127.0.0.1 -e WEB_SECURE_COOKIE=true \
  "$OLD_IMAGE"
```

This example uses `unless-stopped`; use the recorded prior restart policy if
different. If the update failed before a new container was created or these
mounts/settings do not match the original, inspect the actual state and adapt
the recovery; do not blindly run the commands. The old image now runs as a
`docker run` container, not as the source-build Compose service.

On the HTTPS page, confirm the old app is **still in maintenance**. If it
cannot use the current data, restore the matching pre-update archive using
that compatible app **before starting Matter**. Restore replaces changes
made since that backup and is refused while an earlier restore rollback copy
exists; resolve that copy deliberately after keeping independent backups.

If the old image does not support the persistent maintenance marker or the
maintenance API is unavailable, starting it may immediately open the current
data: use a verified offline procedure instead. After recovery, check MQTT,
the controller and devices before treating the bridge as operational.
