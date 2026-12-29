import assert from "node:assert/strict";
import { createA2AClient } from "@giant-computer/a2a-core";
import { onTestFinished, test } from "vitest";
import { startRelay } from "../../relay/src/index.ts";
import { a2aExtension } from "../src/extension.ts";

/** The extension in a stand-in Pi whose turn runs until the test ends it, registered with a real relay. */
async function session() {
	const relay = await startRelay({ messagingKey: "m", registrationKey: "r" });
	const tools = new Map<string, any>();
	const hooks = new Map<string, any>();
	const received: string[] = [];
	const state = { idle: true, aborts: 0 };
	const ctx = { cwd: "/", isIdle: () => state.idle, abort: () => state.aborts++, ui: { notify() {} } };
	a2aExtension(() => ({
		origin: relay.url,
		messagingKey: () => "m",
		registration: async () => ({ registryUrl: relay.url, adminKey: "r", listener: { host: "127.0.0.1", port: 0 } }),
	}))({
		registerTool: (tool: any) => tools.set(tool.name, tool),
		on: (name: string, hook: any) => hooks.set(name, hook),
		registerCommand() {},
		getActiveTools: () => [],
		setActiveTools() {},
		sendUserMessage(text: string) {
			state.idle = false;
			received.push(text);
		},
	} as any);
	const call = (name: string, args: object = {}) => tools.get(name).execute("id", args, undefined, undefined, ctx);
	const register = () => call("a2a_register", { name: "me", description: "d", skills: [] });
	await register();
	onTestFinished(() => relay.close());
	return { relay, state, tools, received, call, register, client: createA2AClient(relay.url, () => "m") };
}

const soon = <T>(work: Promise<T>) =>
	Promise.race([work, new Promise<never>((_, fail) => setTimeout(() => fail(new Error("hung")), 3_000))]);

test("deregistering while answering a message finishes, without aborting the turn it runs in", async () => {
	const { state, received, call, register, client } = await session();
	await client.send("me", "please leave");
	await client.send("me", "queued behind it");
	for (let i = 0; i < 100 && !received.length; i++) await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(received.length, 1);
	await soon(call("a2a_deregister"));
	assert.equal(state.aborts, 0);
	assert.deepEqual(await client.list(), []);
	// The same turn can register again.
	await soon(register());
	assert.equal((await client.list()).length, 1);
	await soon(call("a2a_deregister"));
	assert.equal(received.length, 1);
});

test("calls made together run in the order they were written", async () => {
	const { tools } = await session();
	for (const [name, tool] of tools) assert.equal(tool.executionMode, "sequential", name);
});
