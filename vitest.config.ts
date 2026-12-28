import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Tests import packages by name, as applications do, from their source.
const source = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
	test: { environment: "node", include: ["packages/*/test/**/*.test.ts"] },
	resolve: {
		alias: [
			{ find: /^@giant-computer\/a2a-core$/, replacement: source("./packages/core/src/index.ts") },
			{ find: /^@giant-computer\/a2a-durable$/, replacement: source("./packages/durable/src/index.ts") },
			{
				find: /^@giant-computer\/a2a-durable\/(host|litellm|send)$/,
				replacement: source("./packages/durable/src/$1.ts"),
			},
		],
	},
});
