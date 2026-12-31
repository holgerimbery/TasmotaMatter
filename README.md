# TasmotaMatter

**Bring your Tasmota ESP8266 devices into Matter without giving up local control.**

![Mainscreen](main.png)
![config part 1](config1.png)
![config part 2](config2.png)


TasmotaMatter is a Node.js bridge that connects MQTT-enabled Tasmota devices to the Matter ecosystem. It makes supported devices available to Apple Home, Google Home, Alexa, and other Matter-compatible controllers, while keeping communication on your local network.

The project was inspired by [benfollis/tasmota_to_matter](https://github.com/benfollis/tasmota_to_matter), but has since been extended with device-level configuration, improved MQTT discovery and state handling, Matter bridge refinements, tests, and a Docker deployment option with persistent storage. These additions are described below.

TasmotaMatter works with [Tasmota](https://tasmota.github.io/docs/), created by
[Theo Arends](https://github.com/arendst) and contributors.

Visit the [TasmotaMatter website](https://holgerimbery.github.io/TasmotaMatter/) for an
overview, or jump to [Docker setup](#docker-linux), [configuration](#configuration),
[the web interface](#web-interface), or [device configuration](#device-configuration).

## License

This program is licensed under [GPL-3.0-only](LICENSE). The original
[tasmota_to_matter](https://github.com/benfollis/tasmota_to_matter) project declares
the ISC license in its package metadata.

## Features

- **Automatic device discovery:** Finds Tasmota devices through native MQTT discovery (`SetOption19 0`) without requiring a manually maintained device list.
- **Configurable Matter accessories:** Exposes supported devices as lights, dimmable lights, or outlets. Rename devices, change their accessory type, or exclude them from Matter through a persistent JSON configuration file.
- **Local operation:** Uses MQTT for communication with Tasmota devices and does not depend on a cloud service for bridge operation.
- **Reliable state synchronization:** Keeps the first Tasmota power channel in sync using MQTT status and telemetry, including support for custom topic prefixes and reconnects.
- **Matter bridge metadata:** Advertises bridged-device names and identifiers through the appropriate Matter clusters and uses an aggregator topology.
- **Docker support:** Includes a non-root container, Linux Docker Compose configuration, and persistent storage for Matter commissioning data.
- **Command-forwarding tests:** Includes tests covering the forwarding of Matter commands to Tasmota.
- **Web interface:** Displays bridge status and offers authenticated device configuration editing.

## Prerequisites

- **Node.js:** Version 18 or later; version 20 is recommended for direct installation.
- **MQTT broker:** An accessible MQTT broker, such as Mosquitto.
- **Tasmota devices:** Devices running Tasmota 9.2 or later, configured to connect to the MQTT broker.
- **Matter controller:** A compatible controller or ecosystem for commissioning and managing the accessories.

## Docker (Linux)

Docker is the recommended deployment option for a dedicated Linux host. Docker Engine is required; the Compose setup also requires Docker Compose.

Matter relies on mDNS discovery and IPv6 connectivity. For this reason, the container uses **host networking** rather than conventional port mappings, which do not provide equivalent multicast discovery. Run the bridge on a Linux host connected to the same network as your Matter controller.

Docker Desktop on Windows or macOS does not offer equivalent LAN multicast behavior through host networking. On those systems, use a Linux host for Docker deployment or run the Node.js application directly.

### Quickstart with Docker Hub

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

The `tasmotamatter` volume retains Matter commissioning and endpoint data when
the container is stopped, removed, or replaced. Keep it when updating; removing
the volume resets pairing. Device configuration remains in `config/devices.json`
on the host. Back up both separately. The volume is shared with the Compose
setup below: stop the existing container before switching deployment methods.
Do not run two instances using the same volume or Matter port.

To update, pull the desired version, stop and remove only the container, then
repeat `docker run` with that version and the same volume and config directory.
The mutable `latest` tag is also available.

### Build with Docker Compose

1. Copy the repository and create a `.env` file from the example if you do not already have one:
   ```bash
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

### Updating and persistent data

From the repository directory, check the active branch and any local changes before pulling the latest version and rebuilding:

Before starting, ensure the configured `tasmotamatter` volume contains your existing
Matter pairing data; an empty volume will make the bridge appear unpaired.

```bash
cd ~/tasmota_to_matter
git status
git pull --ff-only && docker compose up -d --build
docker compose logs -f tasmotamatter
```

`git pull` updates the current branch from its configured upstream. If it fails, resolve local changes or branch divergence before rebuilding. Docker Compose recreates the container when necessary.

Two locations hold data that should survive updates:

- **Matter commissioning and endpoint data:** Stored in the `tasmotamatter` named Docker volume.
- **Device configuration:** Stored in `config/devices.json` in the host's `config` directory.

Both persist across normal rebuilds, restarts, and `docker compose down`. The volume has
a fixed name independent of the Compose project name. Because `config/devices.json` is
ignored by Git, back it up separately.

**Do not use `docker compose down -v` unless you deliberately want to remove the Matter volume and reset pairing.** Deleting the host `config` directory also removes the device configuration file. Back up both locations separately and protect the backups: Matter storage contains sensitive commissioning information.

### Run the image without Compose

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

### Publishing to Docker Hub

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

## Node.js installation

If you prefer to run the bridge without Docker:

1. **Clone or download** this repository.
2. **Install Node.js:** Use your operating system's package manager or the official installer to install Node.js 18 or later. A version manager such as NVM is not required.
3. **Install dependencies** from the repository directory:
    ```bash
    npm install
    ```

## Configuration

Create a `.env` file in the repository root using `.env.example` as a starting point.
Docker Compose and direct Node.js startup both read these settings:

| Variable | Purpose | Default |
| --- | --- | --- |
| `MQTT_BROKER_URL` | MQTT broker address | `mqtt://127.0.0.1` in Compose; `mqtt://localhost` for Node.js |
| `MQTT_USERNAME`, `MQTT_PASSWORD` | Optional MQTT credentials | Empty |
| `WEB_USERNAME`, `WEB_PASSWORD` | Credentials for device editing and the pairing code | Empty; sign-in disabled |
| `WEB_HOST` | Web interface bind address | `0.0.0.0` |
| `WEB_PORT` | Web interface port | `8080` |
| `WEB_SECURE_COOKIE` | Set to `true` when the interface is accessed exclusively through HTTPS | `false` |

Set both web credentials to enable sign-in; setting only one prevents startup. After changing
`.env`, recreate the container with `docker compose up -d`, or restart Node.js.

On each Tasmota device, enable native discovery in its console:

```text
SetOption19 0
```

Make sure the bridge and Tasmota devices connect to the same MQTT broker.

## Usage

Start the bridge:
```bash
npm start
```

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

Recreate the container (`docker compose up -d`) after changing `.env`. Editing is
disabled when both credentials are empty; setting only one prevents startup.
The editor validates the JSON and rejects a save if
the file changed since it was loaded; reload before retrying. Restart the bridge after
saving (`docker compose restart tasmotamatter`) to apply device changes.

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

#### Experimental device admin

The unlinked test page is disabled by default. To enable it, set
`WEB_ADMIN_PREVIEW=true` alongside `WEB_USERNAME` and `WEB_PASSWORD` in `.env`
and restart the bridge (recreate the container when using Compose). Sign in at
`/login`, then navigate directly to `/admin-preview`. Remove the flag and restart
to disable the page. Do not expose the HTTP interface to the internet; use a trusted
network or an HTTPS reverse proxy. The page and its APIs require the existing login.
The protected Matter setup QR and manual codes are also shown on this page.

Enter an explicitly chosen private IPv4 subnet between `/24` and `/30` and select
**Find devices**. The bridge sends Tasmota `Status 0` HTTP requests on port 80 to
the subnet. Scans are bounded and can be cancelled. Docker must have network access
to the devices; the supplied Linux Compose configuration uses host networking.
Devices without an accessible unauthenticated Tasmota web API may not be found.
Use **Open** to access a discovered device directly and configure its MQTT broker
and native discovery (`SetOption19 0`); this preview does not configure MQTT or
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
The **Advanced** button opens the protected JSON editor on the preview page.
Back up `config/devices.json` and Matter
storage before testing.

This preview is an early step toward a simple, integrated Tasmota administration
experience. Future possibilities include guided MQTT onboarding, support for
password-protected devices, clearer live connectivity and device health, and
additional maintenance tools. These are ideas for future development, not
features available in this preview or a committed release schedule.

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

Restart the bridge after making changes (`docker compose restart tasmotamatter`, or restart `npm start`). If the JSON file is invalid, the bridge stops and reports the error in its logs.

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

These are functional changes to the bridge, not simply packaging or documentation changes to the original project.

## Troubleshooting

- **No devices are discovered:**
  - Check that the MQTT broker is reachable and the bridge connects successfully.
  - Confirm that `SetOption19 0` is configured on the Tasmota devices.
  - Verify that the devices and bridge are using the same MQTT broker.
- **MQTT connection refused:** Check `MQTT_BROKER_URL` in `.env`, along with broker availability and credentials if authentication is enabled.
- **Matter pairing fails in Docker:** Verify Linux host networking, IPv6, UDP 5353/5540, host firewall rules, and connectivity between the controller and the bridge on the local network.
