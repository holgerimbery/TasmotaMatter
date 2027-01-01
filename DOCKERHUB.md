# TasmotaMatter

**Bring your Tasmota devices into Matter while keeping control local.**

TasmotaMatter connects MQTT-enabled Tasmota devices to Matter-compatible
controllers. It discovers devices automatically, supports lights, dimmers and
outlets, and offers a web interface for status, device settings and pairing.
The device manager can scan a private subnet, show MQTT and Matter status,
control the first relay, and edit device names, types and visibility.

## Features and image availability

- Native MQTT discovery (`SetOption19 0`), custom MQTT topic handling and
  first-channel power-state synchronization.
- Persistent per-device names, light/dimmer/outlet types and Matter exclusions.
- Public status overview; authenticated pairing QR/manual codes, device
  administration, change previews and a conflict-protected Advanced JSON editor.
- Maintenance stop/start, encrypted `.tmbackup` downloads, archive review and
  matching-version restore with explicit rollback/discard operations.
- Optional local HTTPS with Caddy; Linux Docker, source-build Compose and an
  optional persistent-storage Kubernetes Helm chart.

**These describe the current repository source, not every published tag.**
The `v0.3.0` release predates maintenance, Helm and Compose HTTPS. Check the
image's source revision and publishing run before relying on those features.
`latest` is mutable and may lag `main`; an application version alone is not
enough to identify the code. Use an available, compatible explicit tag or build
the matching source. Dimmer accessories require devices supporting Tasmota's
`Dimmer` command.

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
[Docker quickstart](https://github.com/holgerimbery/TasmotaMatter#docker-with-docker-hub).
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
volume and `config/devices.json` separately. The non-root container runs as UID
1000 and needs write access to the host's `config` directory. Protect `.env`
with `chmod 600 .env`; Docker administrators can inspect container credentials.

## Why HTTPS and Caddy?

Web backup and restore require an image that includes maintenance, web
credentials and a trusted HTTPS reverse proxy. The repository's Docker Compose
guide describes an optional Caddy setup; this `docker run` example does not
enable HTTPS.

Caddy encrypts browser traffic and proxies it to the application's loopback
HTTP listener. That protects login credentials, configuration and backup
passphrases in transit; encrypted archives alone do not protect the connection.
Maintenance mutations require HTTPS and `WEB_SECURE_COOKIE=true`.

The supplied Caddy configuration uses `tls internal`: it issues and renews
certificates for a private IP/DNS name without a public domain or public
certificate challenge. Clients must explicitly trust its local root CA.
Caddy is optional; another trusted HTTPS proxy can perform the same role.
It does not provide MQTT encryption or replace the application's login.

For the **source-built Compose** installation, set both web credentials and
`CADDY_HTTPS_HOST` to your stable host IP/DNS name in the existing `.env`, then:

```bash
docker compose -f compose.yaml -f compose.https.yaml --profile https up -d --build
```

This builds source and can recreate the bridge; it is **not** a published-image
update command. Verify storage, stop the old bridge and back up first when
changing an existing deployment. For a published-image bridge, follow the
[published-image HTTPS/update procedure](https://github.com/holgerimbery/TasmotaMatter/blob/main/advanced/docker/README.md#updating-a-published-docker-image)
instead of starting a second bridge. The override binds HTTP to `127.0.0.1`
and enables secure cookies. Restrict HTTPS access to trusted LAN clients.

### Trust the certificate

From the checkout managing the running Caddy service, export only its **public
root certificate**:

```bash
docker compose -f compose.yaml -f compose.https.yaml --profile https exec -T caddy \
  cat /data/caddy/pki/authorities/local/root.crt > tasmotamatter-caddy-root.crt &&
test -s tasmotamatter-caddy-root.crt &&
openssl x509 -in tasmotamatter-caddy-root.crt -noout -fingerprint -sha256
```

If export fails, check Caddy logs and retry; do not import an empty file.
Transfer the certificate over authenticated SSH or trusted removable media,
and compare its certificate fingerprint with the Docker host through a trusted
channel. **Never export or share the CA private key.**

| Client | Trust the verified root CA |
| --- | --- |
| Windows | Import into the current user's **Trusted Root Certification Authorities** using `certmgr.msc`. |
| macOS | Import into Keychain Access and set the certificate's SSL trust to **Always Trust**. |
| iPhone/iPad | Install the certificate profile, then enable full trust under **Settings → General → About → Certificate Trust Settings**. |
| Android | Use **Encryption & credentials → Install a certificate → CA certificate**; menus and application trust vary. |
| Debian/Ubuntu | Copy the `.crt` to `/usr/local/share/ca-certificates/` and run `sudo update-ca-certificates`. |
| Firefox | If OS trust is not recognized, import under **Privacy & Security → Certificates → Authorities** for identifying websites. |

Restart the browser and open `https://YOUR_CONFIGURED_HOST:8443` (or the
configured port), matching `CADDY_HTTPS_HOST` exactly. It must load without a
certificate warning. Do not bypass warnings for maintenance. See the
[full certificate-trust guide](https://github.com/holgerimbery/TasmotaMatter/blob/main/advanced/docker/README.md#trust-caddys-certificate)
for fingerprint checks and troubleshooting.

Caddy's `tasmotamatter-caddy-data` volume contains the CA private key.
Protect and back it up separately; replacing it creates a new CA that clients
must trust again. Never use `docker compose down -v` for routine updates:
it can remove both Matter state and Caddy's identity. Remove client trust when
retiring or replacing a compromised CA.

## Backup, updates and migration

From the device manager, use the button beside **Advanced** to open maintenance:
stop the bridge, download an archive with a 12–128 character passphrase, and
review the downloaded archive before an update. Keep archive and passphrase
separately, independently of the host. Maintenance survives restarts.

Restore on the same application/Matter versions and preserve the exact source
revision or image. A restore leaves the bridge stopped and retains an
unencrypted previous-state copy; deliberately roll back or discard it before
another restore. Keep any other instance with the same Matter identity stopped.
Archives are limited to 16 MiB and cover the Matter namespace and device
configuration, **not** `.env`, credentials, broker retained messages, proxy
certificates or Helm values. Back those up separately.

Follow the complete
[published-image update guide](https://github.com/holgerimbery/TasmotaMatter/blob/main/advanced/docker/README.md#updating-a-published-docker-image)
or the
[source-build update/recovery guide](https://github.com/holgerimbery/TasmotaMatter/blob/main/advanced/docker/README.md).
Retain the previous image and independently verified data backups.
[Helm deployment](https://github.com/holgerimbery/TasmotaMatter/blob/main/charts/tasmotamatter/README.md)
and [MicroK8s tools](https://github.com/holgerimbery/TasmotaMatter/blob/main/advanced/kubernetes/README.md)
are optional; a PVC is not a backup, and Helm rollback does not restore its data.

## Limitations

The bridge uses a Matter test vendor ID; controller compatibility may vary.
It exposes the first relay or power channel of each discovered device.
Additional relays and energy measurements are not exposed. Subnet discovery
does not support password-protected Tasmota HTTP APIs. Automated cross-version
archive migration, scheduled backups and active-active failover are not supplied.
See the [current limitations](https://github.com/holgerimbery/TasmotaMatter#current-limitations-and-remaining-gaps).
