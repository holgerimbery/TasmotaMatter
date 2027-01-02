import { connect, Socket } from 'node:net';

// Raspberry Pi image management. Only instantiated when PI_IMAGE=true; every
// host operation goes through a root helper on a unix socket, never directly.
export const PI_IMAGE_SOCKET_DEFAULT = '/run/tasmotamatter/helper.sock';
const REQUEST_TIMEOUT = 30000;

export interface PiImageHost {
    request(command: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export interface PiImageManagement {
    state(): Promise<Record<string, unknown>>;
    ssh(input: { action: string; password?: string }): Promise<Record<string, unknown>>;
    brokerAuth(enabled: boolean): Promise<Record<string, unknown>>;
    mqtt(input: { useBundled: boolean; url?: string; username?: string; password?: string | null }): Promise<Record<string, unknown>>;
    restart(service: string): Promise<Record<string, unknown>>;
    update(check: boolean): Promise<Record<string, unknown>>;
    setImage(image: string): Promise<Record<string, unknown>>;
    autoUpdate(enabled: boolean): Promise<Record<string, unknown>>;
    health(): Promise<Record<string, unknown>>;
    apt(check: boolean): Promise<Record<string, unknown>>;
    containers(): Promise<Record<string, unknown>>;
    containerAction(operation: string, service: string): Promise<Record<string, unknown>>;
    logs(service: string): Promise<Record<string, unknown>>;
}

export function connectPiImageHost(socketPath = process.env.PI_IMAGE_HELPER_SOCKET || PI_IMAGE_SOCKET_DEFAULT): PiImageHost {
    return {
        request(command) {
            return new Promise((resolve, reject) => {
                let socket: Socket;
                try {
                    socket = connect(socketPath);
                } catch (error) {
                    reject(new Error(`Pi helper is unavailable: ${(error as Error).message}`));
                    return;
                }
                let buffer = '';
                let settled = false;
                const finish = (error: Error | null, response?: Record<string, unknown>) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    socket.destroy();
                    if (error) reject(error); else resolve(response!);
                };
                const timer = setTimeout(() => finish(new Error('The Pi helper did not respond in time.')), REQUEST_TIMEOUT);
                socket.on('error', error => finish(new Error(`The Pi helper is unavailable: ${error.message}`)));
                socket.on('data', chunk => {
                    buffer += chunk.toString();
                    const newline = buffer.indexOf('\n');
                    if (newline === -1) return;
                    let response: unknown;
                    try {
                        response = JSON.parse(buffer.slice(0, newline));
                    } catch {
                        finish(new Error('The Pi helper returned an invalid response.'));
                        return;
                    }
                    if (response && typeof response === 'object' && (response as { ok?: unknown }).ok === true) {
                        finish(null, response as Record<string, unknown>);
                    } else {
                        const message = response && typeof (response as { error?: unknown }).error === 'string'
                            ? (response as { error: string }).error : 'The Pi helper rejected the request.';
                        finish(new Error(message));
                    }
                });
                socket.write(JSON.stringify(command) + '\n');
            });
        },
    };
}

const bundledBrokerUrl = 'mqtt://127.0.0.1';

export function createPiImageManagement(host: PiImageHost = connectPiImageHost()): PiImageManagement {
    return {
        async state() {
            const helper = await host.request({ cmd: 'status' });
            const configuredUrl = process.env.MQTT_BROKER_URL || bundledBrokerUrl;
            return {
                ...helper,
                appVersion: undefined, // filled in by the web layer
                mqtt: {
                    useBundled: configuredUrl === bundledBrokerUrl,
                    url: configuredUrl,
                    username: process.env.MQTT_USERNAME || '',
                    passwordConfigured: !!process.env.MQTT_PASSWORD,
                },
            };
        },
        ssh(input) {
            return input.action === 'set-password'
                ? host.request({ cmd: 'ssh', action: 'set-password', password: input.password })
                : host.request({ cmd: 'ssh', action: input.action });
        },
        brokerAuth(enabled) {
            return host.request({ cmd: 'broker', action: enabled ? 'auth-on' : 'auth-off' });
        },
        async mqtt(input) {
            const url = input.useBundled ? bundledBrokerUrl : input.url!;
            await host.request({ cmd: 'env', key: 'MQTT_BROKER_URL', value: url });
            const username = input.useBundled ? 'admin' : (input.username ?? '');
            await host.request({ cmd: 'env', key: 'MQTT_USERNAME', value: username });
            // A password of null keeps the stored one; undefined is not sent.
            if (typeof input.password === 'string') {
                await host.request({ cmd: 'env', key: 'MQTT_PASSWORD', value: input.password });
            }
            return host.request({ cmd: 'compose', action: 'up' });
        },
        restart(service) {
            return host.request({ cmd: 'restart', service });
        },
        update(check) {
            return host.request({ cmd: check ? 'check-update' : 'update' });
        },
        setImage(image) {
            return host.request({ cmd: 'env', key: 'TASMOTAMATTER_IMAGE', value: image })
                .then(() => host.request({ cmd: 'compose', action: 'up' }));
        },
        autoUpdate(enabled) {
            return host.request({ cmd: 'autoupdate', action: enabled ? 'enable' : 'disable' });
        },
        health() {
            return host.request({ cmd: 'health' });
        },
        apt(check) {
            return host.request({ cmd: 'apt', action: check ? 'check' : 'update' });
        },
        containers() {
            return host.request({ cmd: 'container', action: 'list' });
        },
        containerAction(operation, service) {
            return host.request({ cmd: 'container', action: operation, service });
        },
        logs(service) {
            return host.request({ cmd: 'logs', service });
        },
    };
}