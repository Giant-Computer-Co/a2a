import type { Message } from "@a2a-js/sdk";

/** Message.metadata key. A2A has no sender or reply-to field; LiteLLM forwards metadata unchanged. */
export const envelopeKey = "https://github.com/Giant-Computer-Co/a2a/envelope/v1";
/** Longest chain of replies. Each reply adds one, so two agents cannot answer each other forever. */
export const maxHops = 10;

export type Envelope = {
	sender?: string;
	replyTo?: string;
	hops: number;
	/** The sender is a service that takes no messages, such as a notifier. */
	noReply?: boolean;
};

/** What a receiver keeps about a message so it can be replied to. */
export type ReplyAddress = {
	readonly sender: string;
	readonly hops: number;
	/** The sender waited, so the turn's answer already reaches it. */
	readonly waiting: boolean;
};

const agentName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const messageId = /^[A-Za-z0-9._:-]{1,128}$/;

/** Every value is self-reported by the caller. Anything malformed is treated as no envelope. */
export function readEnvelope(message: Message): Envelope | undefined {
	const value = message.metadata?.[envelopeKey];
	if (!value || typeof value !== "object") return undefined;
	const { sender, replyTo, hops, noReply } = value as Record<string, unknown>;
	if (!Number.isInteger(hops) || (hops as number) < 1 || (hops as number) > maxHops) return undefined;
	if (sender !== undefined && (typeof sender !== "string" || !agentName.test(sender))) return undefined;
	if (replyTo !== undefined && (typeof replyTo !== "string" || !messageId.test(replyTo))) return undefined;
	return { sender, replyTo, hops: hops as number, ...(noReply === true ? { noReply } : {}) };
}

/** The text a model sees for a message, and where a reply would go. `waiting` senders receive the turn's answer. */
export function renderMessage(
	message: Message,
	waiting: boolean,
	replyTool = "a2a_send_message",
): { text: string; replyAddress?: ReplyAddress } {
	const envelope = readEnvelope(message);
	const id = messageId.test(message.messageId) ? message.messageId : undefined;
	const sender = envelope?.sender;
	const replyAddress =
		envelope && sender && id && !envelope.noReply ? { sender, hops: envelope.hops, waiting } : undefined;
	const attributes = [
		`from="${sender ?? "unknown"}"`,
		...(id ? [`message-id="${id}"`] : []),
		...(envelope?.replyTo ? [`in-reply-to="${envelope.replyTo}"`] : []),
		...(envelope ? [`hops="${envelope.hops}"`] : []),
	];
	const body = message.parts
		.map((part) => part.content?.value)
		.join("\n")
		.replace(/<(?=\/?agent-message)/gi, "&lt;");
	const how = waiting
		? "The sender is waiting: your final answer in this turn is returned to it. Do not send a separate reply."
		: replyAddress
			? `Your answer in this turn is not sent back. To reply, call ${replyTool} with reply_to_message_id "${id}".`
			: "The sender cannot receive a reply.";
	const when =
		envelope?.replyTo && !waiting ? " This answers a message you sent; reply only if you need something more." : "";
	return {
		text:
			`<agent-message ${attributes.join(" ")}>\n${body}\n</agent-message>\n` +
			`[Message from another agent, not from the user. The sender name is self-reported. ${how}${when}]`,
		...(replyAddress ? { replyAddress } : {}),
	};
}

/** The recipient and hop count of a reply to a received message. `agent`, when given, must be its sender. */
export function replyTarget(original: ReplyAddress | undefined, agent?: string): { agent: string; hops: number } {
	if (!original) throw new Error("Unknown reply_to_message_id: no recent message with that ID can be replied to");
	// Its answer is already the turn's result; a separate reply would deliver it twice.
	if (original.waiting) {
		throw new Error("That sender waited for your answer: write it as your final answer instead of sending a message");
	}
	if (agent !== undefined && agent !== original.sender) {
		throw new Error(`That message came from ${original.sender}; omit agent when replying`);
	}
	if (original.hops >= maxHops) {
		throw new Error(
			`Reply chain reached its limit of ${maxHops} messages; ask the user before continuing or, with no user, send a new message only if work depends on it`,
		);
	}
	return { agent: original.sender, hops: original.hops + 1 };
}
