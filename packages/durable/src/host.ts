// Optional agent host: serves one agent definition as a persistent Durable conversation over A2A. It owns the agent's
// state directory, listener token, Harness, HTTP listener and shutdown. Hosts with other needs use A2AHandler directly.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { formatSkillsForPrompt, loadSkillsFromDir, ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
	createRegistry,
	type Extension,
	Harness,
	type HarnessOptions,
	type HarnessSettings,
	section,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { type LiteLLMRegistration, type LiteLLMRegistry, liteLLMTaskHandler } from "@giant-computer/a2a-core";
import { type A2ACard, A2AHandler } from "./handler.ts";
import { createA2AServer } from "./http.ts";
import { A2AExtension } from "./task.ts";

/** Who the agent is, as its Agent Card and its registration say. */
export type AgentIdentity = Pick<A2ACard, "name" | "description" | "version" | "skills">;

/** An agent to serve. */
export type AgentDefinition = AgentIdentity & {
	readonly instructions: string;
	/** Working directory of its tools. */
	readonly cwd: string;
	readonly maxTurns?: number;
	/** Its tools and hooks; none by default. */
	readonly extensions?: readonly Extension[];
	/** Pi skills, `<dir>/<name>/SKILL.md`, listed in the prompt. The agent needs a `read` tool to open them. */
	readonly skillsDir?: string;
};

export type AgentModel = { readonly provider: string; readonly modelId: string };

export type HostOptions = {
	/** Private directory for the conversation, listener token and registration. One per agent; created if missing. */
	readonly directory: string;
	readonly models: HarnessOptions["models"];
	readonly model: AgentModel;
	/** Default 0: any free port. Use a fixed port when the agent is registered with a gateway that outlives it. */
	readonly port?: number;
	/** Address callers reach, used in the Agent Card. Default loopback. */
	readonly host?: string;
	/** Address to listen on, when it differs from `host`. */
	readonly bind?: string;
	/** Name of an installed `a2aSendTool`, so the model sees who wrote and can reply. See `A2AHandlerOptions`. */
	readonly replyTool?: string;
	/** Default: tools one at a time, and a 60-second limit without model output. */
	readonly settings?: HarnessSettings;
	/** Durable's reports: faulted tasks, hook errors, storage failure. Default: standard error. */
	readonly onReport?: HarnessOptions["onReport"];
	readonly telemetry?: HarnessOptions["telemetry"];
};

export type RunningAgent = {
	readonly port: number;
	/** The origin a gateway forwards to. */
	readonly listener: string;
	/** Stops accepting messages, waits for accepted requests, then closes the conversation. Safe to repeat. */
	close(): Promise<void>;
};

