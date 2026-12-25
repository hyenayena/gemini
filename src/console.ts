import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {createServer, type IncomingMessage, type ServerResponse} from 'node:http';
import type {AddressInfo} from 'node:net';
import type {CommandBridge, CommandConfirmRequest, CommandRunResult, CommandRunStatus, Logger} from '../../../src/api.js';
import {makeScrub} from './deps/chat.js';
import {
	BATCH_MAX_LINES,
	COMMAND_TOOLS,
	createOutputStore,
	formatBatchResult,
	formatCommandList,
	formatCommandTree,
	formatRunResult,
	GREP_MAX_PATTERN,
	missingOutputText,
	needsBuffer,
	previewOutput,
	READ_MAX_LINES,
	readOutput,
	type OutputStore,
} from './kit.js';
import {SKILL_TOOL, type Skills} from './skills.js';

// Yena's console commands as tools of the chat: an MCP server on the loopback interface, one per start of the CLI,
// named in session/new. The same three tools the claude module gives, one that changes the user's instructions and one
// that reads yena's skills, which the CLI's own tools cannot reach.

export const EDIT_TOOL = 'edit_instructions';
export const CONSOLE_TOOLS = ['list_commands', 'run_command', 'read_output', EDIT_TOOL, SKILL_TOOL] as const;
export type ConsoleTool = (typeof CONSOLE_TOOLS)[number];
export const isConsoleTool = (v: string): v is ConsoleTool => (CONSOLE_TOOLS as readonly string[]).includes(v);

// Under the CLI's own limit for a tool call (10 minutes at the least).
export const CONSOLE_TIMEOUT_MS = 590_000;
// The CLI drops a call whose answer stays silent for a minute; a comment line keeps it.
const KEEPALIVE_MS = 10_000;
const MAX_BODY = 1024 * 1024;
const MAX_LINE = 4096;
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

export const commandKey = (req: Pick<CommandConfirmRequest, 'command' | 'subcommand'>): string =>
	req.subcommand === undefined ? req.command : `${req.command} ${req.subcommand}`;

// Lines that start or feed another assistant, change the account or hand data out are asked every time.
const ASK_EVERY_TIME = new Set(['claude tier', 'chat start', 'chat send', 'export']);
export const neverAlways = (key: string): boolean => key === 'claude auth' || key.startsWith('claude auth ') || ASK_EVERY_TIME.has(key);

// A tool as tools/list names it.
export type ToolSpec = {name: string; description: string; inputSchema: unknown; annotations?: Record<string, unknown>};

export type ToolResult = {content: {type: 'text'; text: string}[]; isError?: boolean};
type Args = Record<string, unknown>;

export type ConsoleToolsDeps = {
	bridge: CommandBridge;
	redact: (s: string) => string;
	log: Logger;
	// The user's answer to a command that needs one.
	confirm: (req: CommandConfirmRequest, signal: AbortSignal) => Promise<boolean>;
	outputs?: OutputStore;
	now?: () => number;
};

export type ConsoleTools = {call(name: Exclude<ConsoleTool, typeof EDIT_TOOL | typeof SKILL_TOOL>, args: Args, signal: AbortSignal): Promise<ToolResult>};

type LineOutcome = {line: string; status: CommandRunStatus | 'skipped'; text: string};

const isRecord = (v: unknown): v is Args => typeof v === 'object' && v !== null && !Array.isArray(v);
const isLine = (v: unknown): v is string => typeof v === 'string' && v.length <= MAX_LINE;
const intIn = (v: unknown, max: number): boolean => v === undefined || (Number.isInteger(v) && (v as number) >= 1 && (v as number) <= max);

