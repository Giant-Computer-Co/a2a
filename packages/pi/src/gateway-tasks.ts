import { LegacyJsonRpcTransportHandler } from "@a2a-js/sdk/compat/v0_3/server";
import { type A2ARequestHandler, JsonRpcTransportHandler, type ServerCallContext } from "@a2a-js/sdk/server";

/** Internal authenticated registry-base ingress; public discovery remains native 1.0. */
export function gatewayTaskTransport(handler: A2ARequestHandler) {
	const native = new JsonRpcTransportHandler(handler);
	const compatibility = new LegacyJsonRpcTransportHandler(handler);
	return async (text: string, context: ServerCallContext) => {
		// shortcut: LiteLLM forwards task controls to its discovery base with compatibility methods.
		// Remove when deployed upstream passes native probes: https://github.com/BerriAI/litellm/pull/44769
		let body: { id?: string | number | null; method?: string };
		try {
			body = JSON.parse(text);
		} catch {
			return compatibility.handle(text, context);
		}
		// SDK compatibility dispatch has no tasks/list; its fields already match native ListTasks.
		if (body?.method === "tasks/list") return native.handle({ ...body, method: "ListTasks" }, context);
		if (!["tasks/get", "tasks/cancel"].includes(body?.method ?? "")) {
			return native.handle(
				{ jsonrpc: "2.0", id: body?.id ?? null, method: "UnsupportedGatewayOperation", params: {} },
				context,
			);
		}
		return compatibility.handle(body, context);
	};
}
