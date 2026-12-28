import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { automaticAgentName, formatAgentName } from "../src/agent-name.ts";

test("names normalize components and fit gateway limits", () => {
	assert.equal(
		formatAgentName("My-Mac", "Pi_A2A", "feature/streaming", "12345678"),
		"my-mac-pi-a2a-feature-streaming-12345678",
	);
	const name = formatAgentName("x".repeat(100), "y".repeat(100), "z".repeat(100), "12345678");
	assert.ok(name.length <= 80);
	assert.match(name, /^[a-z0-9][a-z0-9-]+$/);
});

test("automatic names use common repository, worktree branch, detached commit and non-Git fallback", async () => {
	const root = mkdtempSync(join(tmpdir(), "a2a-names-"));
	const repo = join(root, "actual-repo");
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString().trim();
	try {
		git("init", "-b", "main", repo);
		git(
			"-C",
			repo,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"commit",
			"--allow-empty",
			"-m",
			"initial",
		);
		const worktree = join(root, "different-directory");
		git("-C", repo, "worktree", "add", "-b", "feature/streaming", worktree);
		assert.match(await automaticAgentName(worktree), /-actual-repo-feature-streaming-[0-9a-f]{8}$/);
		assert.match(await automaticAgentName(repo), /-actual-repo-main-[0-9a-f]{8}$/);
		assert.notEqual(await automaticAgentName(repo), await automaticAgentName(repo));
		git("-C", worktree, "checkout", "--detach");
		assert.match(await automaticAgentName(worktree), /-actual-repo-detached-[0-9a-f]+-[0-9a-f]{8}$/);
		assert.match(await automaticAgentName(root), /-no-git-[0-9a-f]{8}$/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
