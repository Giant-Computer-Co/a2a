import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { AgentCard, Message, Role } from "@a2a-js/sdk";
import {
	ContentTypeNotSupportedError,
	PushNotificationNotSupportedError,
	RequestMalformedError,
	UnsupportedOperationError,
} from "@a2a-js/sdk/errors";
import {
	type A2ARequestHandler,
	JsonRpcTransportHandler,
	ServerCallContext,
	validateVersion,
} from "@a2a-js/sdk/server";
import { gatewayTaskTransport } from "./gateway-tasks.ts";
import { sessionTasks } from "./tasks.ts";
import { version } from "./version.ts";

export interface AgentIdentity {
	name: string;
	description: string;
	skills: Array<{ id: string; name: string; description: string; tags: string[] }>;
}

export async function startHelloServer(options: {
	token: string;
	host?: string;
	port?: number;
	advertisedOrigin?: string;
	localDocker?: boolean;
	tasks?: { isIdle(): boolean; deliver?(message: Message, waiting: boolean): string };
	reply?: (
		text: string,
		contextId: string | undefined,
		signal: AbortSignal,
	) => Promise<{ text: string; contextId: string }>;
}) {
	if (!/^[A-Za-z0-9_-]{32,256}$/.test(options.token)) {
		throw new Error("Use a random base64url token of at least 32 characters");
	}
	let baseUrl = "";
	let identity: AgentIdentity = {
		name: "a2a-pi-hello",
		description: options.reply
			? "Visible pi conversation; no streaming or tasks"
			: "Fixed hello reply; no model calls, streaming or tasks",
		skills: [
			{
				id: "conversation",
				name: "Conversation",
				description: "Replies using the visible pi session",
				tags: ["test"],
			},
		],
	};
	const card = () =>
		AgentCard.fromJSON({
			...identity,
			version,
			supportedInterfaces: [{ url: `${baseUrl}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
			capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: false },
			defaultInputModes: ["text/plain"],
			defaultOutputModes: ["text/plain"],
			securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } },
			securityRequirements: [{ schemes: { bearer: { list: [] } } }],
		});
	const getCard = () => AgentCard.toJSON(card()) as Record<string, unknown>;
	let tasks: ReturnType<typeof sessionTasks> | undefined;
	const server = createServer(async (req, res) => {
		const json = (status: number, body: unknown) => {
			res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
			res.end(JSON.stringify(body));
		};
		const supplied = Buffer.from(req.headers.authorization ?? "");
		const expected = Buffer.from(`Bearer ${options.token}`);
		if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
			req.resume();
			res.setHeader("www-authenticate", "Bearer");
			return json(401, { error: "Unauthorized" });
		}
		if (req.method === "GET" && req.url === "/.well-known/agent-card.json") {
			return json(200, getCard());
		}
		if (req.method !== "POST" || (req.url !== "/a2a" && !(options.tasks && req.url === "/"))) {
			req.resume();
			return json(404, { error: "Not found" });
		}
		if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? "")) {
			req.resume();
			return json(415, { error: "Expected application/json" });
		}
		const abort = new AbortController();
		res.on("close", () => {
			if (!res.writableFinished) abort.abort();
		});
		const context = new ServerCallContext({
			requestedVersion: typeof req.headers["a2a-version"] === "string" ? req.headers["a2a-version"] : "",
		});
		const checkVersion = () => validateVersion(context.requestedVersion, card(), "JSONRPC");
		const unsupported = () => {
			checkVersion();
			throw new UnsupportedOperationError();
		};
		const noPush = () => {
			checkVersion();
			throw new PushNotificationNotSupportedError();
		};
		// Implement the SDK interface without task storage; sessionReply owns admission and settlement.
		const handler: A2ARequestHandler = {
			getAgentCard: async () => card(),
			getAuthenticatedExtendedAgentCard: unsupported,
			sendMessageStream: unsupported,
			resubscribe: unsupported,
			getTask: unsupported,
			listTasks: unsupported,
			cancelTask: unsupported,
			createTaskPushNotificationConfig: noPush,
			getTaskPushNotificationConfig: noPush,
			listTaskPushNotificationConfigs: noPush,
			deleteTaskPushNotificationConfig: noPush,
			async sendMessage(params) {
				checkVersion();
				const message = params.message;
				if (!message || message.role !== Role.ROLE_USER || !message.messageId || !message.parts.length) {
					throw new RequestMalformedError("Expected a user message with text parts");
				}
				if (
					message.parts.some(
						(part) => part.content?.$case !== "text" || (part.mediaType && part.mediaType !== "text/plain"),
					)
				) {
					throw new ContentTypeNotSupportedError("Only text/plain parts are supported");
				}
				const outputModes = params.configuration?.acceptedOutputModes;
				if (
					outputModes?.length &&
					!outputModes.includes("text/plain") &&
					!outputModes.includes("text/*") &&
					!outputModes.includes("*/*")
				) {
					throw new ContentTypeNotSupportedError("Only text/plain output is supported");
				}
				// Spec §3.2.2: returnImmediately has no effect when returning a Message, not a Task.
				if (message.taskId || message.referenceTaskIds.length) unsupported();
				if (params.configuration?.taskPushNotificationConfig) noPush();
				const text = message.parts.map((part) => part.content?.value).join("\n");
				const reply = options.reply
					? await options.reply(text, message.contextId || undefined, abort.signal)
					: { text: "Hello from a2a-pi!", contextId: message.contextId || randomUUID() };
				return Message.fromJSON({
					role: "ROLE_AGENT",
					messageId: randomUUID(),
					contextId: reply.contextId,
					parts: [{ text: reply.text }],
				});
			},
		};
		try {
			const chunks: Buffer[] = [];
			let bytes = 0;
			for await (const chunk of req) {
				bytes += chunk.length;
				if (bytes > 16_384) {
					json(413, { error: "Request too large" });
					req.resume();
					return;
				}
				chunks.push(Buffer.from(chunk));
			}
			const text = Buffer.concat(chunks).toString("utf8");
			let response: Awaited<ReturnType<JsonRpcTransportHandler["handle"]>>;
			if (options.tasks && options.reply) {
				tasks ??= sessionTasks(card(), options.reply, options.tasks.isIdle, options.tasks.deliver);
				if (req.url === "/" && !req.headers["a2a-version"])
					response = await gatewayTaskTransport(tasks.handler)(text, context);
				else {
					checkVersion();
					response = await new JsonRpcTransportHandler(tasks.handler).handle(text, context);
				}
			} else response = await new JsonRpcTransportHandler(handler).handle(text, context);
			if (!res.destroyed) {
				// Streaming handlers above reject before yielding; only ordinary responses are served.
				if (Symbol.asyncIterator in response) throw new UnsupportedOperationError();
				json(200, response);
			}
		} catch (error) {
			if (!res.destroyed)
				json(200, { jsonrpc: "2.0", id: null, error: JsonRpcTransportHandler.mapToJSONRPCError(error) });
		}
	});
	server.requestTimeout = 10_000;
	server.headersTimeout = 5_000;
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port ?? 8787, options.host ?? "127.0.0.1", () => {
			server.off("error", reject);
			resolve();
		});
	});
	const address = server.address() as AddressInfo;
	baseUrl = options.localDocker
		? `http://host.docker.internal:${address.port}`
		: (options.advertisedOrigin ??
			`http://${address.family === "IPv6" ? `[${address.address}]` : address.address}:${address.port}`);
	let closing: Promise<void> | undefined;
	return {
		url: baseUrl,
		advertise: (origin: string) => {
			baseUrl = origin;
		},
		boundPort: address.port,
		getCard,
		setIdentity: (value: AgentIdentity) => {
			identity = value;
		},
		close: () => {
			closing ??= (async () => {
				await tasks?.close();
				await new Promise<void>((resolve) => {
					server.close(() => resolve());
					server.closeAllConnections();
				});
			})();
			return closing;
		},
	};
}
