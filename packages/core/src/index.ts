// Public entry point: what the A2A packages share.
export { createA2AClient, gatewayTarget, type SendResult } from "./client.ts";
export { type A2AConfig, bareOrigin, configPath, loadConfig, parseConfig } from "./config.ts";
export {
	type Credential,
	type CredentialProvider,
	cachedKey,
	commandProvider,
	createProvider,
	fileProvider,
	type KeyPurpose,
	type KeySource,
} from "./credentials.ts";
export {
	type Envelope,
	envelopeKey,
	maxHops,
	type ReplyAddress,
	readEnvelope,
	renderMessage,
	replyTarget,
} from "./envelope.ts";
export {
	type A2ATransport,
	type LiteLLMAgent,
	type LiteLLMConfig,
	type LiteLLMRegistration,
	type LiteLLMRegistry,
	liteLLMRegistry,
	liteLLMTaskHandler,
	reachableListener,
} from "./litellm.ts";
export { type Callback, sessionListener } from "./network.ts";
export { type OpenBaoAuth, type OpenBaoOptions, openBaoProvider } from "./openbao.ts";
