// Outbound A2A: a tool that lets a Durable agent message another agent through a gateway, such as LiteLLM.
import type { Context } from "@earendil-works/chord/context";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { createA2AClient, type ReplyAddress, replyTarget, type SendResult } from "@giant-computer/a2a-core";
import { A2ABinding, a2aTaskOf } from "./task.ts";

/** The gateway that routes `/a2a/<agent>/` to registered agents, and how to read the caller's gateway key. */
export type A2ASendOptions = {
	readonly gatewayUrl: string;
	/** Read at each send so the key stays out of the conversation and can rotate. */
	readonly gatewayKey: (signal?: AbortSignal, rejected?: string) => string | Promise<string>;
	/** This agent's registered name. Recipients see it and can reply; without it, they cannot. */
	readonly sender?: string;
	/** Restrict recipients, including replies; omitted: any agent the gateway routes. */
	readonly recipients?: readonly string[];
	/** Default `a2a_send_message`. Give the same name to `A2AHandler` as `replyTool`. */
	readonly name?: string;
	readonly description?: string;
	/**
	 * Called once per send attempt with its outcome, for the host's own records (a log, a copy of each message). Its
	 * errors are ignored: a failing observer must not turn a delivered message into an error the model would retry.
	 */
	readonly observe?: (outcome: A2ASendOutcome) => void;
};

/** What one send attempt did. The recipient's task ID is for the host; the model is not given it. */
export type A2ASendOutcome =
	| {
			readonly kind: "sent";
			readonly agent: string;
			readonly message: string;
			readonly messageId: string;
			readonly taskId?: string;
	  }
	| { readonly kind: "failed"; readonly agent: string; readonly message: string; readonly error: string };

/**
 * A model-callable tool that delivers a message to another agent and returns without waiting for an answer. No
 * automatic retry: a refused or failed send is the tool's error.
 */
export function a2aSendTool(options: A2ASendOptions) {
	const { sender } = options;
	// Checks the URL now, so a bad one fails at startup. A new client per send keeps no conversation between sends.
	const client = () => createA2AClient(options.gatewayUrl, options.gatewayKey, true);
	client();
	return defineTool({
		name: options.name ?? "a2a_send_message",
		description:
			options.description ??
			"Send a text message to another agent. Returns once the agent accepts it, without an answer; any reply arrives later as a new message. To answer a received message, pass its reply_to_message_id and omit agent.",
		parameters: obj({
			agent: opt(str({ description: "Name of the agent. Omit when replying." })),
			message: str(),
			reply_to_message_id: opt(str({ description: "The message-id of the received message being answered." })),
		}),
		// A rerun after a crash could deliver the message twice.
		replay: "unsafe",
		async execute({ agent: named, message, reply_to_message_id: replyTo }, api, context) {
			const { agent, hops } =
				replyTo === undefined
					? { agent: named, hops: 1 }
					: replyTarget(await replyAddress(replyTo, api, context), named);
			if (!agent?.trim() || !message.trim()) throw new Error("Agent and message are required");
			if (options.recipients && !options.recipients.includes(agent)) {
				throw new Error(`Not an allowed recipient: ${agent}`);
			}
			const observe = (outcome: A2ASendOutcome) => {
				try {
					options.observe?.(outcome);
				} catch {
					// See A2ASendOptions.observe.
				}
			};
			let sent: SendResult;
			try {
				sent = await client().send(agent, message, {
					envelope: { hops, ...(sender ? { sender } : {}), ...(replyTo ? { replyTo } : {}) },
					signal: AbortSignal.timeout(30_000),
				});
			} catch (error) {
				observe({ kind: "failed", agent, message, error: error instanceof Error ? error.message : String(error) });
				throw error;
			}
			const { messageId, taskId, text } = sent;
			observe({ kind: "sent", agent, message, messageId, ...(taskId ? { taskId } : {}) });
			const next = sender ? "Any reply will arrive as a new message." : "No reply can come back.";
			return {
				output: [{ type: "text", text: text ?? `Delivered to ${agent} (message ID ${messageId}). ${next}` }],
			};
		},
	});
}

/** Where a reply to a received message goes, from the message's stored task, so it survives restarts. */
async function replyAddress(
	messageId: string,
	api: ToolExecutionApi,
	context: Context,
): Promise<ReplyAddress | undefined> {
	const binding = await api.snapshot(A2ABinding, api.conversationId, messageId, context);
	if (binding?.taskId === undefined) return undefined;
	return a2aTaskOf(await api.getTask(binding.taskId, context), api.conversationId)?.input.replyAddress;
}
