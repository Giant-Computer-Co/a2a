import { randomBytes } from "node:crypto";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createA2AClient, type Envelope, type LiteLLMRegistration, liteLLMRegistry } from "@giant-computer/a2a-core";
import { Type } from "typebox";
import { automaticAgentName } from "./agent-name.ts";
import { configuredGateway, type Gateway, type PublishedListener } from "./gateway.ts";
import { inbox } from "./inbox.ts";
import { registrationLifecycle } from "./lifecycle.ts";
import { startHelloServer } from "./server.ts";
import { sessionReply } from "./session-reply.ts";
import { version } from "./version.ts";

/** Build the extension for one gateway. `gateway` is called on first use, so loading never needs configuration. */
export function a2aExtension(gateway: () => Gateway): (pi: ExtensionAPI) => void {
	return (pi) => install(pi, gateway);
}

/** Configured from ~/.config/a2a/config.json; see the README. */
export default a2aExtension(() => configuredGateway());

function install(pi: ExtensionAPI, gateway: () => Gateway): void {
	const registration = registrationLifecycle();
	let server: Awaited<ReturnType<typeof startHelloServer>> | undefined;
	let conversation: ReturnType<typeof sessionReply> | undefined;
	let client: ReturnType<typeof createA2AClient> | undefined;
	let work: Promise<unknown> | undefined;
	let route: PublishedListener | undefined;
	const messages = inbox();
	let agentName: string | undefined;
	let changing = false;
	let stopping = false;
	const participantTools = ["a2a_deregister"];

	function updateTools() {
		const active = pi.getActiveTools().filter((name) => !participantTools.includes(name));
		pi.setActiveTools(registration.registered && !stopping ? [...active, ...participantTools] : active);
	}
	async function closeListener(options: { abort: boolean }) {
		// First, or closing the server would wait for a turn that may itself be waiting for this.
		conversation?.close(options);
		await route?.close();
		route = undefined;
		await server?.close();
		server = undefined;
		conversation = undefined;
		client = undefined;
	}
	function consumer() {
		if (changing || stopping) throw new Error("Session state is changing");
		if (client) return client;
		const { origin, messagingKey, refreshRejectedKey } = gateway();
		client = createA2AClient(origin, messagingKey, refreshRejectedKey);
		return client;
	}

	pi.registerTool(
		defineTool({
			name: "a2a_register",
			label: "Register this agent",
			executionMode: "sequential", // Calls made together must take effect in the order written.
			description:
				"Join the A2A network as this visible pi session. Starts its listener, creates its card and lets other agents discover it. Name defaults to machine-repo-branch-random; optionally override it. Supply description and skills; existing names are never overwritten.",
			parameters: Type.Object({
				name: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
				description: Type.String({ minLength: 1, maxLength: 1000 }),
				skills: Type.Array(
					Type.Object({
						id: Type.String({ minLength: 1 }),
						name: Type.String({ minLength: 1 }),
						description: Type.String({ minLength: 1 }),
						tags: Type.Array(Type.String()),
					}),
					{ minItems: 1, maxItems: 10 },
				),
			}),
			async execute(_id, params, signal, _update, ctx) {
				if (stopping || changing) throw new Error("Registration state is changing; wait for it to finish");
				if (registration.registered) throw new Error("This session is already registered; deregister it first");
				changing = true;
				work = (async () => {
					const identity = { ...params, name: params.name ?? (await automaticAgentName(ctx.cwd)) };
					// Receive-only sessions need no messaging credential.
					const { registryUrl, adminKey, accessGroupId, teamId, listener, publishListener } =
						await gateway().registration(signal);
					const token = randomBytes(32).toString("base64url");
					conversation = sessionReply(
						{
							isIdle: () => ctx.isIdle(),
							send: (text) => pi.sendUserMessage(text), // Literal input: command/template expansion is disabled by pi.
							abort: () => ctx.abort(),
						},
						0,
						true,
					); // Tasks outlive HTTP; explicit cancellation waits for pi settlement.
					server = await startHelloServer({
						token,
						...listener,
						tasks: { isIdle: () => ctx.isIdle(), deliver: messages.deliver },
						reply: (text, contextId, incomingSignal) => conversation!.reply(text, contextId, incomingSignal),
					});
					server.setIdentity(identity);
					if (publishListener) {
						route = await publishListener({ port: server.boundPort, token, name: identity.name, signal });
						server.advertise(route.origin);
					}
					const registry = liteLLMRegistry({ url: registryUrl, adminKey: () => adminKey, teamId, accessGroupId });
					const agent = { ...identity, version, listener: route?.origin ?? server.url, token };
					let created: LiteLLMRegistration | undefined;
					let granted = true;
					try {
						await registry.publish(
							agent,
							undefined,
							(saved) => {
								created = saved;
								registration.own((signal) => registry.withdraw(agent, saved, signal));
								agentName = saved.name;
							},
							signal,
						);
					} catch (error) {
						// The agent already exists: keep it, and never blindly create it again.
						if (!created) throw registrationError(error);
						granted = false;
					}
					updateTools();
					await route?.registered?.(created!.id);
					const result = {
						...created!,
						...(teamId ? { discovery: granted ? "granted" : "pending", teamId } : {}),
						...(granted
							? {}
							: {
									warning:
										"Registered, but granting discovery failed. Repair the grant; do not register again.",
								}),
					};
					return result;
				})();
				try {
					const result = await work;
					return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
				} catch (error) {
					if (!registration.registered) await closeListener({ abort: false });
					throw error;
				} finally {
					changing = false;
					work = undefined;
				}
			},
		}),
	);
	pi.registerTool(
		defineTool({
			name: "a2a_list_agents",
			label: "List agents",
			executionMode: "sequential", // Calls made together must take effect in the order written.
			description: "Discover agents on the A2A network and their skills. No registration required.",
			parameters: Type.Object({}),
			async execute(_id, _params, signal) {
				const agents = await consumer().list(signal);
				return { content: [{ type: "text", text: JSON.stringify(agents, null, 2) }], details: undefined };
			},
		}),
	);
	pi.registerTool(
		defineTool({
			name: "a2a_send_message",
			label: "Send message to agent",
			executionMode: "sequential", // Calls made together must take effect in the order written.
			description:
				"Send a text message to another agent. By default returns once the agent accepts it, without an answer; a reply arrives later as a new message if this session is registered. Set wait to true to block for the answer, for example when this session is not registered or the agent cannot send messages. To answer a received message, pass its reply_to_message_id.",
			parameters: Type.Object({
				agent: Type.Optional(Type.String({ description: "Agent name from a2a_list_agents. Omit when replying." })),
				message: Type.String(),
				wait: Type.Optional(Type.Boolean({ description: "Block until the agent answers. Default false." })),
				reply_to_message_id: Type.Optional(
					Type.String({ description: "The message-id of the received message being answered." }),
				),
			}),
			async execute(_id, params, signal) {
				const replyTo = params.reply_to_message_id;
				const target =
					replyTo === undefined ? { agent: params.agent, hops: 1 } : messages.reply(replyTo, params.agent);
				if (!target.agent) throw new Error("Supply agent, or reply_to_message_id to answer a message");
				const sender = registration.registered ? agentName : undefined;
				const envelope: Envelope = {
					hops: target.hops,
					...(sender ? { sender } : {}),
					...(replyTo ? { replyTo } : {}),
				};
				const result = await consumer().send(target.agent, params.message, { wait: params.wait, envelope, signal });
				const text =
					result.text ??
					`Delivered to ${target.agent} (message ID ${result.messageId}). ` +
						(sender
							? "Any reply will arrive as a new message; do not wait or poll for it."
							: "This session is not registered, so no reply can come back. Register first, or set wait to true.");
				return {
					content: [{ type: "text", text }],
					details: { agent: target.agent, messageId: result.messageId, delivered: result.text === undefined },
				};
			},
		}),
	);
	pi.registerTool(
		defineTool({
			name: "a2a_deregister",
			label: "Deregister this agent",
			executionMode: "sequential", // Calls made together must take effect in the order written.
			description:
				"Leave the A2A network: remove this runtime's registration/grant and stop its listener. Pi keeps running. Safe to repeat.",
			parameters: Type.Object({}),
			async execute(_id, _params, signal) {
				if (stopping || changing) throw new Error("Registration state is changing; wait for it to finish");
				changing = true;
				work = registration.deregister(signal).then(async () => {
					await closeListener({ abort: false });
					updateTools();
				});
				try {
					await work;
					return {
						content: [{ type: "text", text: "This session is unregistered; listener stopped." }],
						details: undefined,
					};
				} finally {
					changing = false;
					work = undefined;
				}
			},
		}),
	);
	// Loading the package must not open a port or publish a session; registration owns both.
	pi.on("session_start", () => {
		updateTools();
	});
	pi.on("input", (event, ctx) => {
		// Typed text would steer the agent's turn by default. Queue it as the user's own turn instead.
		if (conversation?.answering && event.source !== "extension" && event.streamingBehavior !== "followUp") {
			pi.sendUserMessage(event.images?.length ? [{ type: "text", text: event.text }, ...event.images] : event.text, {
				deliverAs: "followUp",
				expandPromptTemplates: true,
			});
			ctx.ui.notify("Queued until the current agent message finishes", "info");
			return { action: "handled" };
		}
	});
	pi.on("message_start", (event) => {
		if (event.message.role === "user") conversation?.userMessage();
	});
	pi.on("message_end", (event) => {
		const message = event.message;
		if (message.role === "assistant")
			conversation?.assistant(
				message.content
					.filter((part) => part.type === "text")
					.map((part) => part.text)
					.join(""),
				message.stopReason,
			);
	});
	// agent_end can precede automatic retries; only settlement completes the caller's request.
	pi.on("agent_settled", (event) => conversation?.settled(event.aborted));
	pi.on("session_shutdown", async (_event, ctx) => {
		stopping = true;
		await work?.catch(() => undefined);
		await closeListener({ abort: true });
		try {
			await registration.deregister();
		} catch {
			ctx.ui.notify("A2A cleanup failed; a stale registration or team grant may remain in LiteLLM.", "warning");
		}
	});
	pi.registerCommand("hello", {
		description: "Check that the a2a-pi extension loaded",
		handler: async (_args, ctx) => {
			ctx.ui.notify("Hello from a2a-pi!", "info");
		},
	});
}

function registrationError(error: unknown): Error {
	const code = error instanceof Error ? error.message : "";
	const messages: Record<string, string> = {
		gateway_name_conflict: "Agent name already registered; not overwriting",
		gateway_agent_invalid:
			"Supply an agent name of letters, digits, - or _, a description, and skills with unique IDs",
		gateway_listener_invalid: "Registration requires a listener address the gateway can reach",
		gateway_registration_uncertain: "Registration result unclear; inspect the registry before retrying",
	};
	return new Error(
		messages[code] ?? `Registration failed (${code || "unknown error"}); inspect the registry before retrying`,
	);
}