export function createConsoleTools(deps: ConsoleToolsDeps): ConsoleTools {
	const {bridge, log} = deps;
	const scrub = makeScrub(deps.redact);
	const outputs = deps.outputs ?? createOutputStore();
	const now = deps.now ?? Date.now;
	const text = (s: string, isError: boolean): ToolResult => ({content: [{type: 'text', text: scrub(s)}], ...(isError && {isError: true})});

	const list = (args: Args): ToolResult => {
		const path = typeof args['command'] === 'string' ? args['command'].slice(0, 200).trim() : '';
		if (path === '') return text(formatCommandList(bridge.list()), false);
		const tree = formatCommandTree(bridge.list(), path);
		return text(tree.text, !tree.found);
	};

	const shown = (result: CommandRunResult): string => {
		const body = scrub(result.output);
		const stored = needsBuffer(body) ? outputs.put(body) : undefined;
		if (!stored) return formatRunResult(result);
		return formatRunResult({...result, output: previewOutput(stored, {truncated: result.truncated}), truncated: false});
	};

	const run = async (args: Args, signal: AbortSignal): Promise<ToolResult> => {
		const single = args['command'] !== undefined;
		if (single === (args['commands'] !== undefined)) return text('Give either command or commands.', true);
		const lines: unknown[] = single ? [args['command']] : Array.isArray(args['commands']) ? args['commands'] : [];
		if (lines.length === 0 || lines.length > BATCH_MAX_LINES || !lines.every(isLine)) {
			return text(`Give 1 to ${BATCH_MAX_LINES} command lines of up to ${MAX_LINE} characters.`, true);
		}
		const stopOnError = args['stopOnError'] !== false;
		const started = now();
		const outcomes: LineOutcome[] = [];
		let skip: string | undefined;
		for (const raw of lines) {
			const line = raw.trim();
			const left = started + CONSOLE_TIMEOUT_MS - now();
			if (skip === undefined && signal.aborted) skip = 'not run: the call was aborted';
			if (skip === undefined && left < 1000) skip = 'not run: the batch ran out of time';
			if (skip !== undefined) {
				outcomes.push({line, status: 'skipped', text: skip});
				continue;
			}
			let outcome: LineOutcome;
			if (line === '' || line.includes('\0')) {
				outcome = {line, status: 'invalid', text: 'The command is empty or invalid.'};
			} else {
				try {
					const result = await bridge.run({line, caller: 'yena', confirm: req => deps.confirm(req, signal), timeoutMs: left, signal});
					outcome = {line, status: result.status, text: shown(result)};
				} catch (err) {
					log.warn('console tool failed', {tool: 'run_command', errClass: err instanceof Error ? err.name : typeof err});
					outcome = {line, status: 'error', text: 'The console command failed to run.'};
				}
			}
			outcomes.push(outcome);
			if (outcome.status === 'aborted') skip = 'not run: the call was aborted';
			else if (stopOnError && outcome.status !== 'ok') skip = 'not run: an earlier line failed';
		}
		log.debug('console tool', {tool: 'run_command', lines: lines.length, ran: outcomes.filter(o => o.status !== 'skipped').length, ms: now() - started});
		return text(single ? outcomes[0]!.text : formatBatchResult(outcomes), outcomes.some(o => o.status !== 'ok'));
	};

	const read = (args: Args): ToolResult => {
		const {id, from, lines, grep} = args;
		if (typeof id !== 'string' || id.length > 32) return text('Give the id of a kept output.', true);
		if (!intIn(from, Number.MAX_SAFE_INTEGER) || !intIn(lines, READ_MAX_LINES)) return text(`from starts at 1; lines is 1 to ${READ_MAX_LINES}.`, true);
		if (grep !== undefined && (typeof grep !== 'string' || grep.length > GREP_MAX_PATTERN)) return text(`grep is a pattern of up to ${GREP_MAX_PATTERN} characters.`, true);
		const stored = outputs.get(id);
		if (!stored) return text(missingOutputText(id), true);
		const got = readOutput(stored, {
			...(from !== undefined && {from: from as number}),
			...(lines !== undefined && {lines: lines as number}),
			...(grep !== undefined && {grep}),
		});
		return text(got.text, got.isError);
	};

	return {
		call: async (name, args, signal) => {
			try {
				if (name === 'list_commands') return list(args);
				if (name === 'read_output') return read(args);
				return await run(args, signal);
			} catch (err) {
				log.warn('console tool failed', {tool: name, errClass: err instanceof Error ? err.name : typeof err});
				return text('The console tool failed.', true);
			}
		},
	};
}

