import { readdirSync, readFileSync } from "node:fs";

/** Every published package, with its manifest. */
export const packages = readdirSync("packages").map((name) => ({
	name,
	directory: `packages/${name}`,
	manifest: JSON.parse(readFileSync(`packages/${name}/package.json`, "utf8")),
}));
