import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { connect, createServer, type Socket } from "node:net";
import { SendMessageRequest } from "@a2a-js/sdk";
import { ClientFactory, DefaultAgentCardResolver, JsonRpcTransportFactory } from "@a2a-js/sdk/client";
import { test } from "vitest";
import { startHelloServer } from "../src/server.ts";

// A loopback-only stand-in for the private channel. Never publishes a Fleet card.
async function fixture() {
	const token = randomBytes(32).toString("base64url");
	const sockets = new Set<Socket>();
	let target = 0;
	const route = createServer((client) => {
		if (!target) return client.destroy();
		const guest = connect(target, "127.0.0.1");
		for (const s of [guest, client]) {
			sockets.add(s);
			s.on("error", () => s.destroy());
			s.on("close", () => {
				sockets.delete(s);
				client.destroy();
				guest.destroy();
			});
		}
		guest.pipe(client).pipe(guest);
	});
	route.listen(0, "127.0.0.1");
	await once(route, "listening");
	const address = route.address();
	assert(address && typeof address !== "string");
	const url = `http://127.0.0.1:${address.port}`;
	const listener = await startHelloServer({ token, port: 0, advertisedOrigin: url });
	target = listener.boundPort;
	return {
		token,
		url,
		async close() {
			target = 0;
			route.close();
			for (const socket of sockets) socket.destroy();
			await listener.close();
		},
	};
}

async function invoke(origin: string, token: string) {
	const fetchImpl: typeof fetch = (url, init) => {
		assert.equal(new URL(String(url)).origin, origin);
		const headers = new Headers(init?.headers);
		headers.set("Authorization", `Bearer ${token}`);
		return fetch(url, { ...init, headers, redirect: "error" });
	};
	const client = await new ClientFactory({
		transports: [new JsonRpcTransportFactory({ fetchImpl })],
		cardResolver: new DefaultAgentCardResolver({ fetchImpl }),
	}).createFromUrl(`${origin}/`);
	const result = await client.sendMessage(
		SendMessageRequest.fromJSON({
			message: {
				role: "ROLE_USER",
				messageId: randomUUID(),
				parts: [{ text: "probe" }],
			},
		}),
	);
	assert("messageId" in result);
	assert.equal(result.parts[0].content?.value, "Hello from a2a-pi!");
}

test("SDK discovers two routed sessions; sibling bearer and withdrawn endpoint fail", async () => {
	const a = await fixture();
	const b = await fixture();
	try {
		await Promise.all([invoke(a.url, a.token), invoke(b.url, b.token)]);
		await assert.rejects(invoke(a.url, b.token));
		await a.close();
		await assert.rejects(invoke(a.url, a.token));
		await invoke(b.url, b.token);
	} finally {
		await a.close();
		await b.close();
	}
});
