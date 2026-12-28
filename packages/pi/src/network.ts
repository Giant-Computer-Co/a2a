import { createSocket } from "node:dgram";
import { readFileSync, statSync } from "node:fs";
import { BlockList, isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";

export function readPrivateFile(path: string): string {
	let value: string;
	try {
		const info = statSync(path);
		if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error("Not private");
		value = readFileSync(path, "utf8").trim();
	} catch {
		throw new Error(`Missing or non-private credential file: ${path} (requires chmod 600)`);
	}
	if (!value) throw new Error(`Empty credential file: ${path}`);
	return value;
}

function origin(value: string | undefined, key: string): string {
	const error = new Error(`${key} requires a bare HTTPS DNS origin`);
	if (!value || !URL.canParse(value)) throw error;
	const url = new URL(value);
	if (
		url.protocol !== "https:" ||
		![url.origin, `${url.origin}/`].includes(value) ||
		!url.hostname.includes(".") ||
		!/[a-z]$/.test(url.hostname) ||
		url.hostname.endsWith(".localhost") ||
		url.hostname.length > 253 ||
		url.hostname.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
	)
		throw error;
	return url.origin;
}

// Ask the kernel for the source address it would use. UDP connect sends no payload.
async function registryRoute(registry: string) {
	const url = new URL(registry);
	const socket = createSocket("udp4");
	try {
		await new Promise<void>((resolve, reject) => {
			socket.once("error", reject);
			socket.connect(Number(url.port || 443), url.hostname, resolve);
		});
		const host = socket.address().address;
		const link = Object.values(networkInterfaces())
			.flat()
			.find((i) => i && !i.internal && i.address === host);
		return { host, peer: socket.remoteAddress().address, cidr: link?.cidr };
	} finally {
		socket.close();
	}
}

const privateLan = new BlockList();
privateLan.addSubnet("10.0.0.0", 8);
privateLan.addSubnet("172.16.0.0", 12);
privateLan.addSubnet("192.168.0.0", 16);

/** Prefer a direct private LAN callback. A routed proxy remains an explicit override. */
export async function registrationNetwork(env: NodeJS.ProcessEnv = process.env, route = registryRoute) {
	if (env.A2A_LOCAL_DOCKER !== undefined || env.A2A_PI_ORIGIN !== undefined || env.A2A_PI_PORT !== undefined)
		return sessionNetwork(env);
	const gatewayUrl = consumerOrigin(env);
	const registryUrl = origin(env.A2A_REGISTRY_ORIGIN, "A2A_REGISTRY_ORIGIN");
	const { host, peer, cidr } = await route(registryUrl);
	const link = new BlockList();
	if (cidr && cidr.split("/")[0] === host && isIPv4(host)) link.addSubnet(host, Number(cidr.split("/")[1]));
	if (!privateLan.check(host) || !privateLan.check(peer) || !link.check(peer))
		throw new Error("No direct private LAN route to registry; check NAT or configure an HTTPS callback");
	return { gatewayUrl, registryUrl, listener: { host, port: 0, advertisedOrigin: undefined } };
}

/** Reading tools needs neither an inbound route nor an administrative credential. */
export function consumerOrigin(env: NodeJS.ProcessEnv = process.env): string {
	if (env.A2A_LOCAL_DOCKER !== undefined) return sessionNetwork(env).gatewayUrl;
	return origin(env.A2A_GATEWAY_ORIGIN, "A2A_GATEWAY_ORIGIN");
}

/** Only resolved at explicit join. Each session needs a distinct approved route. */
export function sessionNetwork(env: NodeJS.ProcessEnv = process.env) {
	if (env.A2A_LOCAL_DOCKER !== undefined) {
		if (
			env.A2A_LOCAL_DOCKER !== "1" ||
			[env.A2A_GATEWAY_ORIGIN, env.A2A_REGISTRY_ORIGIN, env.A2A_PI_ORIGIN].some((v) => v !== undefined)
		)
			throw new Error("Local Docker mode requires A2A_LOCAL_DOCKER=1 and no origin overrides");
		// Port 0 lets the OS allocate a separate loopback port for each session.
		const port = Number(env.A2A_PI_PORT ?? 0);
		if (
			env.A2A_PI_PORT !== undefined &&
			(!Number.isInteger(port) || String(port) !== env.A2A_PI_PORT || port < 1024 || port > 65535)
		)
			throw new Error("Omit A2A_PI_PORT or supply a dedicated port (1024–65535)");
		const gatewayUrl = "http://127.0.0.1:4000";
		return { gatewayUrl, registryUrl: gatewayUrl, listener: { host: "127.0.0.1", port, localDocker: true } };
	}
	const gatewayUrl = consumerOrigin(env);
	const registryUrl = origin(env.A2A_REGISTRY_ORIGIN, "A2A_REGISTRY_ORIGIN");
	const advertisedOrigin = origin(env.A2A_PI_ORIGIN, "A2A_PI_ORIGIN");
	const port = Number(env.A2A_PI_PORT);
	if (!Number.isInteger(port) || String(port) !== env.A2A_PI_PORT || port < 1024 || port > 65535)
		throw new Error("A2A_PI_PORT must be a dedicated port (1024–65535)");
	if ([gatewayUrl, registryUrl].includes(advertisedOrigin)) throw new Error("Use a dedicated Pi origin");
	return { gatewayUrl, registryUrl, listener: { host: "127.0.0.1", port, advertisedOrigin } };
}
