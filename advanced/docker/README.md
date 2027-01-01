# Advanced Docker installation and operations

For the published-image quickstart, see the [root README](../../README.md#docker-with-docker-hub).
Run Compose and build commands from the repository root unless stated otherwise.

## Build with Docker Compose

1. Clone the repository into an unused directory, change to its root, and
   create a `.env` file from the example if you do not already have one:
   ```bash
   git clone https://github.com/holgerimbery/TasmotaMatter.git ~/tasmotamatter
   cd ~/tasmotamatter
   cp -n .env.example .env
   ```
   Edit `.env` to set the broker address and your own web credentials:
   ```env
   MQTT_BROKER_URL=mqtt://192.168.1.10
   # MQTT_USERNAME=user
   # MQTT_PASSWORD=pass
   WEB_USERNAME=your-username
   WEB_PASSWORD=your-strong-password
   ```
   Use an MQTT broker address reachable from the Docker host. The default is `mqtt://127.0.0.1`, which refers to the host when using host networking. Replace both web credential placeholders with your own values. Editing is disabled when both are empty; setting only one prevents startup.
2. Start the bridge and view the pairing code:
   ```bash
   docker compose up -d --build
   docker compose logs -f tasmotamatter
   ```
   The Compose service, image, container, and Matter data volume are all named
   `tasmotamatter`. The fixed container name allows one instance per Docker host.
   If a different container already uses that name, resolve the conflict before starting.
3. Stop the bridge with `docker compose down`. Read **Updating and persistent data** before updating the deployment or deleting stored data.

The host must allow UDP 5353 (mDNS) and UDP 5540 (Matter). Check the firewall and make sure no other Matter service is competing for the same port.

### Docker migration

Use the [shared backup, restore and migration procedure](../README.md#migrate-between-installation-methods).
Keep the source stopped while transferring its Matter identity, and retain
separate backups of the Docker volume, configuration, credentials and proxy data.

## Optional HTTPS for Docker Compose

The optional Caddy proxy enables the maintenance page's stop/start, encrypted
web backup, review, restore and rollback operations. It is not started by the default Compose configuration. The
application version must include maintenance; older released images do not.
The proxy serves a locally trusted certificate and listens on the host network.
Use it only on a trusted network, restrict access to HTTPS port 8443 with your
firewall, and use strong web credentials.

### Why Caddy?

TasmotaMatter serves HTTP, not TLS. Caddy terminates HTTPS and forwards requests
to `127.0.0.1:8080` (or your configured `WEB_PORT`). HTTPS protects login
credentials, backup passphrases and configuration in transit; archive encryption
protects the downloaded file but is not a substitute for HTTPS. Maintenance
mutations require an HTTPS origin and `WEB_SECURE_COOKIE=true`.

`tls internal` lets Caddy issue and renew certificates for a private LAN IP or
DNS name without a public domain or internet-facing certificate challenge.
Its local CA is **not trusted automatically by your browser**. You must install
its public root certificate on each client. The supplied Caddyfile disables
automatic trust installation, the admin API and HTTP redirects; use the explicit
HTTPS URL. Caddy does not encrypt MQTT, change Matter networking or provide
application authentication. Another properly configured trusted HTTPS proxy
can be used instead; Caddy is optional.

### Set up the proxy

1. From a repository checkout containing `compose.yaml`, `compose.https.yaml`
   and `Caddyfile`, edit the existing `.env` file. Set both web credentials
   and the stable IP address or DNS name clients use to reach the Docker host:

   ```env
   WEB_USERNAME=your-username
   WEB_PASSWORD=your-strong-password
   CADDY_HTTPS_HOST=192.168.1.57
   CADDY_HTTPS_PORT=8443
   ```

   Replace the example IP with your own host address, without `https://` or a
   port. The HTTPS address must match the configured IP or DNS name. The proxy
   uses `WEB_PORT` from `.env` (default `8080`) to reach the bridge on
   `127.0.0.1`; ensure both ports are free. The override forces `WEB_HOST` to
   `127.0.0.1` and `WEB_SECURE_COOKIE` to `true`, regardless of `.env`.
   Other local processes on the host can still reach the HTTP backend.

2. Start or update this Compose installation:

   ```bash
   docker compose -f compose.yaml -f compose.https.yaml --profile https up -d --build
   docker compose -f compose.yaml -f compose.https.yaml --profile https ps
   ```

   Enabling HTTPS recreates the bridge container and briefly interrupts Matter
   and MQTT. It retains the existing named Matter volume and the `./config`
   directory from **this checkout**. Before switching from another checkout or
   a `docker run` container, verify both storage locations match and stop the
   old container; never run two bridges with the same identity.

3. Export Caddy's **public** local CA certificate from the running proxy:

   ```bash
   docker compose -f compose.yaml -f compose.https.yaml --profile https exec -T caddy \
     cat /data/caddy/pki/authorities/local/root.crt > tasmotamatter-caddy-root.crt &&
   test -s tasmotamatter-caddy-root.crt &&
   echo 'Public CA certificate exported.'
   ```

   If export fails, do not trust the empty file. Check the proxy logs with:

   ```bash
   docker compose -f compose.yaml -f compose.https.yaml --profile https logs caddy
   ```

   Retry when Caddy is ready. Transfer the
   public certificate securely and install it as a trusted root on each browser
   device, following [Trust Caddy's certificate](#trust-caddys-certificate).
   Trust it only on devices you
   administer: this CA can issue certificates. **Never export or share the CA
   private key.** Open `https://YOUR_HOST:8443`, using the configured host and
   port, sign in, and select **Backup, restore and bridge maintenance**.

The named volumes `tasmotamatter-caddy-data` and `tasmotamatter-caddy-config`
persist Caddy's certificates and configuration across container recreation.
Protect and separately back up the data volume: it contains the CA private key.
Losing it generates a new CA that clients must trust again. Do not use
`docker compose down -v`; it removes named volumes, including Matter state.
For later updates or stopping this HTTPS setup, use **both** `-f` files and
`--profile https` as above. Running the default Compose command instead removes
the loopback/secure-cookie override and does not provide equivalent protection.

### Trust Caddy's certificate

Export `tasmotamatter-caddy-root.crt` as above, then inspect it on the Docker host:

```bash
openssl x509 -in tasmotamatter-caddy-root.crt -noout \
  -subject -issuer -dates -fingerprint -sha256
```

Transfer **only this public certificate**, for example over authenticated SSH
or a trusted removable drive. Compare its SHA-256 certificate fingerprint on
the client with the host's output through a trusted channel before importing.
Do not download an unknown CA through a certificate-warning page and blindly
trust it. Install the root CA, not the site's short-lived leaf certificate.

| Client | Install and trust |
| --- | --- |
| Windows | Open `certmgr.msc` for the current user. Under **Trusted Root Certification Authorities → Certificates**, choose **All Tasks → Import** and import the verified `.crt`. Use the local-computer store only if all users need it and you administer that machine. |
| macOS | Import the `.crt` into Keychain Access, open that certificate, expand **Trust**, and set **Secure Sockets Layer (SSL)** to **Always Trust**. Confirm the change when prompted. See [Apple's trust settings](https://support.apple.com/guide/keychain-access/change-the-trust-settings-of-a-certificate-kyca11871/mac). |
| iPhone/iPad | Open the transferred certificate and install its downloaded profile under **Settings → General → VPN & Device Management**. Then enable it under **General → About → Certificate Trust Settings → Enable full trust for root certificates**. Profile installation alone is not enough; see [Apple's instructions](https://support.apple.com/en-euro/102390). |
| Android | In Settings, find **Encryption & credentials → Install a certificate → CA certificate** and import the verified `.crt`. Menu names and administrator restrictions vary. User-installed CAs are not trusted by every app; confirm in the browser you use. |
| Debian/Ubuntu | With `ca-certificates` installed, run `sudo cp tasmotamatter-caddy-root.crt /usr/local/share/ca-certificates/` followed by `sudo update-ca-certificates`. Other Linux distributions use different trust-store tools. |
| Firefox | If OS trust is not picked up, especially on Linux, use **Settings → Privacy & Security → Certificates → View Certificates → Authorities → Import**, and allow the verified CA to identify websites. |

Restart the browser and open `https://YOUR_CONFIGURED_HOST:8443` (or your
configured port). It must match `CADDY_HTTPS_HOST` exactly and load **without a
certificate warning**. Trust is needed on the browser client, not on your Matter
controller just for commissioning. An explicit command-line check is:

```bash
curl --cacert tasmotamatter-caddy-root.crt https://YOUR_CONFIGURED_HOST:8443/
```

Replace the host and port; do not use `curl -k` as proof of trust. If warnings
remain, check the hostname/IP, client clock, certificate expiry, browser store
and whether Caddy's data volume was replaced. Do not bypass warnings for
maintenance. Protect the CA private key; remove its trust from clients when
retiring the proxy or if that key is compromised. A new CA requires a new
verified import.

## Updating and persistent data

For a complete source-build update and recovery checklist, see
[the source-build update guide](#updating-a-source-built-docker-compose-installation). Check the active branch,
compatibility and backups before pulling or rebuilding. Never assume a new
checkout's `config` directory contains the existing device configuration.
For example, if the original checkout is at `~/tasmotamatter`, run
`cd ~/tasmotamatter`; use the actual path for your installation.

Two locations hold data that should survive updates:

- **Matter commissioning and endpoint data:** Stored in the `tasmotamatter` named Docker volume.
- **Device configuration:** Stored in `config/devices.json` in the host's `config` directory.

Both persist across normal rebuilds, restarts, and `docker compose down`. The volume has
a fixed name independent of the Compose project name. Because `config/devices.json` is
ignored by Git, back it up separately.

**Do not use `docker compose down -v` unless you deliberately want to remove the Matter volume and reset pairing.** Deleting the host `config` directory also removes the device configuration file. Back up both locations separately and protect the backups: Matter storage contains sensitive commissioning information.

## Run the image without Compose

You can also build and run the container directly on Linux, using the same `.env` file:

```bash
docker build -t tasmotamatter .
docker run -d --name tasmotamatter \
  --network host --restart unless-stopped \
  -v tasmotamatter:/home/node/.matter \
  -v "$PWD/config:/app/config" \
  --env-file .env \
  tasmotamatter
docker logs -f tasmotamatter
```

Create `.env` as described above and set the broker address and web credentials there. MQTT credentials are optional. Docker environment variables can be inspected by users with access to the Docker daemon. Preserve the named volume when replacing or updating the container. The `docker run` and Compose examples use the same volume; stop one before running the other, since they share the container name, volume, and Matter host port.

## Publishing to Docker Hub

The GitHub Actions publishing workflow builds `holgerimbery/tasmotamatter` for
`linux/amd64` and `linux/arm64`. Before running it, create a Docker Hub access
token with push access and add it as the repository Actions secret
`DOCKERHUB_TOKEN`. Never commit the token.

Publishing a GitHub release pushes its tag (for example `v0.2.0`) to Docker Hub;
the release tag must match `package.json`. Images include the application version
as an OCI label. Stable releases also update `latest`. Pre-releases do not update
`latest`. The workflow can also be
started manually from `main`, which updates `latest`. The image is available
only after a successful publishing run. Docker selects the appropriate
architecture automatically when pulling it. The workflow also updates the
Docker Hub description from `DOCKERHUB.md`.
Editing these Markdown files alone does not update the live Docker Hub page.
The current workflow couples description updates to image publication; a
description-only publishing workflow is not provided.

## Updating a published Docker image

These steps update the [Docker Hub `docker run` installation](../../README.md#docker-with-docker-hub).
They also allow a source-built Compose bridge using the **same** container name, volume, config
directory and `.env` to move to a published image. After that switch, use
`docker run` for the bridge, not `docker compose up` for the bridge: the
repository's Compose file builds a source image. Keep the existing HTTPS
proxy running independently. To continue updating a source-built Compose
installation instead, follow [the source-build update guide](#updating-a-source-built-docker-compose-installation).

1. Verify the target release image exists for your CPU and supports your
   stored data, HTTPS maintenance and persistent maintenance marker. Older
   images without maintenance must not be used for this procedure. Select an
   explicit tag and review the release notes; `v0.4.0` is only an example and
   must not be used unless it is actually published and compatible. Keep any
   other bridge with the same Matter identity stopped.
2. Confirm you have a trusted HTTPS proxy, web credentials, a writable
   independent backup destination and enough space for the image archive.
   The proxy must reach the bridge's loopback HTTP listener; the optional Caddy
   service can be started without recreating the bridge, from a checkout
   containing the matching Compose files:

   ```bash
   docker compose -f compose.yaml -f compose.https.yaml --profile https \
     up -d --no-deps caddy
   ```

   Set `WEB_USERNAME`, `WEB_PASSWORD`, `CADDY_HTTPS_HOST` and, if needed,
   `CADDY_HTTPS_PORT` and `WEB_PORT` in that checkout's `.env`, as described in
   [Optional HTTPS for Docker Compose](#optional-https-for-docker-compose).
   Do not start a second proxy on an occupied port. If maintenance is not
   available on the current image, use a separately verified **offline** backup
   and migration procedure instead.
3. Sign in to the maintenance page on the current bridge, select **Stop
   bridge**, download a fresh encrypted backup and **Review archive**. Store
   the archive independently of the Docker host and keep its passphrase
   separately. Retain the current image and separately back up `.env`, proxy
   certificates/configuration, and any other required files: the archive
   contains Matter state and device configuration, not the entire host.
4. On the Docker host, go to the installation directory. Inspect the old
   container's mounts and restart policy, and confirm the named Matter volume
   and config directory are the ones you intend to reuse:

   ```bash
   cd ~/tasmotamatter
   docker inspect tasmotamatter --format \
     '{{range .Mounts}}{{printf "%s name=%s source=%s destination=%s\n" .Type .Name .Source .Destination}}{{end}}'
   docker inspect tasmotamatter --format 'restart policy={{.HostConfig.RestartPolicy.Name}}'
   ```

   The following commands assume the Matter volume is `tasmotamatter` mounted
   at `/home/node/.matter`, and **this directory's** `config` is mounted at
   `/app/config`. Stop if they differ; do not create or use an empty volume.
   Ensure `.env` has the existing MQTT and web credentials and `WEB_PORT`,
   if non-default. The commands below run in the same shell.
5. Export the exact image currently used by the old container:

   ```bash
   OLD_IMAGE=$(docker inspect --format '{{.Image}}' tasmotamatter) &&
   IMAGE_ARCHIVE=$(mktemp "$HOME/tasmotamatter-previous-image-XXXXXXXX.tar") &&
   docker image save -o "$IMAGE_ARCHIVE" "$OLD_IMAGE" &&
   tar -tf "$IMAGE_ARCHIVE" >/dev/null &&
   printf 'Old image ID: %s\nImage archive: %s\n' "$OLD_IMAGE" "$IMAGE_ARCHIVE"
   ```

   For example, with an independent filesystem **already mounted** at
   `/mnt/backup` and a private writable directory `/mnt/backup/tasmotamatter`,
   copy and compare the archive:

   ```bash
   mountpoint -q /mnt/backup &&
   IMAGE_COPY=$(mktemp /mnt/backup/tasmotamatter/previous-image-XXXXXXXX.tar) &&
   cp "$IMAGE_ARCHIVE" "$IMAGE_COPY" &&
   cmp -s "$IMAGE_ARCHIVE" "$IMAGE_COPY" &&
   printf 'Verified copy: %s\n' "$IMAGE_COPY"
   ```

   Replace both paths with your actual independent mount and directory, and
   verify it is truly separate from the host; a different mount alone does not
   prove this. Retain the printed image ID and original restart policy. A
   readable archive is not proof of a working restore; test recovery separately
   when possible. If any step fails, stop.
6. Pull the verified target image, then stop and rename the existing container
   without deleting it or its volumes. Choose an unused fallback name:

   ```bash
   docker pull holgerimbery/tasmotamatter:YOUR_RELEASE_TAG &&
   docker stop tasmotamatter &&
   docker update --restart=no tasmotamatter &&
   docker rename tasmotamatter tasmotamatter-previous
   ```

   Replace `YOUR_RELEASE_TAG` with the actual compatible tag. If the pull or
   any subsequent command fails, stop and investigate; do not continue. If
   `tasmotamatter-previous` already exists, choose another unused name and
   record it. Leave that old container stopped.
7. Start the new container with the **same** storage and environment. These
   explicit web settings restrict HTTP to the local proxy and require secure
   cookies:

   ```bash
   docker run -d --name tasmotamatter \
     --network host --restart unless-stopped \
     -v tasmotamatter:/home/node/.matter \
     -v "$PWD/config:/app/config" \
     --env-file .env -e WEB_HOST=127.0.0.1 -e WEB_SECURE_COOKIE=true \
     holgerimbery/tasmotamatter:YOUR_RELEASE_TAG &&
   docker ps --filter name=tasmotamatter
   ```

   Open the HTTPS maintenance page and confirm the new app is **stopped in
   maintenance** before selecting **Start bridge**. Verify MQTT, the controller
   and devices. Keep the independent backup, passphrase, old image and stopped
   old container until recovery is confirmed.

If the upgrade fails, **do not start both containers**. Stop the new bridge in
maintenance and inspect logs. If it cannot be stopped cleanly or the old image
does not support maintenance, use a separately verified offline recovery
procedure. If the new container exists and is stopped in maintenance, and the
original container is still named `tasmotamatter-previous`, return to it:

```bash
docker stop tasmotamatter &&
docker update --restart=no tasmotamatter &&
docker rename tasmotamatter tasmotamatter-failed &&
docker rename tasmotamatter-previous tasmotamatter &&
docker update --restart=unless-stopped tasmotamatter &&
docker start tasmotamatter
```

Choose an unused name for the failed container. The example restores
`unless-stopped`; use the recorded previous restart policy if different. If the
old container or image is unavailable, see the
[source-build recovery guide](#4-if-recovery-is-needed).
After the old app starts, confirm it is **still in maintenance**. If the old
version cannot use the current data, restore the matching pre-update archive
using that compatible app while stopped. Restore replaces changes made since the
backup; resolve any retained restore rollback copy deliberately first. Only
then start the bridge and verify it.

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
   CA trust instructions are in the [HTTPS setup](#optional-https-for-docker-compose).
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
