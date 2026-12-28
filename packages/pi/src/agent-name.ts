import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { basename, dirname } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export function formatAgentName(machine: string, repo: string, branch: string, suffix: string): string {
	const part = (text: string, limit: number) =>
		text
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, limit)
			.replace(/-+$/g, "") || "unknown";
	return `${part(machine, 20)}-${part(repo, 24)}-${part(branch, 24)}-${suffix}`;
}

/** Resolve at registration, not load: names stay stable while work changes. */
export async function automaticAgentName(cwd: string): Promise<string> {
	const git = async (...args: string[]) =>
		(await exec("git", args, { cwd, timeout: 5000, maxBuffer: 64 * 1024 })).stdout.trim();
	let repo = basename(cwd);
	let branch = "no-git";
	try {
		// The common Git directory identifies the original repo, including in worktrees.
		const common = await git("rev-parse", "--path-format=absolute", "--git-common-dir");
		repo = basename(common) === ".git" ? basename(dirname(common)) : basename(common);
		branch = await git("symbolic-ref", "--quiet", "--short", "HEAD").catch(
			async () => `detached-${await git("rev-parse", "--short", "HEAD")}`,
		);
	} catch {
		/* Outside Git (or Git unavailable): use the working directory name. */
	}
	return formatAgentName(hostname().split(".")[0], repo, branch, randomBytes(4).toString("hex"));
}
