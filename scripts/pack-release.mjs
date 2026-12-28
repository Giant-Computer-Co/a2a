// Pack every built package, then prove each tarball installs and loads outside this repository.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { packages } from "./packages.mjs";

const out = resolve(".artifacts");
rmSync(out, { recursive: true, force: true });
mkdirSync(out);
const { devDependencies } = JSON.parse(readFileSync("package.json", "utf8"));

for (const { directory, manifest } of packages) {
	const stage = mkdtempSync(join(tmpdir(), "a2a-stage-"));
	const consumer = mkdtempSync(join(tmpdir(), "a2a-consumer-"));
	try {
		// npm does not bundle workspace packages, which are links in the root node_modules, so copy them into place.
		copyPackage(directory, manifest, stage);
		for (const name of manifest.bundleDependencies ?? []) {
			const bundled = packages.find((p) => p.manifest.name === name);
			copyPackage(bundled.directory, bundled.manifest, join(stage, "node_modules", name));
		}
		const [{ filename }] = JSON.parse(
			execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", out], {
				cwd: stage,
				encoding: "utf8",
			}),
		);
		const peers = Object.keys(manifest.peerDependencies ?? {}).map((name) => [name, devDependencies[name]]);
		const dependencies = Object.fromEntries([[manifest.name, `file:${join(out, filename)}`], ...peers]);
		writeFileSync(join(consumer, "package.json"), JSON.stringify({ private: true, type: "module", dependencies }));
		execFileSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: consumer, stdio: "pipe" });
		for (const path of Object.keys(manifest.exports)) {
			const name = manifest.name + path.slice(1);
			execFileSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(name)})`], {
				cwd: consumer,
				stdio: "pipe",
			});
			console.log(`${filename}: ${name} loads`);
		}
	} finally {
		rmSync(stage, { recursive: true, force: true });
		rmSync(consumer, { recursive: true, force: true });
	}
}

function copyPackage(directory, manifest, destination) {
	mkdirSync(destination, { recursive: true });
	for (const file of ["package.json", ...manifest.files]) {
		cpSync(join(directory, file), join(destination, file), { recursive: true });
	}
}
