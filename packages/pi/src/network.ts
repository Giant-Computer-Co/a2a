import { createSocket } from "node:dgram";
import { BlockList, isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { type A2AConfig, bareOrigin } from "@giant-computer/a2a-core";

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

/** Where other agents reach this session, when a proxy fronts its listener. Each session needs its own. */
export type Callback = { origin?: string; port?: string };

type Listener = { host: string; port: number; advertisedOrigin?: string; localDocker?: boolean };

/** Choose where to listen: a direct private LAN address by default, or loopback behind a proxy or local Docker. */
export async function sessionListener(
	config: Pick<A2AConfig, "gateway" | "registry" | "localDocker">,
	callback: Callback = {},
	route = registryRoute,
): Promise<Listener> {
	if (config.localDocker) {
		if (callback.origin !== undefined) throw new Error("A2A_PI_ORIGIN does not apply to local Docker");
		// Port 0 lets the OS allocate a separate loopback port for each session.
		return {
			host: "127.0.0.1",
			port: callback.port === undefined ? 0 : dedicatedPort(callback.port),
			localDocker: true,
		};
	}
	if (!config.registry) throw new Error("A2A config: registry is required to register");
	if (callback.origin !== undefined || callback.port !== undefined) {
		const advertisedOrigin = bareOrigin(callback.origin, "callback (A2A_PI_ORIGIN)");
		if ([config.gateway, config.registry].includes(advertisedOrigin))
			throw new Error("Use a dedicated A2A_PI_ORIGIN");
		return { host: "127.0.0.1", port: dedicatedPort(callback.port), advertisedOrigin };
	}
	const { host, peer, cidr } = await route(config.registry);
	const link = new BlockList();
	if (cidr && cidr.split("/")[0] === host && isIPv4(host)) link.addSubnet(host, Number(cidr.split("/")[1]));
	if (!privateLan.check(host) || !privateLan.check(peer) || !link.check(peer))
		throw new Error("No direct private LAN route to registry; check NAT or configure an HTTPS callback");
	return { host, port: 0 };
}

function dedicatedPort(value: string | undefined): number {
	const port = Number(value);
	if (!Number.isInteger(port) || String(port) !== value || port < 1024 || port > 65535)
		throw new Error("A2A_PI_PORT must be a dedicated port (1024–65535)");
	return port;
}
