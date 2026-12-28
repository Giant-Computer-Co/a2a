import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Role, SendMessageRequest, type SendMessageResult } from "@a2a-js/sdk";
import { ClientFactory, DefaultAgentCardResolver, JsonRpcTransportFactory } from "@a2a-js/sdk/client";
import { test } from "vitest";
import { startHelloServer } from "../src/server.ts";
import { sessionReply } from "../src/session-reply.ts";

async function fixture(timeout = 2_000) {
	let localBusy = false;
	let aborts = 0;
	const submitted: string[] = [];
	const session = sessionReply(
		{
			isIdle: () => !localBusy,
			send: (text) => {
				submitted.push(text);
			},
			abort: () => {
				aborts++;
			},
		},
		timeout,
	);
	const server = await startHelloServer({
		token: "a".repeat(32),
		port: 0,
		reply: (text, context, signal) => session.reply(text, context, signal),
	});
	const fetchImpl: typeof fetch = (url, init) => {
		const headers = new Headers(init?.headers);
		headers.set("authorization", `Bearer ${"a".repeat(32)}`);
		return fetch(url, { ...init, headers });
	};
	const client = await new ClientFactory({
		transports: [new JsonRpcTransportFactory({ fetchImpl })],
		cardResolver: new DefaultAgentCardResolver({ fetchImpl }),
	}).createFromUrl(`${server.url}/`);
	return {
		session,
		server,
		submitted,
		get aborts() {
			return aborts;
		},
		localBusy(value: boolean) {
			localBusy = value;
		},
		send(text = "hello", contextId?: string, extra: Record<string, unknown> = {}, signal?: AbortSignal) {
			return client.sendMessage(
				SendMessageRequest.fromJSON({
					...extra,
					message: {
						messageId: randomUUID(),
						role: "ROLE_USER",
						parts: [{ text }],
						contextId,
						...(extra.message as object),
					},
				}),
				{ signal },
			);
		},
		async waitFor(count: number) {
			for (let i = 0; i < 200 && submitted.length < count; i++)
				await new Promise((resolve) => setTimeout(resolve, 2));
			assert.equal(submitted.length, count, "Prompt was not delivered");
		},
		async close() {
			session.close();
			await server.close();
		},
	};
}
function message(result: SendMessageResult) {
	assert.ok("messageId" in result);
	assert.equal(result.role, Role.ROLE_AGENT);
	assert.ok(result.messageId && result.contextId);
	return result;
}

test("SDK messages preserve shared context, literal parts and final settlement", async () => {
	const f = await fixture();
	try {
		const first = f.send("/literal", undefined, {
			message: { parts: [{ text: "/literal" }, { text: "second part" }] },
		});
		await f.waitFor(1);
		assert.equal(f.submitted[0], "/literal\nsecond part");
		f.session.assistant("draft", "stop");
		let completed = false;
		void first.then(() => {
			completed = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(completed, false);
		f.session.assistant("final", "stop");
		f.session.settled(false);
		const one = message(await first);
		assert.equal(one.parts[0].content?.value, "final");
		const ids = new Set([one.messageId]);
		for (const supplied of [one.contextId, undefined]) {
			const next = f.send("follow-up", supplied);
			await f.waitFor(ids.size + 1);
			f.session.assistant("continued", "stop");
			f.session.settled(false);
			const reply = message(await next);
			assert.equal(reply.contextId, one.contextId);
			assert.ok(!ids.has(reply.messageId));
			ids.add(reply.messageId);
		}
		await assert.rejects(f.send("wrong context", "unrelated"));
		assert.equal(f.submitted.length, 3);
	} finally {
		await f.close();
	}
});

test("SDK busy rejection, failed answers and local work never admit a second prompt", async () => {
	const f = await fixture();
	try {
		f.localBusy(true);
		await assert.rejects(f.send());
		assert.equal(f.submitted.length, 0);
		f.localBusy(false);
		const first = f.send();
		await f.waitFor(1);
		await assert.rejects(f.send("overlap"));
		assert.equal(f.submitted.length, 1);
		f.session.assistant("good", "stop");
		f.session.settled(false);
		message(await first);
		for (const [stop, aborted, text] of [
			["error", false, "partial"],
			["length", false, "partial"],
			["stop", true, "partial"],
			["stop", false, ""],
		] as const) {
			const count = f.submitted.length + 1;
			const next = assert.rejects(f.send());
			await f.waitFor(count);
			f.session.assistant(text, stop);
			f.session.settled(aborted);
			await next;
			assert.equal(f.session.busy, false);
		}
		const recovered = f.send();
		await f.waitFor(6);
		f.session.assistant("recovered", "stop");
		f.session.settled(false);
		message(await recovered);
	} finally {
		await f.close();
	}
});

test("SDK policy rejects unsupported content before submitting to pi", async () => {
	const f = await fixture();
	try {
		for (const extra of [
			{ message: { parts: [{ data: {} }] } },
			{ message: { parts: [{ text: "hi", mediaType: "application/json" }] } },
			{ message: { parts: [] } },
			{ message: { role: "ROLE_AGENT" } },
			{ message: { messageId: "" } },
			{ message: { taskId: "missing-task" } },
			{ configuration: { taskPushNotificationConfig: { url: "https://example.invalid" } } },
			{ configuration: { acceptedOutputModes: ["application/json"] } },
		]) {
			await assert.rejects(f.send("hello", undefined, extra));
			assert.equal(f.submitted.length, 0);
		}
		// Spec §3.2.2: returnImmediately has no effect on a direct Message response.
		const answer = f.send("hello", undefined, { configuration: { returnImmediately: true } });
		await f.waitFor(1);
		f.session.assistant("answer", "stop");
		f.session.settled(false);
		message(await answer);
	} finally {
		await f.close();
	}
});

test("SDK cancellation and timeout retain admission until settlement, then recover", async () => {
	const f = await fixture(150);
	try {
		const controller = new AbortController();
		const cancelled = assert.rejects(f.send("cancel", undefined, {}, controller.signal));
		await f.waitFor(1);
		controller.abort();
		await cancelled;
		for (let i = 0; i < 100 && !f.aborts; i++) await new Promise((resolve) => setTimeout(resolve, 2));
		assert.equal(f.aborts, 1);
		assert.equal(f.session.busy, true);
		await assert.rejects(f.send("still busy"));
		f.session.settled(true);
		await assert.rejects(f.send("timeout"));
		assert.equal(f.aborts, 2);
		assert.equal(f.session.busy, true);
		await assert.rejects(f.send("still busy"));
		f.session.settled(true);
		const recovery = f.send("recovery");
		await f.waitFor(3);
		f.session.assistant("recovered", "stop");
		f.session.settled(false);
		message(await recovery);
	} finally {
		await f.close();
	}
});