// --- the MCP server

const editSpec = (alias: string): ToolSpec => ({
	name: EDIT_TOOL,
	description: `Changes ${alias}, the user's standing instructions, which every assistant of yena shares: replaces old_string, which must be there exactly once, with new_string. Use it only when the user asks for the change. New chats get the new text.`,
	inputSchema: {
		type: 'object',
		properties: {
			old_string: {type: 'string', description: 'The exact text to replace; empty only while there are no instructions.'},
			new_string: {type: 'string', description: 'The text to put in its place.'},
		},
		required: ['old_string', 'new_string'],
		additionalProperties: false,
	},
	annotations: {destructiveHint: true},
});

const skillSpec = (list: string): ToolSpec => ({
	name: SKILL_TOOL,
	description: `Reads one of yena's skills: instructions for a particular task. When a task fits a skill, read it first and follow it. The skills:\n${list}`,
	inputSchema: {
		type: 'object',
		properties: {
			name: {type: 'string', description: 'The name of the skill.'},
			file: {type: 'string', description: 'Another file of the skill that its text points to, as a path inside the skill; leave it out for the skill itself.'},
		},
		required: ['name'],
		additionalProperties: false,
	},
	annotations: {readOnlyHint: true},
});

// Reading asks nobody: it is text the user or a module put there for the models.
export function callSkill(skills: Skills | undefined, args: Args): ToolResult {
	const {name, file} = args;
	const fail = (text: string): ToolResult => ({content: [{type: 'text', text}], isError: true});
	if (typeof name !== 'string' || (file !== undefined && typeof file !== 'string')) return fail('Give the name of a skill.');
	const text = skills?.read(name, file || undefined);
	if (text !== undefined) return {content: [{type: 'text', text}]};
	const list = skills?.list();
	return fail(file ? 'The skill has no such file.' : list === undefined ? 'There are no skills.' : `There is no such skill. The skills:\n${list}`);
}

// alias: the name the model knows the instructions by, when the chat may change them; skills: their list, if any.
export const consoleToolSpecs = (alias?: string, skills?: string): ToolSpec[] => [
	...(['list_commands', 'run_command', 'read_output'] as const).map(name => ({
		...COMMAND_TOOLS[name],
		annotations: name === 'run_command' ? {destructiveHint: true} : {readOnlyHint: true},
	})),
	...(alias === undefined ? [] : [editSpec(alias)]),
	...(skills === undefined ? [] : [skillSpec(skills)]),
];

export type McpServerEntry = {type: 'http'; name: string; url: string; headers: {name: string; value: string}[]};

export type ConsoleServer = {
	// What session/new and session/load take in mcpServers.
	readonly entry: McpServerEntry;
	// Settles when the CLI has asked for the tools: before that a message would find none.
	readonly listed: Promise<void>;
	// Ends the calls that run now (an interrupted turn); the server stays.
	abort(): void;
	close(): void;
};

// A new name for every start: a project's own config could name an MCP server too, and must not pass for this one.
export const consoleServerName = (): string => `yena${randomBytes(4).toString('hex')}`;

const digest = (s: string): Buffer => createHash('sha256').update(s).digest();

class TooLarge extends Error {}

const readBody = async (req: IncomingMessage): Promise<string> => {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req as AsyncIterable<Buffer>) {
		size += chunk.length;
		if (size > MAX_BODY) throw new TooLarge();
		chunks.push(chunk);
	}
	return Buffer.concat(chunks).toString('utf8');
};

