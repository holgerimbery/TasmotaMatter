# Raspberry Pi appliance image

A Raspberry Pi image that turns any Pi into a self-contained TasmotaMatter
appliance: flash it, connect it to your LAN, and the bridge, a bundled MQTT
broker and HTTPS access are running without further configuration. For the
standard Docker, Kubernetes and Node.js installations see the
[root README](../../README.md) and the
[advanced topics](../README.md); this document covers only the image.

## What the image contains

- Raspberry Pi OS Lite 64-bit, customized with [PiBakery](https://pibakery.org).
  The recipe does not touch cloud-init or the Raspberry Pi Imager OS
  customization mechanism, so username, password, Wi-Fi, hostname and SSH
  settings configured in Imager keep working on the custom image.
- Docker with the Compose plugin, running the published
  `holgerimbery/tasmotamatter` image plus two supporting containers:
  - **Mosquitto** (bundled MQTT broker) listening on `127.0.0.1` only, with
    username/password authentication. The bridge uses it by default.
  - **Caddy** terminating HTTPS on port 8443 with a local certificate
    authority (`tls internal`), the same pattern as the
    [Docker HTTPS profile](../docker/README.md#optional-https-for-docker-compose).
    The bridge itself listens on `127.0.0.1:8080` and is never exposed
    directly.
- A first-boot provisioning service that installs Docker, generates the web
  and broker credentials, detects the LAN address for the certificate, copies
  the CA certificate to the boot partition, starts the stack and disables
  itself.
- A **Pi management page** at `https://<host>:8443/pi`, only present in this
  image (see below).

```mermaid
flowchart LR
    B["Browser / Matter controller"] -->|"HTTPS :8443"| C["Caddy (tls internal)"]
    C -->|"/ca: root CA cert"| B
    C -->|"HTTP 127.0.0.1:8080"| A["TasmotaMatter bridge container"]
    A -->|"MQTT 127.0.0.1:1883 (auth)"| M["Mosquitto container"]
    T["Tasmota devices"] -->|"MQTT"| R["Your router / external broker"]
    A <-->|"unix socket"| H["pi-helper (root, whitelist)"]
    H --> S["SSH / Mosquitto / Docker / updates"]
```

## Build the image

The build customizes Raspberry Pi OS Lite 64-bit with PiBakery; the heavy
lifting happens on the Pi itself at first boot, so the recipe stays small.

1. Install PiBakery 4 on any machine and create a new recipe with base image
   **Raspberry Pi OS Lite (64-bit)**.
2. Open [`pibakery/tasmotamatter-appliance.xml`](pibakery/tasmotamatter-appliance.xml)
   from this directory (File → Open). It chains three run-command blocks that
   install Docker and git, fetch this repository, and enable the
   `tasmotamatter-firstboot` oneshot service. Review the comments in the file;
   for reproducible public releases, pin the `git clone` to a tagged release
   instead of `main`.
3. Write the recipe to an SD card with PiBakery, boot the Pi once with it
   (internet connection required), then reflash with the released image or use
   the card as-is.

A CI build that publishes a `.img.xz` to GitHub Releases is sketched in
[`github-actions/image-build.yml`](github-actions/image-build.yml). It is not
active yet: it is annotated with the decisions still open (self-hosted ARM
runner versus QEMU, flashing hardware, whether release images ship
unprovisioned). Once releases exist, the image can be offered through
Raspberry Pi Imager's **Use custom image** option; an official Imager listing
is a possible later step.

## Flash and first boot

1. Flash the `.img.xz` with Raspberry Pi Imager (or `dd`/Rufus/balenaEtcher).
   Use Imager's OS customization (⚙) to set hostname, username, password,
   Wi-Fi and SSH as usual — the image keeps that mechanism intact.
2. Boot the Pi. **The first boot needs internet access**: it installs Docker,
   pulls the container images, generates credentials and starts the stack.
   This takes a few minutes; watch it with
   `journalctl -u tasmotamatter-firstboot -f` if a monitor or serial console
   is attached.
3. When provisioning finishes, the service disables itself. The generated
   credentials are written once to `/opt/tasmotamatter/onboarding.txt`:

   ```bash
   cat /opt/tasmotamatter/onboarding.txt
   sudo rm /opt/tasmotamatter/onboarding.txt   # delete when done
   ```

   The file contains the web login (user `admin` plus a generated password)
   and the bundled broker login. Sign in at `https://<host>:8443` and change
   both passwords on the Pi management page if you wish.
4. The bridge should be commissioned by your Matter controller as usual; the
   host must allow UDP 5353 (mDNS) and UDP 5540 (Matter), see the
   [root README](../../README.md).

Everything is re-run-safe: if first boot fails (for example because the network
was not ready), fix the cause and run
`sudo systemctl restart tasmotamatter-firstboot`.

## HTTPS and the CA certificate

The web interface is only served over HTTPS through Caddy with a locally
issued certificate, which browsers do not trust automatically. Two copies of
the **public root certificate** are provided:

- on the boot partition as `tasmotamatter-ca.crt` (visible when the card is
  mounted on a computer), and
- for download at `https://<host>:8443/ca` once the stack is running.

Install it as a trusted root on each client device that should reach the
interface:

- **Windows**: double-click the `.crt` → Install certificate → Local
  machine (or Current user) → Place all certificates in the following store →
  **Trusted Root Certification Authorities**.
- **macOS**: double-click in Keychain Access, add to **System**, then set the
  certificate to *Always Trust* in Get Info → Trust.
- **Linux**: copy to `/usr/local/share/ca-certificates/tasmotamatter-ca.crt`
  and run `sudo update-ca-certificates`.
- **iOS/iPadOS**: email or AirDrop the file to the device, install the
  profile, then enable full trust under Settings → General → About →
  Certificate Trust Settings.

Only install the certificate on devices you administer: this CA can issue
certificates for your LAN address. **Never** copy or share Caddy's CA private
key; only the public certificate is exported by the image. Use the image on a
trusted network and restrict port 8443 with your firewall.

## Pi management page

`https://<host>:8443/pi` (linked from device management) exists **only in this
image**. In normal Docker or Node.js deployments the routes are not registered
at all and return 404. Every action requires the web login, HTTPS and the
same session security as the maintenance page.

- **Services**: status of SSH, the bundled broker and the bridge, with
  restart buttons.
- **SSH**: enable/disable the SSH service and change the login password of the
  primary user account.
- **MQTT broker**: switch between the bundled broker and an external broker
  (URL, username, password; the password is stored on the host, shown masked
  and never echoed back). A toggle turns username/password authentication on
  or off for the bundled broker. Saving restarts the bridge so it reconnects
  with the new settings. The bundled broker listens on `127.0.0.1` only; the
  toggle controls authentication, not exposure — **never expose port 1883**.
- **Update**: current application version and image, *Check for updates*
  (downloads and reports whether the image changed) and *Update now* (pulls
  and recreates the bridge container). An optional weekly automatic update
  timer is off by default. An image reference field allows running your own
  build or a private registry image (for example
  `registry.example.com/user/tasmotamatter:tag`); a general container manager
  is out of scope.

### Trust boundary

The bridge container is unprivileged, but the Pi page can control the host:
SSH, the broker, Docker and systemd timers. It does so through a small root
daemon (`pi-helper`, a fixed command whitelist on a unix socket) — no
arbitrary commands are executed and credentials are write-only. Consequence:
**anyone who can sign in to the web interface effectively has root control of
the Pi.** Use strong credentials, HTTPS only, and a trusted network. The
helper, its whitelist and the socket permissions are documented in
[`scripts/pi-helper.py`](scripts/pi-helper.py).

## Updating

- **Application**: use *Update now* on the Pi page (normal `docker compose
  pull` of the published image), or run
  `sudo /usr/local/lib/tasmotamatter/update.sh` over SSH. OS packages update
  with plain `apt`. Matter identity, device settings and credentials live in
  Docker volumes and `/opt/tasmotamatter`, so updates keep them; see
  [backup, restore and migration](../README.md) before major changes.
- **Image upgrades** (new base OS or provisioning changes) are done by
  reflashing and restoring from an encrypted backup, not by in-place
  migration.

## Layout of this directory

| Path | Purpose |
| --- | --- |
| `pibakery/tasmotamatter-appliance.xml` | PiBakery recipe (first-boot blocks) |
| `scripts/first-boot.sh` | One-time provisioning (credentials, stack, CA) |
| `scripts/tasmotamatter-firstboot.service` | Oneshot unit for the provisioning |
| `scripts/pi-helper.py` | Root helper daemon for the Pi management page |
| `scripts/tasmotamatter-helper.service` | Unit for the helper daemon |
| `scripts/update.sh` | Image pull + recreate (timer and page use it) |
| `scripts/tasmotamatter-autoupdate.{service,timer}` | Optional weekly update |
| `scripts/mosquitto.conf` | Bundled broker config (loopback, auth) |
| `compose.raspberry.yaml` | Complete Docker stack installed at `/opt/tasmotamatter` |
| `Caddyfile.raspberry` | HTTPS proxy plus the `/ca` certificate download |
| `env.example` | Documentation of the generated `/opt/tasmotamatter/.env` |
| `github-actions/image-build.yml` | Inactive CI sketch for release images |