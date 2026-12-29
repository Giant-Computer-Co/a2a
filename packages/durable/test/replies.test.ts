// Sender details and replies: what the model sees, where a reply goes, and that both survive a restart.
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentCard, SendMessageRequest, type Task } from "@a2a-js/sdk";
import { ServerCallContext } from "@a2a-js/sdk/server";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage, type Storage, type TaskId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { type Envelope, envelopeKey, maxHops } from "@giant-computer/a2a-core";
import { A2AExtension, A2AHandler } from "@giant-computer/a2a-durable";
import { a2aSendTool } from "@giant-computer/a2a-durable/send";
import { expect, onTestFinished, test } from "vitest";
import { context, listen } from "./support.ts";

const incoming = (messageId: string, envelope?: Envelope, returnImmediately = true) =>
	SendMessageRequest.fromJSON({
		message: {
			messageId,
			role: "ROLE_USER",
			parts: [{ text: "Any news?" }],
			...(envelope ? { metadata: { [envelopeKey]: envelope } } : {}),
		},
		configuration: { returnImmediately },
	});

/** An agent with the send tool, on `storage`, and a stand-in gateway that records what it sends. */
async function open(storage: Storage, options: { replyTool?: string; recipients?: string[] } = {}) {
	const sent: { url: string; message: { parts: { text: string }[]; metadata: Record<string, Envelope> } }[] = [];
	const gateway = createServer(async (req, res) => {
		res.setHeader("content-type", "application/json");
		const url = `http://127.0.0.1:${port}/a2a/peer`;
		if (req.method === "GET") {
			const supportedInterfaces = [{ url, protocolBinding: "JSONRPC", protocolVersion: "1.0" }];
			res.end(JSON.stringify(AgentCard.toJSON(AgentCard.fromJSON({ name: "peer", supportedInterfaces }))));
			return;
		}
		let body = "";
		for await (const chunk of req) body += chunk;
		const { id, params } = JSON.parse(body);
		if (params.message.parts[0].text === "slow") await new Promise((resolve) => setTimeout(resolve, 200));
		sent.push({ url: req.url!, message: params.message });
		const task = { id: "9", contextId: "peer-context", status: { state: "TASK_STATE_WORKING" } };
		res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { task } }));
	});
	const port = await listen(gateway);
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	registry.install(A2AExtension);
	const { recipients } = options;
	const gatewayUrl = `http://127.0.0.1:${port}`;
	registry.install({
		name: "send",
		tools: [a2aSendTool({ gatewayUrl, gatewayKey: () => "key", sender: "me", recipients })],
	});
	const harness = await Harness.open(storage, { models, registry }, context);
	const model = faux.getModel();
	const conversation = await harness.root(context, {
		agent: { model: { provider: model.provider, modelId: model.id } },
	});
	harness.resume();
	const handler = new A2AHandler({
		harness,
		conversation,
		card: { name: "me", description: "Test", url: "http://localhost/a2a", skills: [] },
		replyTool: "replyTool" in options ? options.replyTool : "a2a_send_message",
	});
	const close = async () => {
		await handler.close();
		await harness.close(context);
		gateway.close();
	};
	return {
		sent,
		close,
		/** Deliver a message, let the model answer with `responses`, and return the conversation as text. */
		async receive(request: SendMessageRequest, ...responses: Parameters<typeof faux.setResponses>[0]) {
			faux.setResponses(responses);
			const task = (await handler.sendMessage(request, new ServerCallContext())) as Task;
			await harness.waitForTask(Number(task.id) as TaskId<string>, context);
			return { task, transcript: JSON.stringify(await conversation.entries({}, 50, undefined, context)) };
		},
	};
}

const reply = (messageId: string, extra: object = {}) =>
	fauxAssistantMessage(
		fauxToolCall("a2a_send_message", { message: "Yes", reply_to_message_id: messageId, ...extra }),
		{
			stopReason: "toolUse",
		},
	);
const done = fauxAssistantMessage("Done");

test("the model sees who wrote, and its reply reaches them with the next hop count", async () => {
	const agent = await open(new MemoryStorage());
	onTestFinished(agent.close);
	const { transcript, task } = await agent.receive(incoming("q1", { sender: "peer", hops: 2 }), reply("q1"), done);
	expect(transcript).toContain('from=\\"peer\\" message-id=\\"q1\\" hops=\\"2\\"');
	expect(transcript).toContain("call a2a_send_message with reply_to_message_id");
	expect(agent.sent).toHaveLength(1);
	expect(agent.sent[0].url).toBe("/a2a/peer");
	expect(agent.sent[0].message.parts).toEqual([{ text: "Yes" }]);
	expect(agent.sent[0].message.metadata[envelopeKey]).toEqual({ sender: "me", replyTo: "q1", hops: 3 });
	// Callers still see the text they sent, not what was shown to the model.
	expect(JSON.stringify(task.history)).toContain("Any news?");
	expect(JSON.stringify(task.history)).not.toContain("agent-message");
});

test("a reply can be sent after a restart", async () => {
	const dir = await mkdtemp(join(tmpdir(), "a2a-durable-replies-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const store = () => openNodeSqliteStorage(join(dir, "durable.sqlite"));
	const first = await open(await store());
	await first.receive(incoming("before", { sender: "peer", hops: 1 }), done);
	await first.close();
	const second = await open(await store());
	onTestFinished(second.close);
	await second.receive(incoming("after"), reply("before"), done);
	expect(second.sent.map((sent) => sent.message.metadata[envelopeKey])).toEqual([
		{ sender: "me", replyTo: "before", hops: 2 },
	]);
});

test("replies are refused when they cannot or should not be sent", async () => {
	const agent = await open(new MemoryStorage(), { recipients: ["peer"] });
	onTestFinished(agent.close);
	for (const [id, envelope, response, reason, wait] of [
		["unknown-sender", undefined, reply("unknown-sender"), "Unknown reply_to_message_id"],
		["missing", undefined, reply("never-received"), "Unknown reply_to_message_id"],
		["waited", { sender: "peer", hops: 1 }, reply("waited"), "waited for your answer", true],
		["last", { sender: "peer", hops: maxHops }, reply("last"), "reached its limit"],
		["other", { sender: "peer", hops: 1 }, reply("other", { agent: "someone" }), "came from peer"],
		["outside", { sender: "stranger", hops: 1 }, reply("outside"), "Not an allowed recipient"],
	] as const) {
		const { transcript } = await agent.receive(incoming(id, envelope, !wait), response, done);
		expect(transcript).toContain(reason);
	}
	expect(agent.sent).toEqual([]);
});

test("without a reply tool, the model sees only the message text", async () => {
	const agent = await open(new MemoryStorage(), { replyTool: undefined });
	onTestFinished(agent.close);
	const { transcript } = await agent.receive(incoming("plain", { sender: "peer", hops: 1 }), done);
	expect(transcript).toContain("Any news?");
	expect(transcript).not.toContain("agent-message");
});

test("messages sent in one step are delivered in the order they were written", async () => {
	const agent = await open(new MemoryStorage());
	onTestFinished(agent.close);
	const call = (message: string) => fauxToolCall("a2a_send_message", { agent: "peer", message });
	const both = fauxAssistantMessage([call("slow"), call("second")], { stopReason: "toolUse" });
	await agent.receive(incoming("go"), both, done);
	expect(agent.sent.map((sent) => sent.message.parts[0].text)).toEqual(["slow", "second"]);
});
