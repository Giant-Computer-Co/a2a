import { randomUUID } from "node:crypto";
import {
	type AgentCard,
	CancelTaskRequest,
	Message,
	Role,
	type SendMessageRequest,
	Task,
	TaskState,
	TaskStatusUpdateEvent,
} from "@a2a-js/sdk";
import { ContentTypeNotSupportedError, RequestMalformedError, UnsupportedOperationError } from "@a2a-js/sdk/errors";
import {
	type A2ARequestHandler,
	AgentEvent,
	type AgentExecutor,
	DefaultRequestHandler,
	type ExecutionEventBus,
	InMemoryTaskStore,
	ServerCallContext,
} from "@a2a-js/sdk/server";

const QUEUE_LIMIT = 10;

type Reply = (
	text: string,
	contextId: string | undefined,
	signal: AbortSignal,
) => Promise<{ text: string; contextId: string }>;

/** SDK owns task storage/lifecycle; this executor connects one shared visible pi conversation. */
export function sessionTasks(
	card: AgentCard,
	reply: Reply,
	isIdle: () => boolean,
	deliver: (message: Message, waiting: boolean) => string = (message) =>
		message.parts.map((part) => part.content?.value).join("\n"),
): { handler: A2ARequestHandler; close(): Promise<void> } {
	const contextId = randomUUID();
	const controllers = new Map<string, AbortController>();
	let queue: Promise<unknown> = Promise.resolve();
	// shortcut: polls for idleness while a message is queued; switch to a settlement notification if polling shows up.
	const replyWhenIdle = async (text: string, signal: AbortSignal) => {
		for (;;) {
			if (signal.aborted) throw new Error("Request canceled");
			if (isIdle()) {
				try {
					return await reply(text, undefined, signal);
				} catch (error) {
					// The visible user can start a turn between the check and submission; wait again rather than fail.
					if (!(error instanceof Error && error.message === "Pi is busy")) throw error;
				}
			}
			await new Promise((resolve) => setTimeout(resolve, 250));
		}
	};
	let closed = false;
	let created = 0;
	const status = (bus: ExecutionEventBus, id: string, state: TaskState, text?: string) => {
		bus.publish(
			AgentEvent.statusUpdate(
				TaskStatusUpdateEvent.fromJSON({
					taskId: id,
					contextId,
					status: {
						state,
						timestamp: new Date().toISOString(),
						message: text
							? Message.toJSON(
									Message.fromJSON({
										messageId: randomUUID(),
										role: "ROLE_AGENT",
										contextId,
										taskId: id,
										parts: [{ text }],
									}),
								)
							: undefined,
					},
					final: true,
				}),
			),
		);
	};
	const executor: AgentExecutor = {
		async execute(ctx, bus) {
			const controller = new AbortController();
			controllers.set(ctx.taskId, controller);
			bus.publish(
				AgentEvent.task(
					Task.fromJSON({
						id: ctx.taskId,
						contextId,
						status: { state: "TASK_STATE_WORKING", timestamp: new Date().toISOString() },
					}),
				),
			);
			try {
				const text = deliver(ctx.userMessage, ctx.request.configuration?.returnImmediately !== true);
				// One pi turn at a time, in arrival order: a queued message waits for earlier ones and for pi to be idle.
				const turn = queue.then(() => replyWhenIdle(text, controller.signal));
				queue = turn.catch(() => {});
				const answer = await turn;
				status(
					bus,
					ctx.taskId,
					controller.signal.aborted ? TaskState.TASK_STATE_CANCELED : TaskState.TASK_STATE_COMPLETED,
					controller.signal.aborted ? "Canceled after pi settled" : answer.text,
				);
			} catch {
				status(
					bus,
					ctx.taskId,
					controller.signal.aborted ? TaskState.TASK_STATE_CANCELED : TaskState.TASK_STATE_FAILED,
					controller.signal.aborted ? "Canceled after pi settled" : "Pi did not produce a complete answer",
				);
			} finally {
				controllers.delete(ctx.taskId);
			}
		},
		async cancelTask(id) {
			controllers.get(id)?.abort();
		},
	};
	class PiRequestHandler extends DefaultRequestHandler {
		override async sendMessage(
			params: SendMessageRequest,
			context: Parameters<DefaultRequestHandler["sendMessage"]>[1],
		) {
			const message = params.message;
			if (closed) throw new UnsupportedOperationError("Session is stopping");
			if (!message || message.role !== Role.ROLE_USER || !message.messageId || !message.parts.length)
				throw new RequestMalformedError("Expected a user text message");
			if (message.contextId && message.contextId !== contextId) throw new RequestMalformedError("Unknown contextId");
			if (
				message.parts.some(
					(part) => part.content?.$case !== "text" || (part.mediaType && part.mediaType !== "text/plain"),
				)
			)
				throw new ContentTypeNotSupportedError();
			const modes = params.configuration?.acceptedOutputModes;
			if (modes?.length && !modes.some((mode) => ["text/plain", "text/*", "*/*"].includes(mode)))
				throw new ContentTypeNotSupportedError();
			if (params.configuration?.taskPushNotificationConfig)
				throw new UnsupportedOperationError("Push notifications are not supported");
			if (!message.taskId && created >= 100)
				throw new UnsupportedOperationError("Task retention limit reached; deregister/register to reset");
			// A caller that waits for the answer is refused while pi is busy. A caller that returns immediately only needs
			// delivery, so its message is queued, up to a limit, and runs once pi is idle.
			const busy = controllers.size > 0 || !isIdle() || admitting > 0;
			if (busy && params.configuration?.returnImmediately !== true)
				throw new UnsupportedOperationError("Pi is busy");
			if (controllers.size + admitting >= QUEUE_LIMIT)
				throw new UnsupportedOperationError("Pi is busy; message queue is full");
			// Counted before the SDK's async task lookup so simultaneous sends see each other.
			admitting++;
			try {
				const result = await super.sendMessage({ ...params, message: { ...message, contextId } }, context);
				if (!message.taskId) created++;
				return result;
			} finally {
				admitting--;
			}
		}
	}
	let admitting = 0;
	const handler = new PiRequestHandler(card, new InMemoryTaskStore(), executor);
	return {
		handler,
		async close() {
			closed = true;
			// A task can finish by itself meanwhile, which makes canceling it an error.
			await Promise.allSettled(
				[...controllers.keys()].map((id) =>
					handler.cancelTask(CancelTaskRequest.fromJSON({ id }), new ServerCallContext()),
				),
			);
		},
	};
}
