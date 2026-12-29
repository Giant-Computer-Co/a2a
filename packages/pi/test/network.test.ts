import assert from "node:assert/strict";
import { sessionListener } from "@giant-computer/a2a-core";
import { onTestFinished, test } from "vitest";

const config = {
	gateway: "https://tasks.lan.example.test",
	registry: "https://registry.lan.example.test",
	localDocker: false,
};
const callback = { origin: "https://one.lan.example.test", port: "19821" };
const noRoute = async () => assert.fail("must not inspect interfaces");

test("a proxied session needs its own origin and port, without interface discovery", async () => {
	assert.deepEqual(await sessionListener(config, callback, noRoute), {
		host: "127.0.0.1",
		port: 19821,
		advertisedOrigin: callback.origin,
	});
	await assert.rejects(sessionListener({ ...config, registry: undefined }, callback, noRoute), /registry/);
	for (const port of [undefined, "0", "65536", "20.1", ""])
		await assert.rejects(sessionListener(config, { ...callback, port }, noRoute), /A2A_PI_PORT/);
	for (const origin of [
		undefined,
		"http://one.test",
		"https://localhost",
		"https://127.0.0.1",
		"https://one.test/path",
		config.gateway,
	])
		await assert.rejects(sessionListener(config, { ...callback, origin }, noRoute), /A2A_PI_ORIGIN/);
});

test("LAN callbacks follow the registry route, not a fixed machine or port", async () => {
	for (const host of ["10.1.2.3", "172.19.3.5", "192.168.4.6"]) {
		const route = async () => ({ host, peer: host.replace(/\d+$/, "9"), cidr: `${host}/24` });
		assert.deepEqual(await sessionListener(config, {}, route), { host, port: 0 });
	}
	for (const [host, peer] of [
		["172.18.0.2", "192.168.1.5"],
		["127.0.0.1", "127.0.0.2"],
		["203.0.113.2", "203.0.113.4"],
	])
		await assert.rejects(
			sessionListener(config, {}, async () => ({ host, peer, cidr: `${host}/24` })),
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
	const docker = { gateway: "http://127.0.0.1:4000", registry: "http://127.0.0.1:4000", localDocker: true };
	await assert.rejects(sessionListener(docker, callback, noRoute), /A2A_PI_ORIGIN/);
	await assert.rejects(sessionListener(docker, { port: "0" }, noRoute), /A2A_PI_PORT/);
	const listener = await sessionListener(docker, {}, noRoute);
	assert.deepEqual(listener, { host: "127.0.0.1", port: 0, localDocker: true });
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
	const first = await start(callback.origin);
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
