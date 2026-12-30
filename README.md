# TasmotaMatter

inspired by https://github.com/benfollis/tasmota_to_matter

A Node.js bridge that exposes Tasmota devices (via MQTT) to the Matter ecosystem. This allows you to control your Tasmota-flashed devices using Apple Home, Google Home, Alexa, or any other Matter-compatible controller.

## Features
- **Auto-Discovery**: Automatically detects Tasmota devices using Native Discovery (`SetOption19 0`).
- **Matter Support**: Exposes devices as Matter lights, dimmable lights or outlets.
- **Local Control**: Runs entirely locally using MQTT.
- **State Synchronization**: Tracks the first Tasmota power channel from MQTT status and telemetry.
- **Web interface**: View bridge status and edit device configuration with authentication.

## Prerequisites
- **Node.js**: Version 18 or higher (v20 recommended).
- **MQTT Broker**: A running MQTT broker (e.g., Mosquitto).
- **Tasmota Devices**: Flashed with Tasmota 9.2+ and configured for MQTT.

## Docker (Linux)

Docker Engine and Docker Compose are required. The bridge uses host networking for Matter's
mDNS discovery and IPv6; ordinary Docker port mappings do not provide equivalent multicast
discovery. Run it on a Linux host on the same network as the Matter controller. Docker Desktop
on Windows/macOS does not provide equivalent LAN multicast with host networking, so use a Linux
host or run the Node.js application directly on Windows/macOS.

1. Copy the repository and create a `.env` file:
   ```env
   MQTT_BROKER_URL=mqtt://192.168.1.10
   # MQTT_USERNAME=user
   # MQTT_PASSWORD=pass
   ```
   Use the broker's address reachable from the Docker host. The default is
   `mqtt://127.0.0.1`, which refers to the host when using host networking.
2. Start the bridge and view the pairing code:
   ```bash
   docker compose up -d --build
   docker compose logs -f bridge
   ```