export async function startConsoleServer(opts: {
	name: string;
	tools: ToolSpec[];
	call: (name: string, args: Args, signal: AbortSignal) => Promise<ToolResult>;
	log: Logger;
	keepaliveMs?: number;
}): Promise<ConsoleServer> {
	const token = randomBytes(32).toString('hex');
	const expected = digest(`Bearer ${token}`);
	const running = new Map<string, AbortController>();
	let host = '';
	let onListed!: () => void;
	const listed = new Promise<void>(resolve => (onListed = resolve));

	const json = (res: ServerResponse, status: number, body?: unknown): void => {
		if (body === undefined) res.writeHead(status).end();
		else res.writeHead(status, {'content-type': 'application/json'}).end(JSON.stringify(body));
	};

	// Answered as an event stream, with a comment every few seconds: a command can wait on the user for minutes.
	const callTool = async (id: string | number, params: unknown, res: ServerResponse): Promise<void> => {
		const name = isRecord(params) && typeof params['name'] === 'string' ? params['name'] : '';
		if (!opts.tools.some(t => t.name === name)) {
			json(res, 200, {jsonrpc: '2.0', id, error: {code: -32602, message: 'Unknown tool'}});
			return;
		}
		const args = isRecord(params) && isRecord(params['arguments']) ? params['arguments'] : {};
		const controller = new AbortController();
		const key = JSON.stringify(id);
		running.set(key, controller);
		res.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-cache'});
		res.write(': wait\n\n');
		const beat = setInterval(() => res.write(': wait\n\n'), opts.keepaliveMs ?? KEEPALIVE_MS);
		beat.unref();
		res.on('close', () => controller.abort());
		try {
			const result = await opts.call(name, args, controller.signal);
			if (!res.destroyed) res.end(`event: message\ndata: ${JSON.stringify({jsonrpc: '2.0', id, result})}\n\n`);
		} finally {
			clearInterval(beat);
			if (running.get(key) === controller) running.delete(key);
			if (!res.writableEnded) res.end();
		}
	};

	const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		// A web page can reach the loopback interface: it sends an Origin, and a rebound name shows in Host.
		if (req.headers.host !== host || req.headers.origin !== undefined) return json(res, 403);
		if (!timingSafeEqual(digest(req.headers.authorization ?? ''), expected)) return json(res, 401);
		if (req.url !== '/mcp') return json(res, 404);
		if (req.method !== 'POST') return json(res, 405);
		let msg: unknown;
		try {
			msg = JSON.parse(await readBody(req));
		} catch (err) {
			return json(res, err instanceof TooLarge ? 413 : 400);
		}
		if (!isRecord(msg) || typeof msg['method'] !== 'string') return json(res, 400);
		const {id, method, params} = msg;
		if (typeof id !== 'string' && typeof id !== 'number') {
			if (method === 'notifications/cancelled' && isRecord(params)) running.get(JSON.stringify(params['requestId']))?.abort();
			return json(res, 202);
		}
		const reply = (result: unknown): void => json(res, 200, {jsonrpc: '2.0', id, result});
		switch (method) {
			case 'initialize': {
				const asked = isRecord(params) ? params['protocolVersion'] : undefined;
				return reply({
					protocolVersion: PROTOCOL_VERSIONS.find(v => v === asked) ?? PROTOCOL_VERSIONS[0],
					capabilities: {tools: {}},
					serverInfo: {name: 'yena', version: '1.0.0'},
				});
			}
			case 'ping':
				return reply({});
			case 'tools/list':
				reply({tools: opts.tools});
				return onListed();
			case 'tools/call':
				return callTool(id, params, res);
			default:
				return json(res, 200, {jsonrpc: '2.0', id, error: {code: -32601, message: 'Method not found'}});
		}
	};

	const server = createServer((req, res) => {
		handle(req, res).catch(err => {
			opts.log.warn('console server failed', {errClass: err instanceof Error ? err.name : typeof err});
			res.destroy();
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolve);
	});
	server.on('error', err => opts.log.warn('console server error', {errClass: err.name}));
	server.unref();
	host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
	const abort = (): void => {
		for (const c of running.values()) c.abort();
	};
	return {
		entry: {type: 'http', name: opts.name, url: `http://${host}/mcp`, headers: [{name: 'Authorization', value: `Bearer ${token}`}]},
		listed,
		abort,
		close: () => {
			abort();
			server.close();
			server.closeAllConnections();
		},
	};
}
