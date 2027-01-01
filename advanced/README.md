# Backup, restore and migration

The maintenance page works with compatible Node.js, Docker and Kubernetes
installations. Configure web credentials and an HTTPS reverse proxy, set
`WEB_SECURE_COOKIE=true` (Helm: `web.secureCookie: true`), sign in over HTTPS,
then select **Backup, restore and bridge maintenance** in device administration.
The application itself serves HTTP; do not expose that backend to untrusted
networks. Earlier releases without maintenance cannot use this procedure.

## Back up through the web page

1. Select **Stop bridge** and wait until maintenance mode is shown. MQTT and
   Matter stop; the web page remains available. Maintenance survives restarts.
2. Enter a 12-128 character passphrase and select **Download backup**. Save the
   `.tmbackup` file in a secure location independent of the host or cluster.
   Keep the passphrase separately and securely; it cannot be recovered.
   Select that downloaded file, re-enter the passphrase and choose **Review
   archive** to authenticate it and check its metadata before updating.
   This is not a full recovery test; periodically test restoration on an
   isolated, stopped installation without running a duplicate Matter identity.
3. If continuing on this instance, select **Start bridge** and verify its
   controller and devices. For migration, keep the source stopped instead.

## Restore through the web page

1. Use a target running the **same application and Matter library versions** as
   the backup. Sign in over HTTPS, select **Stop bridge**, and wait for it to
   stop. Restore replaces this target's Matter identity and device settings.
2. Select the `.tmbackup` file, enter its passphrase, and select **Review
   archive**. Check the displayed version and details. The passphrase field is
   cleared after each operation.
3. Re-enter the passphrase, select **Upload and restore**, and confirm. If it
   fails, leave the bridge stopped and resolve the error before continuing.
   Ensure no other instance with the restored identity is running, then select
   **Start bridge** and verify MQTT, the controller and devices.
4. The target retains an **unencrypted** pre-restore rollback copy. Once the
   restored bridge is verified and independent backups are safe, stop it and
   choose **Discard rollback copy**, then start it again. To undo the restore
   instead, stop it and choose **Roll back previous restore**. Another restore
   is refused until the existing rollback copy is resolved.

Archives contain the `tasmota-bridge` Matter namespace and active `DEVICES_FILE`,
not the entire volume or PVC. They exclude `.env`, MQTT/web credentials, broker
retained messages, other configuration files, proxy certificates, Helm values
and custom Matter environment configuration. Back those up or configure them
separately. Archives are limited to 16 MiB; no automatic migration between
application or Matter library versions is supported.

## Migrate between installation methods

For example, to move from Docker or Node.js to MicroK8s, or in the opposite
direction:

```mermaid
flowchart LR
    A["Source bridge: stop and back up"] --> B["Independent encrypted archive"]
    B --> C["Target: stop, review and restore"]
    C --> D["Start target and verify"]
    D --> E["Keep source stopped until retired or recovered"]
```

1. On the source maintenance page, stop the bridge and download an encrypted
   archive as described above. Take an additional independent offline backup of
   the stopped source's Matter storage and device configuration. Keep the source
   stopped, including across host or container restarts. If the target shares
   the host, stop the source application or container after the backup as well,
   so its web listener does not conflict with the target.
2. Configure the target's MQTT, credentials, network, HTTPS and persistent
   storage separately, using the same application and Matter library versions.
   Do not commission the target as a new bridge.
3. On the target maintenance page, stop its bridge, review and restore the
   archive, and start the target. Never run both instances with the same identity.
4. Verify MQTT, device settings and controller connectivity. The identity
   should be preserved, but rediscovery depends on IPv6 and mDNS. Once verified,
   handle the target's rollback copy as described above. Keep the source stopped
   until you deliberately retire it or perform a carefully planned recovery.

