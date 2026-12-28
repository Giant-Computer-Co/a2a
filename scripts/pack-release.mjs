// Pack every built package, then prove each tarball installs and loads outside this repository.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { packages } from "./packages.mjs";

const out = resolve(".artifacts");
rmSync(out, { recursive: true, force: true });
mkdirSync(out);
const { devDependencies } = JSON.parse(readFileSync("package.json", "utf8"));

for (const { directory, manifest } of packages) {
	const [{ filename }] = JSON.parse(
		execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", out], {
			cwd: directory,
			encoding: "utf8",
		}),
	);
	const consumer = mkdtempSync(join(tmpdir(), "a2a-consumer-"));
	try {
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
		rmSync(consumer, { recursive: true, force: true });
	}
}
