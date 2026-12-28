// All packages release together: one version, exact dependencies, and a changelog entry.
import { existsSync, readFileSync } from "node:fs";
import { packages } from "./packages.mjs";

const problems = [];
const version = packages[0].manifest.version;
const root = JSON.parse(readFileSync("package.json", "utf8"));
const exact = /^\d+\.\d+\.\d+$/;

for (const { directory, manifest } of packages) {
	if (manifest.version !== version) problems.push(`${manifest.name} is ${manifest.version}, expected ${version}`);
	const source = `${directory}/src/version.ts`;
	if (existsSync(source) && !readFileSync(source, "utf8").includes(`version = "${version}"`)) {
		problems.push(`${source} does not say ${version}`);
	}
}
for (const [owner, manifest] of [["root", root], ...packages.map((p) => [p.manifest.name, p.manifest])]) {
	for (const [name, range] of Object.entries({ ...manifest.dependencies, ...manifest.devDependencies })) {
		const internal = packages.some((p) => p.manifest.name === name);
		if (internal && range !== version) problems.push(`${owner}: ${name} is ${range}, expected ${version}`);
		if (!exact.test(range)) problems.push(`${owner}: ${name} must be an exact version, not ${range}`);
	}
}
const released = /^## \[(\d[^\]]*)\]/m.exec(readFileSync("CHANGELOG.md", "utf8"))?.[1];
if (released !== version) problems.push(`CHANGELOG.md starts at ${released}, expected ${version}`);

if (problems.length) {
	console.error(problems.join("\n"));
	process.exit(1);
}
console.log(`${packages.length} packages at ${version}`);