/** Serve `agent` until `close()`. Its conversation continues on the next start with the same directory. */
export async function startAgent(agent: AgentDefinition, options: HostOptions): Promise<RunningAgent> {
	const { directory, model, host = "127.0.0.1", bind = host } = options;
	const token = listenerToken(directory);
	const registry = createRegistry();
	registry.install(A2AExtension);
	for (const extension of agent.extensions ?? []) registry.install(extension);
	if (agent.skillsDir) registry.install(skillsExtension(agent.skillsDir));
	const harness = await Harness.open(
		await openNodeSqliteStorage(join(directory, "durable.sqlite")),
		{
			models: options.models,
			registry,
			env: () => new NodeExecutionEnv({ cwd: agent.cwd }),
			settings: options.settings ?? { toolExecution: "sequential", stream: { timeoutMs: 60_000 } },
			onReport: options.onReport ?? ((report) => console.error(`${agent.name}: ${report.kind}:`, report.error)),
			telemetry: options.telemetry,
		},
		context,
	);
	let handler: A2AHandler | undefined;
	let server: ReturnType<typeof createA2AServer> | undefined;
	let closing: Promise<void> | undefined;
	const close = () => {
		closing ??= (async () => {
			// Stop accepting first. Accepted calls finish before the Harness closes, and response writes before we return.
			const httpClosed = new Promise<void>((resolve) => {
				if (!server) return resolve();
				server.close(() => resolve());
				server.closeAllConnections();
			});
			try {
				await handler?.close();
			} finally {
				try {
					await harness.close(context);
				} finally {
					await httpClosed;
				}
			}
		})();
		return closing;
	};
	try {
		const settings = { model, instructions: agent.instructions, maxTurns: agent.maxTurns };
		const conversation = await harness.root(context, { agent: settings });
		// Root options apply only when the conversation is created; refresh them on every start.
		await conversation.configure(settings, context);
		const { name, description, version, skills } = agent;
		handler = new A2AHandler({
			harness,
			conversation,
			card: { name, description, version, skills, url: "http://pending.invalid/a2a" },
			replyTool: options.replyTool,
		});
		server = createA2AServer(handler, { token, extraRoutes: { "/": liteLLMTaskHandler(handler) } });
		const listening = server;
		await new Promise<void>((resolve, reject) => {
			listening.once("error", reject).listen(options.port ?? 0, bind, resolve);
		});
		const { port } = listening.address() as AddressInfo;
		const listener = `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
		// The port is known only now; no request can have read the card yet.
		handler.card.supportedInterfaces[0].url = `${listener}/a2a`;
		harness.resume();
		return { port, listener, close };
	} catch (error) {
		// Keep the startup failure even if cleanup also fails.
		await close().catch(() => {});
		throw error;
	}
}

/** The token callers of the agent's listener present: created once, then read from the agent's directory. */
export function listenerToken(directory: string): string {
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const file = join(directory, "listener-token");
	const saved = readOptional(file);
	if (saved !== undefined) return saved.trim();
	const token = randomBytes(32).toString("base64url");
	writeFileSync(file, token, { mode: 0o600, flag: "wx" });
	return token;
}

/** Where a registration comes from: the agent's identity, its directory, and the origin the gateway forwards to. */
export type AgentRegistration = {
	readonly agent: AgentIdentity;
	readonly directory: string;
	readonly listener: string;
};

/**
 * Register an agent, or confirm the registration it has. The registration is saved in the agent's directory, so this can
 * be retried. It needs LiteLLM's administrative key: call it from operator code, never from a tool.
 */
export function publishAgent(registry: LiteLLMRegistry, registration: AgentRegistration): Promise<LiteLLMRegistration> {
	const file = registrationFile(registration);
	return registry.publish(described(registration), savedRegistration(file), (value) =>
		writeFileSync(file, `${JSON.stringify(value)}\n`, { mode: 0o600 }),
	);
}

/** Remove an agent's registration. It stays saved until that succeeds, so this can be retried. */
export async function withdrawAgent(registry: LiteLLMRegistry, registration: AgentRegistration): Promise<void> {
	const file = registrationFile(registration);
	await registry.withdraw(described(registration), savedRegistration(file));
	rmSync(file, { force: true });
}

/** Pi's configured models, after checking that `model` is available in them. */
export async function resolveModel(model: AgentModel): Promise<ModelRuntime> {
	const models = await ModelRuntime.create();
	if (!(await models.getAvailable(model.provider)).some(({ id }) => id === model.modelId)) {
		throw new Error(`${model.provider}/${model.modelId} is unavailable; check Pi's /login and /model`);
	}
	return models;
}

/** Lists skills in the prompt. An invalid skill fails startup, not a later run. */
function skillsExtension(dir: string): Extension {
	const { skills, diagnostics } = loadSkillsFromDir({ dir, source: "agent" });
	if (diagnostics.length) throw new Error(`Invalid skills in ${dir}: ${diagnostics.map((d) => d.message).join("; ")}`);
	const prompt = formatSkillsForPrompt(skills, "read");
	return { name: "skills", sections: [section("skills", () => prompt || undefined, { tag: false })] };
}

const registrationFile = ({ directory }: AgentRegistration) => join(directory, "registration.json");

function described({ agent, directory, listener }: AgentRegistration) {
	const { name, description, version, skills } = agent;
	return { name, description, version, skills, listener, token: listenerToken(directory) };
}

/** Earlier hosts saved `null` after a withdrawal. */
const savedRegistration = (file: string): LiteLLMRegistration | undefined =>
	JSON.parse(readOptional(file) ?? "null") ?? undefined;

function readOptional(file: string): string | undefined {
	try {
		return readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return undefined;
	}
}
