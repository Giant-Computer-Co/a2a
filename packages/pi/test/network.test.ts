import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, test } from "vitest";
import { consumerOrigin, readPrivateFile, registrationNetwork, sessionNetwork } from "../src/network.ts";

test("the gateway origin is explicit and HTTPS", () => {
	assert.throws(() => consumerOrigin({}), /A2A_GATEWAY_ORIGIN/);
	assert.equal(consumerOrigin({ A2A_GATEWAY_ORIGIN: "https://a2a.lan.example.test" }), "https://a2a.lan.example.test");
	assert.equal(consumerOrigin({ A2A_LOCAL_DOCKER: "1" }), "http://127.0.0.1:4000");
	assert.throws(() => consumerOrigin({ A2A_GATEWAY_ORIGIN: "http://remote.test" }));
	assert.throws(() => sessionNetwork({ A2A_GATEWAY_ORIGIN: "https://a2a.lan.example.test" }), /REGISTRY/);
});

const config = {
	A2A_PI_ORIGIN: "https://one.lan.example.test",
	A2A_PI_PORT: "19821",
	A2A_GATEWAY_ORIGIN: "https://tasks.lan.example.test",
	A2A_REGISTRY_ORIGIN: "https://registry.lan.example.test",
};

test("session requires explicit separate routing without interface discovery", () => {
	const { listener, gatewayUrl, registryUrl } = sessionNetwork(config);
	assert.deepEqual(listener, { host: "127.0.0.1", port: 19821, advertisedOrigin: config.A2A_PI_ORIGIN });
	assert.equal(gatewayUrl, config.A2A_GATEWAY_ORIGIN);
	assert.equal(registryUrl, config.A2A_REGISTRY_ORIGIN);
	for (const key of ["A2A_PI_ORIGIN", "A2A_PI_PORT", "A2A_REGISTRY_ORIGIN"])
		assert.throws(() => sessionNetwork({ ...config, [key]: undefined }));
	for (const value of ["0", "65536", "20.1", ""])
		assert.throws(() => sessionNetwork({ ...config, A2A_PI_PORT: value }));
	for (const value of [
		"http://one.test",
		"https://localhost",
		"https://127.0.0.1",
		"https://one.test/path",
		config.A2A_GATEWAY_ORIGIN,
	])
		assert.throws(() => sessionNetwork({ ...config, A2A_PI_ORIGIN: value }));
});

test("LAN callbacks follow the registry route, not a fixed machine or port", async () => {
	const env = { A2A_GATEWAY_ORIGIN: config.A2A_GATEWAY_ORIGIN, A2A_REGISTRY_ORIGIN: config.A2A_REGISTRY_ORIGIN };
	for (const host of ["10.1.2.3", "172.19.3.5", "192.168.4.6"]) {
		const route = async () => ({ host, peer: host.replace(/\d+$/, "9"), cidr: `${host}/24` });
		assert.deepEqual((await registrationNetwork(env, route)).listener, {
			host,
			port: 0,
			advertisedOrigin: undefined,
		});
	}
	for (const [host, peer] of [
		["172.18.0.2", "192.168.1.5"],
		["127.0.0.1", "127.0.0.2"],
		["203.0.113.2", "203.0.113.4"],
	])
		await assert.rejects(
			registrationNetwork(env, async () => ({ host, peer, cidr: `${host}/24` })),
			/private LAN/,
		);
});

test("two sessions publish their distinct OS-assigned listener ports", async () => {
	const { startHelloServer } = await import("../src/server.ts");
	const ports = new Set<number>();
	for (let i = 0; i < 2; i++) {
		const s = await startHelloServer({ token: "a".repeat(32), host: "127.0.0.1", port: 0 });
		onTestFinished(() => s.close());
		assert.ok(s.boundPort > 0);
		assert.equal(s.url, `http://127.0.0.1:${s.boundPort}`);
		const interfaces = s.getCard().supportedInterfaces;
		assert.ok(Array.isArray(interfaces));
		assert.equal(interfaces[0].url, `${s.url}/a2a`);
		ports.add(s.boundPort);
	}
	assert.equal(ports.size, 2);
});

test("Docker Desktop mode is explicit, loopback only and uses the actual assigned port", async () => {
	const { startHelloServer } = await import("../src/server.ts");
	const env = { A2A_LOCAL_DOCKER: "1" };
	assert.throws(() => sessionNetwork({}));
	assert.throws(() => sessionNetwork({ ...env, ...config }));
	assert.throws(() => sessionNetwork({ ...env, A2A_PI_PORT: "0" }));
	const { listener, gatewayUrl, registryUrl } = sessionNetwork(env);
	assert.equal(gatewayUrl, "http://127.0.0.1:4000");
	assert.equal(registryUrl, gatewayUrl);
	assert.equal(listener.host, "127.0.0.1");
	const server = await startHelloServer({ ...listener, token: "a".repeat(32) });
	onTestFinished(() => server.close());
	assert.equal(server.url, `http://host.docker.internal:${server.boundPort}`);
	assert.ok(JSON.stringify(server.getCard()).includes(`${server.url}/a2a`));
});

test("two sessions advertise distinct HTTPS cards and close independently", async () => {
	const { startHelloServer } = await import("../src/server.ts");
	const start = async (advertisedOrigin: string) => {
		const s = await startHelloServer({ token: "a".repeat(32), host: "127.0.0.1", port: 0, advertisedOrigin });
		onTestFinished(() => s.close());
		return s;
	};
	const first = await start(config.A2A_PI_ORIGIN);
	const second = await start("https://two.lan.example.test");
	const card = async (port: number) => {
		const response = await fetch(`http://127.0.0.1:${port}/.well-known/agent-card.json`, {
			headers: { authorization: `Bearer ${"a".repeat(32)}` },
		});
		assert.equal(response.status, 200);
		return ((await response.json()) as { supportedInterfaces: { url: string }[] }).supportedInterfaces[0]!.url;
	};
	assert.notEqual(first.boundPort, second.boundPort);
	assert.equal(await card(first.boundPort), `${first.url}/a2a`);
	await first.close();
	assert.equal(await card(second.boundPort), "https://two.lan.example.test/a2a");
});

test("credentials are private, nonempty files, never committed settings", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-a2a-config-"));
	try {
		const path = join(dir, "key");
		writeFileSync(path, "private-value\n", { mode: 0o600 });
		assert.equal(readPrivateFile(path), "private-value");
		writeFileSync(path, "");
		assert.throws(() => readPrivateFile(path), /Empty/);
		assert.throws(() => readPrivateFile(join(dir, "missing")), /credential file/);
	} finally {
		rmSync(dir, { recursive: true });
	}
});
