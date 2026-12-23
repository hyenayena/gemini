import type {Logger} from '../../../src/api.js';
import type {ToolResult, ToolSpec} from './console.js';
import {isPassReply, type ChatProfile, type ProfileLine, type UiEvent} from './deps/chat.js';

// A module chat (a chat profile): the chat's Gemini is the moderator, and its only tools call the profile's characters,
// each a Gemini of its own with no tools. The calls are shown the way the chat shows Claude Code's agents.

// The folder of module chats holds no project config, so no other server can take this name.
export const TABLE_SERVER = 'yenatable';
export const TABLE_TOOLS = ['Agent', 'SendMessage'] as const;

export const DEFAULT_TURN_CALLS = 3;
const USER_TEXT_CAP = 8000;
const LINE_TEXT_CAP = 2000;
const TABLE_LINES = 8;
const INPUT_CAP = 16 * 1024;

const cap = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

// A character's line is one row, so a line break inside it cannot fake another speaker's row.
const LINE_BREAKS = new RegExp('\\s*[\\r\\n\\u0085\\u2028\\u2029]+\\s*', 'g');
const oneRow = (text: string): string => text.replace(LINE_BREAKS, ' / ').trim();

// What a character is told: the user's words and what the others said since.
export function composeInput(userText: string, lines: readonly ProfileLine[], labels: Record<string, string>): string {
	const head = `The user says:\n${cap(userText, USER_TEXT_CAP)}`;
	const rows = lines.slice(-TABLE_LINES).map(l => `${labels[l.agent] ?? l.agent}: ${cap(oneRow(l.text), LINE_TEXT_CAP)}`);
	const build = (): string => (rows.length === 0 ? head : `${head}\n\nSaid at the table since then:\n${rows.join('\n')}`);
	while (rows.length > 0 && build().length > INPUT_CAP) rows.shift();
	return build();
}

export type Voice = {ask(text: string, signal?: AbortSignal): Promise<string>; close(): void};

export type Table = {
	readonly tools: ToolSpec[];
	// The user wrote: a new round.
	sent(text: string): void;
	call(tool: string, args: Record<string, unknown>, signal: AbortSignal, ui: (event: UiEvent) => void): Promise<ToolResult>;
	close(): void;
};

// Throws when the profile asks for more than this module can give.
export function checkTools(profile: Pick<ChatProfile, 'mainTools'>): void {
	const other = profile.mainTools.filter(t => t !== 'Task' && !(TABLE_TOOLS as readonly string[]).includes(t));
	if (other.length > 0) throw new Error(`Gemini runs module chats only with the tools Agent and SendMessage, not ${other.join(', ')}`);
}

const toolSpecs = (profile: ChatProfile): ToolSpec[] => {
	const names = Object.keys(profile.agents);
	const specs: ToolSpec[] = [];
	if (names.length === 0) return specs;
	if (profile.mainTools.some(t => t === 'Agent' || t === 'Task')) {
		specs.push({
			name: 'Agent',
			description: `Calls an agent that has not spoken in this conversation yet. The agents:\n${names.map(n => `- ${n}: ${profile.agents[n]!.description}`).join('\n')}`,
			inputSchema: {
				type: 'object',
				properties: {subagent_type: {type: 'string', enum: names, description: 'The name of the agent'}, prompt: {type: 'string', description: 'What it is told'}},
				required: ['subagent_type', 'prompt'],
			},
		});
	}
	if (profile.mainTools.includes('SendMessage')) {
		specs.push({
			name: 'SendMessage',
			description: 'Speaks again to an agent that was called before; it remembers the conversation.',
			inputSchema: {
				type: 'object',
				properties: {to: {type: 'string', enum: names, description: 'The name of the agent'}, message: {type: 'string', description: 'What it is told'}},
				required: ['to', 'message'],
			},
		});
	}
	return specs;
};

export function createTable(deps: {
	profile: ChatProfile;
	voice: (agent: string) => Voice;
	redact: (text: string) => string;
	log: Logger;
	now?: () => number;
}): Table {
	const {profile, log} = deps;
	const now = deps.now ?? Date.now;
	const names = Object.keys(profile.agents);
	const labels = Object.fromEntries(Object.entries(profile.agents).map(([name, a]) => [name, a.label]));
	const limit = profile.turnAgentCalls ?? DEFAULT_TURN_CALLS;
	const byTurn = profile.agentInput === 'turn';
	const tools = toolSpecs(profile);
	const voices = new Map<string, Voice>();
	let seq = 0;
	let round = 0;
	let userText: string | undefined;
	let calls = 0;
	let lines: ProfileLine[] = [];
	let called = new Set<string>();

	const refuse = (text: string): ToolResult => ({content: [{type: 'text', text}], isError: true});

	return {
		tools,
		sent: text => {
			round++;
			userText = text;
			calls = 0;
			lines = [];
			called = new Set();
		},
		call: async (tool, args, signal, ui) => {
			const again = tool === 'SendMessage';
			const agent = again ? args['to'] : args['subagent_type'];
			if (!tools.some(t => t.name === tool)) return refuse(`This chat's tools are limited to ${profile.mainTools.join(', ')}`);
			if (typeof agent !== 'string' || !names.includes(agent)) return refuse(`Only these agents are available: ${names.join(', ')}`);
			if (userText === undefined) return refuse("Wait for the user's message");
			// With the same input a second call would only repeat the line.
			if (byTurn && called.has(agent)) return refuse(`${labels[agent]} was already called for this message; do not call them again before the user writes`);
			if (calls >= limit) return refuse(`The limit of ${limit} agent calls for this message is reached; answer the user now`);
			const own = args[again ? 'message' : 'prompt'];
			const text = byTurn ? composeInput(userText, lines.filter(l => l.agent !== agent), labels) : typeof own === 'string' ? cap(own, INPUT_CAP) : '';
			if (text.trim() === '') return refuse(`Say what ${agent} is told`);
			calls++;
			called.add(agent);
			const at = round;
			const id = `agent-${++seq}`;
			const startedAt = now();
			ui({kind: 'tool-use', toolUseId: id, name: tool, input: again ? {to: agent, message: text} : {subagent_type: agent, prompt: text, description: labels[agent]}, at: startedAt});
			const ended = (isError: boolean, result: string): ToolResult => {
				ui({kind: 'tool-result', toolUseId: id, isError, text: result, durationMs: Math.max(0, now() - startedAt)});
				return {content: [{type: 'text', text: result}], ...(isError && {isError: true})};
			};
			let voice = voices.get(agent);
			if (!voice) voices.set(agent, (voice = deps.voice(agent)));
			try {
				const line = await voice.ask(text, signal);
				if (line === '') {
					called.delete(agent);
					return ended(true, `${labels[agent]} gave no answer`);
				}
				if (at === round && !(profile.passWord !== undefined && isPassReply(line, profile.passWord))) lines.push({agent, text: line});
				ui({kind: 'agent-message', agentId: id, items: [{type: 'text', text: line}]});
				return ended(false, line);
			} catch (err) {
				// It said nothing, so it may be called again.
				called.delete(agent);
				log.warn('agent did not answer', {errClass: err instanceof Error ? err.name : typeof err});
				return ended(true, signal.aborted ? 'Interrupted' : `${labels[agent]} did not answer: ${deps.redact(err instanceof Error ? err.message : String(err))}`);
			}
		},
		close: () => {
			for (const v of voices.values()) v.close();
			voices.clear();
		},
	};
}
