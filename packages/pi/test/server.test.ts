import assert from "node:assert/strict";
import { test } from "vitest";
import { startHelloServer } from "../src/server.ts";
import { sessionReply } from "../src/session-reply.ts";

const token = "a".repeat(32);
const request = {
	jsonrpc: "2.0",
	id: "hello-1",
	method: "SendMessage",
	params: {
		message: { role: "ROLE_USER", messageId: "msg-1", contextId: "context-1", parts: [{ text: "Hi" }] },
	},
};

test("authenticated A2A 1.0 card and fixed message round trip", async () => {
	const server = await startHelloServer({ token, port: 0 });
	try {
		for (const authorization of [undefined, "Bearer wrong"]) {
			const denied = await fetch(`${server.url}/.well-known/agent-card.json`, {
				headers: authorization ? { authorization } : {},
			});
			assert.equal(denied.status, 401);
			assert.equal(denied.headers.get("www-authenticate"), "Bearer");
		}
		const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", "a2a-version": "1.0" };
		const card = (await (await fetch(`${server.url}/.well-known/agent-card.json`, { headers })).json()) as any;
		const url = `${server.url}/a2a`;
		assert.deepEqual(card.supportedInterfaces, [{ url, protocolBinding: "JSONRPC", protocolVersion: "1.0" }]);
		assert.deepEqual(card.securitySchemes, { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } });
		assert.deepEqual(card.securityRequirements, [{ schemes: { bearer: {} } }]);
		assert.equal(JSON.stringify(card).includes(token), false);
		assert.equal(new Set(card.skills.map((skill: { id: string }) => skill.id)).size, card.skills.length);
		assert.deepEqual(card.defaultInputModes, ["text/plain"]);
		assert.deepEqual(card.defaultOutputModes, ["text/plain"]);
		assert.equal(Boolean(card.capabilities.streaming), false);
		assert.equal(Boolean(card.capabilities.pushNotifications), false);
		assert.equal(Boolean(card.capabilities.extendedAgentCard), false);
		const send = async (body: unknown, version = "1.0") =>
			(
				await fetch(url, {
					method: "POST",
					headers: { ...headers, "a2a-version": version },
					body: JSON.stringify(body),
				})
			).json() as Promise<any>;
		const reply = await send(request);
		assert.equal(reply.id, request.id);
		assert.equal(reply.result.message.role, "ROLE_AGENT");
		assert.equal(reply.result.message.contextId, "context-1");
		assert.deepEqual(reply.result.message.parts, [{ text: "Hello from a2a-pi!" }]);
		assert.equal(typeof reply.result.message.messageId, "string");
		assert.equal((await send(request, "9.0")).error.code, -32009);
		assert.equal((await send(request, "")).error.code, -32009);
		for (const method of ["SendStreamingMessage", "SubscribeToTask", "GetExtendedAgentCard", "GetTask"]) {
			assert.equal((await send({ ...request, method })).error.code, -32004);
		}
		assert.equal((await send({ ...request, method: "CreateTaskPushNotificationConfig" })).error.code, -32003);
		assert.equal((await send({ ...request, method: "UnknownMethod" })).error.code, -32601);
		assert.equal(
			(await send({ ...request, params: { message: { ...request.params.message, parts: [{ data: {} }] } } })).error
				.code,
			-32005,
		);
		assert.ok(
			(await send({ ...request, params: { ...request.params, configuration: { returnImmediately: true } } })).result
				.message,
		);
		assert.equal((await send({ ...request, params: {} })).error.code, -32602);
		for (const invalid of [null, [], {}, { ...request, params: null }, { ...request, id: {} }]) {
			assert.ok((await send(invalid)).error);
		}
		const malformed = await fetch(url, { method: "POST", headers, body: "{" });
		assert.ok(((await malformed.json()) as any).error);
		assert.ok((await send(request)).result.message);
		assert.equal((await fetch(url, { method: "POST", headers, body: "x".repeat(17_000) })).status, 413);
	} finally {
		await server.close();
		await server.close();
	}
});

test("SDK transport disconnect and timeout preserve admission until pi settles", async () => {
	let aborted = 0;
	let submitted!: () => void;
	let submission = new Promise<void>((resolve) => {
		submitted = resolve;
	});
	const session = sessionReply(
		{
			isIdle: () => true,
			send: () => submitted(),
			abort: () => {
				aborted++;
			},
		},
		80,
	);
	const server = await startHelloServer({
		token,
		port: 0,
		reply: (text, contextId, signal) => session.reply(text, contextId, signal),
	});
	const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", "a2a-version": "1.0" };
	const send = (signal?: AbortSignal) =>
		fetch(`${server.url}/a2a`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				...request,
				params: { message: { ...request.params.message, contextId: undefined } },
			}),
			signal,
		});
	try {
		const controller = new AbortController();
		const pending = send(controller.signal);
		await submission;
		controller.abort();
		await assert.rejects(pending);
		for (let i = 0; i < 50 && !aborted; i++) await new Promise((resolve) => setTimeout(resolve, 2));
		assert.equal(aborted, 1);
		assert.equal(session.busy, true);
		assert.ok(((await (await send()).json()) as any).error);
		session.settled(true);
		submission = new Promise<void>((resolve) => {
			submitted = resolve;
		});
		const timeout = send();
		await submission;
		assert.ok(((await (await timeout).json()) as any).error);
		assert.equal(aborted, 2);
		assert.equal(session.busy, true);
		session.settled(true);
		assert.equal(session.busy, false);
	} finally {
		session.close();
		await server.close();
	}
});

test("weak token rejected before opening a listener", async () => {
	await assert.rejects(startHelloServer({ token: "weak", port: 0 }), /random base64url token/);
});
