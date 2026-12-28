// The agent host with a faux model: serving, persistence, startup failure, shutdown and registration.
import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import type { LiteLLMAgent, LiteLLMRegistry } from "@giant-computer/a2a-core";
import { listenerToken, publishAgent, startAgent, withdrawAgent } from "@giant-computer/a2a-durable/host";
import { expect, onTestFinished, test } from "vitest";
import { listen } from "./support.ts";

async function fixture(...responses: Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0]) {
	const root = await mkdtemp(join(tmpdir(), "a2a-host-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const models = createModels();
	const faux = fauxProvider();
	models.setProvider(faux.provider);
	faux.setResponses(responses);
	const { provider, id: modelId } = faux.getModel();
	const directory = join(root, "agent");
	const agent = {
		name: "test-agent",
		description: "A test agent",
		skills: [{ id: "chat", name: "Chat", description: "Chat", tags: [] }],
		instructions: "You are the test agent.",
		maxTurns: 3,
		cwd: root,
	};
	const options = { models, model: { provider, modelId }, directory };
	const call = async (listener: string, messageId: string, text = "ping") => {
		const response = await fetch(`${listener}/a2a`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${listenerToken(directory)}`,
				"content-type": "application/json",
				"a2a-version": "1.0",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "SendMessage",
				params: { message: { messageId, role: "ROLE_USER", parts: [{ text }] } },
			}),
		});
		return JSON.stringify(await response.json());
	};
	return { root, agent, options, directory, faux, call };
}

const echo = {
	name: "echo",
	tools: [
		defineTool({
			name: "echo",
			description: "Echo text",
			parameters: obj({ text: str() }),
			async execute({ text }) {
				return { output: [{ type: "text", text }] };
			},
		}),
	],
};

test("serves instructions, tools and skills, and advertises the port it got", async () => {
	const seen: string[] = [];
	const { root, agent, options, directory, call } = await fixture(
		((request) => {
			seen.push(JSON.stringify(request));
			return fauxAssistantMessage(fauxToolCall("echo", { text: "ping" }), { stopReason: "toolUse" });
		}) as FauxResponseFactory,
		fauxAssistantMessage("pong"),
	);
	await mkdir(join(root, "skills/greet"), { recursive: true });
	await writeFile(join(root, "skills/greet/SKILL.md"), "---\nname: greet\ndescription: Greet politely.\n---\n\nHi.\n");
	const running = await startAgent({ ...agent, extensions: [echo], skillsDir: join(root, "skills") }, options);
	onTestFinished(running.close);
	const answer = await call(running.listener, "m1");
	expect(answer).toContain("TASK_STATE_COMPLETED");
	expect(answer).toContain("pong");
	expect(seen[0]).toContain("You are the test agent.");
	expect(seen[0]).toContain("<name>greet</name>");
	const headers = { authorization: `Bearer ${listenerToken(directory)}` };
	const card = (await (await fetch(`${running.listener}/.well-known/agent-card.json`, { headers })).json()) as {
		supportedInterfaces: { url: string }[];
	};
	expect(running.listener).toBe(`http://127.0.0.1:${running.port}`);
	expect(card.supportedInterfaces[0].url).toBe(`${running.listener}/a2a`);
	expect(statSync(directory).mode & 0o077).toBe(0);
	expect(statSync(join(directory, "listener-token")).mode & 0o077).toBe(0);
});

test("the card can advertise another address than the one bound", async () => {
	const { agent, options } = await fixture();
	const running = await startAgent(agent, { ...options, host: "198.51.100.1", bind: "127.0.0.1" });
	onTestFinished(running.close);
	expect(running.listener).toBe(`http://198.51.100.1:${running.port}`);
	expect((await fetch(`http://127.0.0.1:${running.port}/health`)).status).toBe(200);
});

test("a restart keeps the conversation, and a failed start releases it", async () => {
	const { agent, options, call } = await fixture(fauxAssistantMessage("only once"));
	const first = await startAgent(agent, options);
	const answer = await call(first.listener, "same");
	expect(first.close()).toBe(first.close());
	await first.close();
	const occupied = createServer();
	const port = await listen(occupied);
	await expect(startAgent(agent, { ...options, port })).rejects.toMatchObject({ code: "EADDRINUSE" });
	occupied.close();
	const second = await startAgent(agent, options);
	onTestFinished(second.close);
	// The same message ID returns the stored answer; no model response is left for a second run.
	expect(await call(second.listener, "same")).toBe(answer);
});

test("closing waits for an accepted request, then releases the conversation", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { agent, options, call } = await fixture((async () => {
		entered.resolve();
		await release.promise;
		return fauxAssistantMessage("done");
	}) as FauxResponseFactory);
	const running = await startAgent(agent, options);
	const request = call(running.listener, "m1").catch(() => undefined); // Shutdown may drop the connection.
	await entered.promise;
	const closing = running.close();
	release.resolve();
	await closing;
	await request;
	await (await startAgent(agent, options)).close();
});

test("a registration is saved, reused, and forgotten only once withdrawn", async () => {
	const { agent, directory } = await fixture();
	const saved: unknown[] = [];
	let offline = true;
	const registry: Pick<LiteLLMRegistry, "publish" | "withdraw"> = {
		async publish(published: LiteLLMAgent, previous, persist) {
			saved.push(previous);
			expect(published).toMatchObject({ name: "test-agent", listener: "http://127.0.0.1:1" });
			expect(published.token).toBe(listenerToken(directory));
			const registration = { id: "id-1", name: published.name };
			await persist(registration);
			return registration;
		},
		async withdraw(_agent, previous) {
			saved.push(previous);
			if (offline) throw new Error("offline");
		},
	};
	const registration = { agent, directory, listener: "http://127.0.0.1:1" };
	const file = join(directory, "registration.json");
	const client = registry as LiteLLMRegistry;
	await publishAgent(client, registration);
	await publishAgent(client, registration);
	await expect(withdrawAgent(client, registration)).rejects.toThrow("offline");
	expect(existsSync(file)).toBe(true);
	offline = false;
	await withdrawAgent(client, registration);
	expect(existsSync(file)).toBe(false);
	const known = { id: "id-1", name: "test-agent" };
	expect(saved).toEqual([undefined, known, known, known]);
	await writeFile(file, "null\n"); // Written by earlier hosts.
	await publishAgent(client, registration);
	expect(saved.at(-1)).toBeUndefined();
});