3. Stop it with `docker compose down`. See [Updating and persistent data](#updating-and-persistent-data)
   before updating or removing data.

The bridge requires UDP 5353 (mDNS) and UDP 5540 (Matter) on the host. Allow these in the
host firewall and avoid conflicting Matter services on the same port.

### Updating and persistent data

From the repository directory, check your branch and local changes, then pull and rebuild:

```bash
cd ~/tasmota_to_matter
git status
git pull --ff-only && docker compose up -d --build
docker compose logs -f bridge
```

`git pull` updates the current branch from its configured upstream. If it fails, resolve any
local changes or branch divergence before rebuilding. Compose recreates the container when
needed; stopping it first is not necessary.

Matter pairing and endpoint data are stored in the `matter-data` named Docker volume, while
`config/devices.json` is stored in the host's `config` directory. Both survive a normal
rebuild, restart, or `docker compose down`. Keep the same Compose project name so Compose
uses the same volume; otherwise the bridge may appear unpaired. The device file is ignored
by Git, so back it up separately.

**Do not use `docker compose down -v`** unless you intend to delete the Matter volume and
reset pairing. Deleting the host `config` directory also deletes the device file. Back up
both the volume and device file separately; store backups securely because Matter data
contains sensitive pairing information.

### Run the image without Compose

On Linux, build and start the same image with Docker's `-e` environment options:

```bash
docker build -t tasmota-matter-bridge .
docker run -d --name tasmota-matter-bridge \
  --network host --restart unless-stopped \
  -v tasmota-matter-data:/home/node/.matter \
  -v "$PWD/config:/app/config" \
  -e MQTT_BROKER_URL=mqtt://192.168.1.10 \
  -e MQTT_USERNAME -e MQTT_PASSWORD \
  tasmota-matter-bridge
docker logs -f tasmota-matter-bridge
```

Replace the broker address; export `MQTT_USERNAME` and `MQTT_PASSWORD` in the shell if
authentication is required, or omit both `-e` options. Docker environment variables are
visible to users with access to the Docker daemon. Preserve the named volume when updating
or recreating the container.

## Node.js installation

1.  **Clone/Download** the repository.
2.  **Setup Node.js**:
    Install Node.js v18 or newer directly using your operating system's package manager or installer. You do not need NVM or a Node version manager.

3.  **Install Dependencies**:
    ```bash
    npm install
    ```

## Configuration

1.  **Environment Variables**:
    Create a `.env` file in the root directory (optional if using defaults):
    ```env
    # Default: mqtt://localhost
    MQTT_BROKER_URL=mqtt://192.168.1.10
    
    # Optional credentials
    # MQTT_USERNAME=user
    # MQTT_PASSWORD=pass
    ```

2.  **Tasmota Configuration**:
    Ensure your Tasmota devices have **Native Discovery** enabled. Run this command in the Tasmota Console:
    ```
    SetOption19 0
    ```

## Usage

Start the bridge:
```bash
npm start
```

### Web interface

Open `http://127.0.0.1:8080` on the bridge host. The overview is public; device
editing requires both settings in `.env`:

```env
WEB_USERNAME=your-username
WEB_PASSWORD=your-strong-password
# WEB_HOST=127.0.0.1
# WEB_PORT=8080
```

Recreate the container (`docker compose up -d`) after changing `.env`. Without both
credentials, editing is disabled. The editor validates the JSON and rejects a save if
the file changed since it was loaded; reload before retrying. Restart the bridge after
saving (`docker compose restart bridge`) to apply device changes.

The interface listens only on the host's loopback address by default. To access it from
another device, set `WEB_HOST=0.0.0.0` and restrict access with a firewall. HTTP Basic
authentication does **not** encrypt credentials or configuration: use a trusted network
and an HTTPS reverse proxy for remote access, and never expose the HTTP port directly to
the internet. Anyone who can reach the interface can see bridge status. Docker environment
variables are visible to users with access to the Docker daemon; protect `.env` and use a
strong unique password.

### Pairing
1.  When started, the application will display a **QR Code** and a textual pairing code in the terminal.
2.  Open your Matter controller app (e.g., Apple Home on iOS).
3.  Select "Add Accessory" and scan the QR code.
4.  Your Tasmota devices should appear with their configured types!

The first relay of each discovered device is exposed (as a light by default, see
[Device configuration](#device-configuration)); other relay channels and energy measurements
are not yet exposed. Friendly names are advertised through
Matter's Bridged Device Basic Information cluster (limited to 32 characters). Identify effects
are not supported: the bridge will not switch an appliance on or off merely to identify it.
The bridge is advertised as `TasmotaMatter`; bridged devices advertise `Tasmota` as their
vendor and their Tasmota MAC address as their serial number. Controller apps may display
different names or omit these details.
If upgrading an already commissioned older version, the corrected aggregator topology may cause
controllers to rediscover endpoints or require re-pairing.

## Device configuration

Change an accessory's name or type, or hide it, in `config/devices.json` (override the path
with the `DEVICES_FILE` environment variable). The file is created on first start and every
newly discovered device is **added automatically**. Existing entries are **never changed** by
the bridge, so your edits and exclusions are kept.

Sample (also in [`devices.example.json`](devices.example.json)); keys are the device MAC
addresses:

```json
{
  "devices": {
    "AABBCCDDEEFF": { "name": "Kitchen lamp", "type": "dimmer", "exclude": false },
    "112233445566": { "name": "Desk outlet", "type": "outlet", "exclude": false },
    "778899AABBCC": { "name": "Garage relay", "type": "light", "exclude": true }
  }
}
```

| Property  | Values                               | Default      |
|-----------|--------------------------------------|--------------|
| `name`    | Accessory name (first 32 characters) | Tasmota name |
| `type`    | `light`, `dimmer`, `outlet`          | `light`      |
| `exclude` | `true` hides the device from Matter  | `false`      |

Restart after editing (`docker compose restart bridge`, or restart `npm start`). An invalid
file stops the bridge with an error in the logs. Use `dimmer` only for devices that support
Tasmota's `Dimmer` command. Changing the type creates a new accessory in your controller, so
you may need to reassign rooms and automations; a name set in the controller app may take
precedence over `name`.

With Docker, the container runs as user ID 1000, which needs write access to the `config`
directory (`sudo chown -R 1000:1000 config` if your user has a different ID).

## Changelog

Changes in this fork:

- Added `config/devices.json` to rename, exclude and set the type (light, dimmer, outlet) of
  devices; new devices are appended automatically.

- Fixed Matter's Node.js platform initialization and added command-forwarding tests.
- Filtered native MQTT discovery to configuration messages and validate their contents.
- Added Matter bridged-device labels and an aggregator; synchronize first-channel MQTT power
  state, including custom Tasmota topic prefixes and reconnects.
- Explicitly reject unsupported Identify effects rather than producing startup warnings.
- Added a non-root Docker image, Linux Compose setup, persistent Matter storage and Docker usage
  instructions.

## Troubleshooting
- **No Devices Found**: 
  - Check your MQTT connection.
  - Verify `SetOption19 0` is set on your devices.
  - Ensure the bridge is connected to the same MQTT broker as your devices.
- **Connection Refused**: Check the `MQTT_BROKER_URL` in your `.env` file.
- **Matter pairing fails in Docker**: Check Linux host networking, IPv6, UDP 5353/5540,
  firewall settings and that the controller is on the same LAN.
