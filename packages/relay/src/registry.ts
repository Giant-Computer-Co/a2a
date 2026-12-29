// The relay's registry: registered agents and the team's discovery grants, kept in one private JSON file or in memory.
import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";

/** A registration as `liteLLMRegistry` sends and reads it, plus the relay's ID. */
export type AgentRecord = {
	readonly agent_id: string;
	readonly agent_name: string;
	readonly agent_card_params: Readonly<Record<string, unknown>> & { readonly url: string };
	readonly static_headers: Readonly<Record<string, string>>;
};

export type NewAgent = Omit<AgentRecord, "agent_id">;

type Stored = { readonly agents: readonly AgentRecord[]; readonly grants: readonly string[] };

export type Registry = {
	list(): readonly AgentRecord[];
	byName(name: string): AgentRecord | undefined;
	add(agent: NewAgent): Promise<AgentRecord>;
	/** Replace an agent's card fields. Its name and token stay. */
	update(id: string, card: AgentRecord["agent_card_params"]): Promise<AgentRecord | undefined>;
	remove(id: string): Promise<boolean>;
	grants(): readonly string[];
	setGrants(agents: readonly string[]): Promise<void>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function parse(text: string): Stored {
	const data: unknown = JSON.parse(text);
	if (!isRecord(data) || !Array.isArray(data.agents) || !Array.isArray(data.grants))
		throw new Error("unexpected shape");
	return { agents: data.agents as AgentRecord[], grants: data.grants as string[] };
}

/**
 * Open the registry at `file`, or in memory without one. A missing file is an empty registry; an unreadable one refuses
 * to start rather than forget every agent.
 */
export async function openRegistry(file?: string): Promise<Registry> {
	let state: Stored = { agents: [], grants: [] };
	try {
		if (file) state = parse(await readFile(file, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT")
			throw new Error(`Cannot read the relay registry at ${file}: ${(error as Error).message}`);
	}

	// Write a temporary file and rename it over the old one, so a crash leaves the previous registry intact.
	let writing = Promise.resolve();
	const save = (next: Stored) => {
		state = next;
		if (!file) return writing;
		// A failed write is reported to its own caller only.
		writing = writing
			.catch(() => {})
			.then(async () => {
				const temporary = `${file}.${process.pid}.tmp`;
				await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
				await rename(temporary, file);
			});
		return writing;
	};

	return {
		list: () => state.agents,
		byName: (name) => state.agents.find((agent) => agent.agent_name === name),
		async add(agent) {
			if (state.agents.some((existing) => existing.agent_name === agent.agent_name)) {
				throw new Error(`${agent.agent_name} is already registered`);
			}
			const record = { ...agent, agent_id: randomUUID() };
			await save({ ...state, agents: [...state.agents, record] });
			return record;
		},
		async update(id, card) {
			const agent = state.agents.find((existing) => existing.agent_id === id);
			if (!agent) return undefined;
			const record = { ...agent, agent_card_params: card };
			await save({ ...state, agents: state.agents.map((existing) => (existing === agent ? record : existing)) });
			return record;
		},
		async remove(id) {
			if (!state.agents.some((agent) => agent.agent_id === id)) return false;
			await save({ ...state, agents: state.agents.filter((agent) => agent.agent_id !== id) });
			return true;
		},
		grants: () => state.grants,
		setGrants: (agents) => save({ ...state, grants: [...agents] }),
	};
}
