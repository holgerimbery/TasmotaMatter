# TasmotaMatter

**Bring your Tasmota ESP8266 devices into Matter without giving up local control.**

![Mainscreen](main.png)
![Devicemanagement 1](config1.png)
![Devicemanagement 2](config2.png)
![Backup and Restore](config3.png)


TasmotaMatter is a Node.js bridge that connects MQTT-enabled Tasmota devices to the Matter ecosystem. It makes supported devices available to Apple Home, Google Home, Alexa, and other Matter-compatible controllers, while keeping communication on your local network.

TasmotaMatter works with [Tasmota](https://tasmota.github.io/docs/), created by
[Theo Arends](https://github.com/arendst) and contributors.

Visit the [TasmotaMatter website](https://holgerimbery.github.io/TasmotaMatter/) for an
overview, or jump to [Docker with Docker Hub](#docker-with-docker-hub),
[Node.js installation](#nodejs-installation), [advanced installations](#advanced-installations),
[backup and migration](advanced/README.md), [configuration](#configuration),
[the web interface](#web-interface), or [device configuration](#device-configuration).

## License

This program is licensed under [GPL-3.0-only](LICENSE).

## Features

- **Automatic device discovery:** Finds Tasmota devices through native MQTT discovery (`SetOption19 0`) without requiring a manually maintained device list.
- **Configurable Matter accessories:** Exposes supported devices as lights, dimmable lights, or outlets. Rename devices, change their accessory type, or exclude them from Matter through a persistent JSON configuration file.
- **Local operation:** Uses MQTT for communication with Tasmota devices and does not depend on a cloud service for bridge operation.
- **Reliable state synchronization:** Keeps the first Tasmota power channel in sync using MQTT status and telemetry, including support for custom topic prefixes and reconnects.
- **Matter bridge metadata:** Advertises bridged-device names and identifiers through the appropriate Matter clusters and uses an aggregator topology.
- **Deployment:** Supports direct Node.js, published Linux AMD64/ARM64 Docker images, source-built Docker Compose, and an optional Kubernetes Helm chart with persistent storage.
- **HTTPS:** Optional Caddy Compose profile provides local TLS, a loopback-only HTTP backend and secure session cookies.
- **Backup and restore:** Authenticated maintenance can stop/start Matter and MQTT, create encrypted archives, review and restore matching-version archives, and retain or undo a pre-restore rollback copy. Maintenance survives application restarts.
- **Safe update guidance:** Separate published-image and source-build procedures, plus MicroK8s preflight, image-switch and guarded backup/recovery tools in [`advanced/kubernetes`](advanced/kubernetes/README.md).
- **Web interface:** Public overview, authenticated pairing QR/manual codes, private-subnet discovery, first-relay controls, Tasmota name changes, and device configuration with preview and conflict detection. The maintenance button sits alongside **Advanced**.
- **Tests:** Covers command forwarding, discovery, device administration, maintenance, archive validation and deployment configuration.

**Source versus published images:** This README describes the current source.
The `v0.3.0` release predates the maintenance/Helm/Compose HTTPS additions.
An unchanged application version number does not establish feature or archive
compatibility. Check the image's source revision and successful publishing run;
do not assume `latest` contains every feature on `main`. Build the current source
when no suitable published image exists.

## Prerequisites

- **Node.js (for direct installation only):** The package declares version 18 or later; use a supported LTS release, preferably Node.js 22 as used by the container and tests.
- **MQTT broker:** An accessible MQTT broker, such as Mosquitto.
- **Tasmota devices:** Devices running Tasmota 9.2 or later, configured to connect to the MQTT broker.
- **Matter controller:** A compatible controller or ecosystem for commissioning and managing the accessories.

## Docker with Docker Hub

Docker with the published Docker Hub image is the recommended deployment option
for a dedicated Linux host. Docker Engine is required.

Matter relies on mDNS discovery and IPv6 connectivity. For this reason, the container uses **host networking** rather than conventional port mappings, which do not provide equivalent multicast discovery. Run the bridge on a Linux host connected to the same network as your Matter controller.

Docker Desktop on Windows or macOS does not offer equivalent LAN multicast behavior through host networking. On those systems, use a Linux host for Docker deployment or run the Node.js application directly.

The published image supports Linux AMD64 and ARM64. Create a directory for your
installation, then create an `.env` file in it with your MQTT broker address and
your own web credentials:

```bash
mkdir -p ~/tasmotamatter/config
cd ~/tasmotamatter
```

```env
MQTT_BROKER_URL=mqtt://192.168.1.10
WEB_USERNAME=your-username
WEB_PASSWORD=your-strong-password
# MQTT_USERNAME=your-mqtt-username
# MQTT_PASSWORD=your-mqtt-password
```

Save these settings in `.env`, then restrict access with `chmod 600 .env`. The
container runs as UID 1000 and must be able to write to `config`; if necessary,
change that directory's ownership or permissions before starting.

```bash
docker pull holgerimbery/tasmotamatter:latest
docker run -d --name tasmotamatter \
  --network host --restart unless-stopped \
  -v tasmotamatter:/home/node/.matter \
  -v "$PWD/config:/app/config" \
  --env-file .env \
  holgerimbery/tasmotamatter:latest
docker logs -f tasmotamatter
```

Open `http://<bridge-host-ip>:8080`, sign in, and use the pairing QR or manual
code for initial commissioning. Enable native Tasmota discovery with
`SetOption19 0` and connect your devices to the same MQTT broker.
The web backup and restore feature requires HTTPS; this `docker run` example
does not configure it. Use a trusted reverse proxy with a compatible image.
For the optional Caddy proxy, follow the
[published-image procedure](advanced/docker/README.md#updating-a-published-docker-image);
the source-built Compose setup can otherwise replace the bridge container.

The `tasmotamatter` volume retains Matter commissioning and endpoint data when
the container is stopped, removed, or replaced. Keep it when updating; removing
the volume resets pairing. Device configuration remains in `config/devices.json`
on the host. Back up both separately. The volume is shared with the Compose
setup: stop the existing container before switching deployment methods.
Do not run two instances using the same volume or Matter port.

For updates, follow [Updating a published Docker image](advanced/docker/README.md#updating-a-published-docker-image).
The mutable `latest` tag is also available, but an explicit release tag makes
the version easier to identify and recover.

### Docker migration

The Docker migration procedure uses the web maintenance archive described in
[Backup, restore, and migration](advanced/README.md). The archive
preserves the Matter identity and active device configuration, but it does not
back up `.env`, MQTT credentials, Docker volumes, proxy certificates or the
Docker Hub image. Preserve those separately and keep only one bridge with the
restored identity running.

## Node.js installation

If you prefer to run the bridge without Docker:

1. **Clone or download** this repository.
2. **Install Node.js:** Use your operating system's package manager or the official installer to install Node.js 18 or later. A version manager such as NVM is not required.
3. From the repository directory, create `.env` from `.env.example`, set your
   MQTT broker address and web credentials as described in
   [Configuration](#configuration), and restrict access:
   ```bash
   cp -n .env.example .env
   chmod 600 .env
   ```
4. **Install dependencies**:
    ```bash
    npm ci
    ```
5. For a compiled production startup, build and run from that same directory:
   ```bash
   npm run build
   npm run serve
   ```
   Keep `.env`, device configuration and Matter storage when updating. The
   application does not install an operating-system service or HTTPS proxy;
   configure process supervision and trusted HTTPS separately.

### Node.js migration

Follow the [backup and migration guide](advanced/README.md#migrate-between-installation-methods).
Preserve the source's Matter storage and active device configuration separately
and keep the source stopped until migration is verified.

## Advanced installations

- [Advanced Docker and Docker Compose](advanced/docker/README.md): source builds,
  Caddy HTTPS, updates, recovery and migration.
- [Advanced Kubernetes and MicroK8s](advanced/kubernetes/README.md): Helm
  installation, cluster checks, guarded upgrades and migration tools.
- [Backup, restore and migration](advanced/README.md): shared maintenance and
  cross-installation migration procedures.
- [Helm chart reference](charts/tasmotamatter/README.md): chart values,
  storage, networking and Kubernetes prerequisites.

## Configuration

For Node.js or source-built Compose, create `.env` in the repository root from
`.env.example`. For the Docker Hub installation, use the `.env` file in your
installation directory. These settings are supported:

| Variable | Purpose | Default |
| --- | --- | --- |
| `MQTT_BROKER_URL` | MQTT broker address | `mqtt://127.0.0.1` in Compose; `mqtt://localhost` for Node.js |
| `MQTT_USERNAME`, `MQTT_PASSWORD` | Optional MQTT credentials | Empty |
| `WEB_USERNAME`, `WEB_PASSWORD` | Credentials for device editing and the pairing code | Empty; sign-in disabled |
| `WEB_HOST` | Web interface bind address | `0.0.0.0` |
| `WEB_PORT` | Web interface port | `8080` |
| `WEB_SECURE_COOKIE` | Set to `true` when the interface is accessed exclusively through HTTPS | `false` |

Set both web credentials to enable sign-in; setting only one prevents startup.
After changing `.env`, restart Node.js or recreate the Docker container using
the commands for your installation method. A container restart alone does not
reload an `--env-file`.

On each Tasmota device, enable native discovery in its console:

```text
SetOption19 0
```

Make sure the bridge and Tasmota devices connect to the same MQTT broker.

## Usage

Start the bridge using the commands for your installation method above.

### Web interface

Open `http://<bridge-host-ip>:8080` on your network, or `http://127.0.0.1:8080`
on the bridge host. The overview is public; device editing and the Matter pairing QR and manual codes require
signing in with both settings in `.env`:

```env
WEB_USERNAME=your-username
WEB_PASSWORD=your-strong-password
# WEB_HOST=0.0.0.0
# WEB_PORT=8080
# WEB_SECURE_COOKIE=true
```

After changing `.env`, restart Node.js or recreate the Docker container.
Editing is disabled when both credentials are empty; setting only one prevents startup.
The device manager and its advanced JSON editor reject a save if
the file changed since it was loaded; reload before retrying. Restart the bridge after
saving to apply device changes.

The interface listens on all IPv4 interfaces by default; restrict access with a firewall.
Set `WEB_HOST=127.0.0.1` to allow access only from the bridge host. HTTP
does **not** encrypt credentials or configuration: use a trusted network
and an HTTPS reverse proxy for remote access, and never expose the HTTP port directly to
the internet. Anyone who can reach the interface can see bridge status. Docker environment
variables are visible to users with access to the Docker daemon; protect `.env` and use a
strong unique password. When accessing the interface exclusively through HTTPS, set
`WEB_SECURE_COOKIE=true` so the session cookie is sent only over HTTPS. Use **Sign out**
on the device management page to end your session.
The initial setup code is sensitive; keep it private. To add another controller after
commissioning, follow your existing controller's sharing instructions and use any code it
provides.

#### Device management

Select **Manage devices** on the overview and sign in to open the device manager.
It brings subnet discovery, MQTT and Matter status, power controls, device settings,
and the protected Matter setup QR and manual codes together in one place. The page
and its APIs require the configured login. No preview flag is required.

Enter an explicitly chosen private IPv4 subnet between `/24` and `/30` and select
**Find devices**. The bridge sends Tasmota `Status 0` HTTP requests on port 80 to
the subnet. Scans are bounded and can be cancelled. Docker must have network access
to the devices; the supplied Linux Compose configuration uses host networking.
Devices without an accessible unauthenticated Tasmota web API may not be found.
Use **Open** to access a discovered device directly and configure its MQTT broker
and native discovery (`SetOption19 0`); the manager does not configure MQTT or
support device web passwords. The MQTT broker address must be reachable by the device.

The form previews real changes before confirmation. It checks a freshly scanned
device's MAC address and both existing names before changing `FriendlyName1` and
`DeviceName`, verifies both names afterward, and separately saves Matter
configuration with conflict detection. A scan is needed to check the device name
even when its friendly name already matches. If a step cannot be confirmed, scan
again and check both device names and the Matter configuration before retrying;
one name may have changed even if the operation failed. A scan result is valid for renaming for five minutes. Matter
changes require a manual bridge restart; changing type can replace the accessory in
controllers. MQTT availability shows the last online/offline LWT report and refreshes
automatically. Retained reports can be stale; the status is unknown when no usable
report is available or the bridge is disconnected from the broker.
The power indicator shows the first relay's reported state and can switch it on
or off, including on devices excluded from Matter. It is disabled while state
or availability is unknown; a sent command is not proof of device execution.
Matter exposure does not prove that a controller has synchronized the accessory.
The **Advanced** button opens the protected JSON editor on the device management page.
The adjacent **Backup, restore and bridge maintenance** button opens
`/maintenance`; its operations require trusted HTTPS and secure cookies.
Back up `config/devices.json` and Matter
storage before making changes.

The previous standalone JSON editor remains available at `/editor-old` after
sign-in, but is not linked from the interface.

### Pairing

1. On startup, the application displays a **QR code** and a numeric pairing code in the terminal. Both are also available on the signed-in device management page.
2. Open your Matter controller app, such as Apple Home on iOS.
3. Choose **Add Accessory** (or the equivalent option) and scan the QR code.
4. Once commissioned, the supported Tasmota devices become available as bridged Matter accessories.

On restart, the bridge first loads the retained Tasmota discovery messages from the MQTT broker
and only then goes online, so controllers do not see it without its devices. This takes a few
seconds. If the broker cannot be reached within 60 seconds, the bridge starts anyway.

### Versioning

The application version is defined in `package.json` and shown on the signed-in
device management page. To update it, run `npm version <version> --no-git-tag-version`
and commit both `package.json` and `package-lock.json`. Tag the merged release
commit as `v<version>`.

### Current device support and behavior

The bridge currently exposes **the first relay or power channel of each discovered device**. Devices appear as lights by default, but you can configure them as dimmers or outlets. Additional relay channels and energy measurements are not yet exposed.

A few Matter-specific details are worth knowing:

- Friendly names are advertised through the **Bridged Device Basic Information** cluster and are limited to 32 characters.
- The bridge is advertised as `TasmotaMatter`. Bridged accessories identify `Tasmota` as their vendor and use their Tasmota MAC address as the serial number.
- The bridge uses a Matter test vendor ID; controller compatibility may vary.
- Identify effects are intentionally unsupported. The bridge will not toggle a connected appliance simply to identify it.
- Controller apps may choose how to display names and device metadata, so the information shown can vary by ecosystem.
- When upgrading an already commissioned installation from an older version, the corrected aggregator topology may cause a controller to rediscover endpoints or require re-pairing.

## Device configuration

You can customize accessories in `config/devices.json`, either directly or through the
authenticated web interface. For direct Node.js startup, set the `DEVICES_FILE` environment
variable to use a different path. In the supplied Compose configuration, the file is mounted
from the host's `config` directory.

The bridge creates the file on first startup and **automatically adds newly discovered devices**. It does **not overwrite existing entries**, so custom names, device types, and exclusions remain in place.

The following example is also available in `devices.example.json`. Each device is identified by its MAC address:

```json
{
  "devices": {
    "AABBCCDDEEFF": { "name": "Kitchen lamp", "type": "dimmer", "exclude": false },
    "112233445566": { "name": "Desk outlet", "type": "outlet", "exclude": false },
    "778899AABBCC": { "name": "Garage relay", "type": "light", "exclude": true }
  }
}
```

| Property | Values | Default |
|-----------|--------------------------------------|--------------|
| `name` | Accessory name (first 32 characters) | Tasmota name |
| `type` | `light`, `dimmer`, `outlet` | `light` |
| `exclude` | `true` hides the device from Matter | `false` |

Restart the bridge after making changes. If the JSON file is invalid, the bridge
stops and reports the error in its logs.

Use `dimmer` only with devices that support Tasmota's `Dimmer` command. Changing an accessory's type creates a new accessory in the Matter controller, so room assignments or automations may need to be updated. Names assigned directly in a controller app may take precedence over the configured `name`.

**Docker file permissions:** The container runs as user ID 1000 and needs write access to the `config` directory. If your host user has a different ID, adjust ownership as needed (`sudo chown -R 1000:1000 config`).

## Project development and additions

TasmotaMatter builds on the idea of exposing Tasmota devices through Matter, with additional work focused on making the bridge more configurable, dependable, and practical to deploy.

The changes and additions include:

- **Persistent per-device configuration:** Added `config/devices.json` to rename devices, choose between light, dimmer, and outlet types, and exclude devices from Matter. New devices are registered automatically without overwriting existing settings.
- **Matter integration and testing:** Fixed Node.js Matter platform initialization and added command-forwarding tests.
- **Safer MQTT discovery:** Restricted native discovery handling to configuration messages and added validation of incoming discovery data.
- **Bridge topology and state handling:** Added bridged-device labels and an aggregator, with first-channel power-state synchronization that handles custom Tasmota MQTT topic prefixes and reconnections.
- **Explicit handling of unsupported behavior:** Rejected unsupported Identify effects rather than allowing them to produce startup warnings.
- **Production-oriented container deployment:** Added a non-root Docker image, Linux Compose configuration, persistent Matter storage, and deployment and update guidance.
- **Device administration:** Added authenticated subnet discovery, name verification, relay control, pairing details and a conflict-protected advanced editor.
- **Maintenance and migration:** Added encrypted backup/review/restore, persistent stopped mode and explicit rollback-copy handling.
- **Additional deployment options:** Added local Caddy HTTPS and a persistent-storage Helm chart, with guarded MicroK8s update/recovery tools.

## Current limitations and remaining gaps

- **Devices:** Only the first relay/power channel is exposed. Additional relays,
  energy measurements and unsupported device classes are not implemented.
  HTTP subnet discovery/renaming does not support password-protected Tasmota APIs.
- **Compatibility:** The bridge uses a Matter test vendor ID, not a certification
  claim. Controller behavior and endpoint rediscovery need real-device checks.
  Archive review/restore requires matching application and Matter versions;
  automatic cross-version migration is not implemented. Preserve the exact source
  revision/image as well as version numbers.
- **Recovery coverage:** The encrypted archive is not a complete host backup.
  Automated scheduled backups and a complete scripted offline recovery procedure
  for older/non-responsive installations are not provided. Keep independent
  configuration, image and proxy backups and test a recovery plan.
- **Availability:** There is no active-active or automatic failover deployment.
  MicroK8s hostpath data is node-local; a PVC is not a backup. Web health checks
  alone do not prove MQTT, Matter or controller connectivity.
- **Operations:** The Caddy profile uses the mutable `caddy:2` tag. Sites needing
  reproducible proxy rollback should record/pin a tested digest separately.
  Root-CA trust and retirement are client-side administration tasks.
  The current publishing workflow cannot update the Docker Hub description
  independently of publishing an image.

These are limitations and follow-up work, not features supplied by the current
deployment guides.

## Troubleshooting

- **No devices are discovered:**
  - Check that the MQTT broker is reachable and the bridge connects successfully.
  - Confirm that `SetOption19 0` is configured on the Tasmota devices.
  - Verify that the devices and bridge are using the same MQTT broker.
- **MQTT connection refused:** Check `MQTT_BROKER_URL` in `.env`, along with broker availability and credentials if authentication is enabled.
- **Matter pairing fails in Docker:** Verify Linux host networking, IPv6, UDP 5353/5540, host firewall rules, and connectivity between the controller and the bridge on the local network.
- **HTTPS certificate warning:** Use the configured host/IP, verify the CA
  fingerprint and import it into the client's trust store; check the clock and
  whether Caddy's CA changed. Do not bypass the warning.
- **Maintenance requires HTTPS:** Use the HTTPS URL and secure-cookie setting,
  not the direct HTTP backend. Confirm the image actually includes maintenance.
- **Another restore is refused:** Stop the bridge and deliberately roll back or
  discard its existing pre-restore copy after securing independent backups.
  Do not delete rollback files manually to bypass the safeguard.

## Sidenote: project inspiration

The initial idea was inspired by
[benfollis/tasmota_to_matter](https://github.com/benfollis/tasmota_to_matter),
which declares the ISC license in its package metadata. TasmotaMatter's
configuration, administration, maintenance and deployment additions are described
above; this project is licensed under [GPL-3.0-only](LICENSE).
