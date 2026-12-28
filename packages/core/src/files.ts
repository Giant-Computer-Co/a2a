import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/** Expand a leading `~/`. Relative paths are refused: they would depend on where the process started. */
export function userPath(path: string): string {
	if (path.startsWith("~/")) return join(homedir(), path.slice(2));
	if (!isAbsolute(path)) throw new Error(`Use an absolute path or ~/: ${path}`);
	return path;
}

/** Read a small file only this user can read. Symbolic links are refused. */
export async function readPrivateFile(path: string): Promise<string> {
	try {
		const file = await open(userPath(path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const info = await file.stat();
			if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077 || info.size > 8192)
				throw new Error();
			const text = (await file.readFile("utf8")).trim();
			if (!text) throw new Error();
			return text;
		} finally {
			await file.close();
		}
	} catch {
		throw new Error(`Missing, empty or non-private file: ${path} (requires chmod 600)`);
	}
}
