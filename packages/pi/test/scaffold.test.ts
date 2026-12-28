import assert from "node:assert/strict";
import { test } from "vitest";
import extension from "../src/extension.ts";

test("unregistered session keeps consumer tools and does not publish", () => {
	const active = ["read"];
	let start = () => {};
	extension({
		registerTool(tool: { name: string }) {
			active.push(tool.name);
		},
		registerCommand() {},
		on(name: string, handler: () => void) {
			if (name === "session_start") start = handler;
		},
		getActiveTools: () => [...active],
		setActiveTools(names: string[]) {
			active.splice(0, active.length, ...names);
		},
	} as unknown as Parameters<typeof extension>[0]);
	start();
	assert.deepEqual(active, ["read", "fleet_a2a_register", "fleet_a2a_list_agents", "fleet_a2a_send_message"]);
});

test("extension exports a factory", () => {
	assert.equal(typeof extension, "function");
});

function load() {
	const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
	const tools: Record<string, { execute(...args: unknown[]): Promise<unknown> }> = {};
	extension({
		registerTool(tool: { name: string; execute(): Promise<unknown> }) {
			tools[tool.name] = tool;
		},
		registerCommand() {},
		on(name: string, handler: () => void) {
			handlers[name] = handler;
		},
		getActiveTools: () => [],
		setActiveTools() {},
	} as unknown as Parameters<typeof extension>[0]);
	return { handlers, tools };
}

test("send refuses unknown replies and a missing recipient before any networking", async () => {
	const send = load().tools.fleet_a2a_send_message;
	await assert.rejects(send.execute("1", { message: "hi" }), /Supply agent/);
	await assert.rejects(send.execute("1", { message: "hi", reply_to_message_id: "nope" }), /Unknown reply_to/);
});

test("local input passes through when no agent message is running", () => {
	assert.equal(load().handlers.input({ source: "interactive", text: "hi" }, {}), undefined);
});
