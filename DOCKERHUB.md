# TasmotaMatter

**Bring your Tasmota devices into Matter while keeping control local.**

TasmotaMatter connects MQTT-enabled Tasmota devices to Matter-compatible
controllers. It discovers devices automatically, supports lights, dimmers and
outlets, and offers a web interface for status, device settings and pairing.
The device manager can scan a private subnet, show MQTT and Matter status,
control the first relay, and edit device names, types and visibility.

- **Repository and documentation:** https://github.com/holgerimbery/TasmotaMatter
- **Project website:** https://holgerimbery.github.io/TasmotaMatter/
- **Author:** [Holger Imbery / instruo365.de](https://instruo365.de/)
- **Tasmota documentation:** https://tasmota.github.io/docs/
- **Tasmota creator:** [Theo Arends](https://github.com/arendst) and contributors
- **License:** [GPL-3.0-only](https://github.com/holgerimbery/TasmotaMatter/blob/main/LICENSE)

## Get started

The image supports Linux AMD64 and ARM64. You'll need Docker Engine, an MQTT
broker, Tasmota devices and a Matter controller on the same network. Linux host
networking, IPv6 and mDNS are required for Matter discovery.

Create a working directory and `.env` file as described in the
[Docker quickstart](https://github.com/holgerimbery/TasmotaMatter#quickstart-with-docker-hub).
From that directory, run:

```bash
docker pull holgerimbery/tasmotamatter:latest
docker run -d --name tasmotamatter \
  --network host --restart unless-stopped \
  -v tasmotamatter:/home/node/.matter \
  -v "$PWD/config:/app/config" \
  --env-file .env \
  holgerimbery/tasmotamatter:latest
```

Open `http://<bridge-host-ip>:8080` and sign in to configure devices or view
the pairing QR code. Set `SetOption19 0` on Tasmota devices for native MQTT
discovery.

The named `tasmotamatter` volume preserves Matter pairing across container
replacements; do not delete it unless you intend to reset pairing. Back up the
volume and `config/devices.json` separately.

Web backup and restore require an image that includes maintenance, web
credentials and a trusted HTTPS reverse proxy. The repository's Docker Compose
guide describes an optional Caddy setup; this `docker run` example does not
enable HTTPS.

The bridge uses a Matter test vendor ID; controller compatibility may vary.
It exposes the first relay or power channel of each discovered device.
