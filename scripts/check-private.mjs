// Refuse internal names (hosts, addresses, team IDs) in tracked files and commit messages.
// The patterns are themselves private: one regular expression per line, from A2A_PRIVATE_PATTERNS or the file
// ~/.config/a2a/private-patterns. Output names the file and line, never the matched text or pattern.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

let source = process.env.A2A_PRIVATE_PATTERNS;
if (!source) {
	try {
		source = readFileSync(`${homedir()}/.config/a2a/private-patterns`, "utf8");
	} catch {
		// Contributors and forks do not have the list; maintainers set A2A_REQUIRE_PRIVATE_PATTERNS=1.
	}
}
const patterns = (source ?? "")
	.split("\n")
	.filter((line) => line.trim())
	.map((line) => new RegExp(line.trim(), "i"));
if (!patterns.length) {
	console.log("Private-name check skipped: no patterns configured");
	process.exit(process.env.A2A_REQUIRE_PRIVATE_PATTERNS === "1" ? 1 : 0);
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const found = [];
const scan = (label, text) =>
	text.split("\n").forEach((line, index) => {
		if (patterns.some((pattern) => pattern.test(line))) found.push(`${label}:${index + 1}`);
	});
for (const file of git("ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0").filter(Boolean)) {
	scan(file, readFileSync(file, "utf8"));
}
try {
	scan("commit messages", git("log", "--format=%an %ae %cn %ce %B", process.env.A2A_HISTORY || "HEAD"));
} catch {
	// No commits yet.
}
if (found.length) {
	console.error(`Private names found:\n${found.join("\n")}`);
	process.exit(1);
}
console.log(`No private names found (${patterns.length} patterns)`);
