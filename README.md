# Tasmota to Matter Bridge

A Node.js bridge that exposes Tasmota devices (via MQTT) to the Matter ecosystem. This allows you to control your Tasmota-flashed devices using Apple Home, Google Home, Alexa, or any other Matter-compatible controller.

## Features
- **Auto-Discovery**: Automatically detects Tasmota devices using Native Discovery (`SetOption19 0`).
- **Matter Support**: Exposes devices as standard Matter On/Off Lights.
- **Local Control**: Runs entirely locally using MQTT.
- **State Synchronization**: Tracks the first Tasmota power channel from MQTT status and telemetry.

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
3. Stop it with `docker compose down`. The `matter-data` volume retains Matter pairing
   and endpoint data across container recreation. Do not remove the volume unless you intend
   to reset pairing.

The bridge requires UDP 5353 (mDNS) and UDP 5540 (Matter) on the host. Allow these in the
host firewall and avoid conflicting Matter services on the same port.

### Run the image without Compose

On Linux, build and start the same image with Docker's `-e` environment options:

```bash
docker build -t tasmota-matter-bridge .
docker run -d --name tasmota-matter-bridge \
  --network host --restart unless-stopped \
  -v tasmota-matter-data:/home/node/.matter \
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

### Pairing
1.  When started, the application will display a **QR Code** and a textual pairing code in the terminal.
2.  Open your Matter controller app (e.g., Apple Home on iOS).
3.  Select "Add Accessory" and scan the QR code.
4.  Your Tasmota devices should appear as lights!

The first relay of each discovered device is exposed as an on/off light; other relay channels,
dimmers and energy measurements are not yet exposed. Friendly names are advertised through
Matter's Bridged Device Basic Information cluster (limited to 32 characters). Identify effects
are not supported: the bridge will not switch an appliance on or off merely to identify it.
If upgrading an already commissioned older version, the corrected aggregator topology may cause
controllers to rediscover endpoints or require re-pairing.

### Future light/outlet selection

Automatic selection is not implemented yet: every device is currently presented as a light.
Tasmota's native discovery `rl` array distinguishes light channels (`2`) from simple relays
(`1`), but a relay can power either a lamp or an outlet, so it cannot reliably identify the
connected appliance. A future implementation could use these fields and allow an override.

## Changelog

Changes in this fork:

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
