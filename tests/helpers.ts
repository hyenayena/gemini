import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import type {CommandBridge, CommandRunRequest, CommandRunStatus, Logger} from '../../../src/api.js';
import type {policyRules} from '../src/policy.js';
import type {AgentProcess} from '../src/session.js';

export const noopLog: Logger = {
	error: () => undefined,
	warn: () => undefined,
	info: () => undefined,
	debug: () => undefined,
	child: () => noopLog,
	addRedactor: () => undefined,
};

type Msg = {id?: number | string; method?: string; params?: any; result?: any; error?: any};

// A stand-in for `gemini --acp`: the test answers each request the client sends.
export class FakeAgent {
	readonly stdin = new PassThrough();
	readonly stdout = new PassThrough();
	readonly stderr = new PassThrough();
	readonly received: Msg[] = [];
	readonly events = new EventEmitter();
	killed: string[] = [];
	private nextId = 1000;
	private readonly waiters = new Map<number | string, (m: Msg) => void>();
	private buffer = '';
	handlers: Record<string, (params: any, msg: Msg) => unknown> = {
		initialize: () => ({protocolVersion: 1, agentCapabilities: {loadSession: true}, authMethods: [{id: 'gemini-api-key', name: 'Gemini API key'}]}),
		authenticate: () => ({}),
		'session/new': () => ({
			sessionId: this.id,
			modes: {currentModeId: 'default', availableModes: [{id: 'default'}, {id: 'autoEdit'}, {id: 'yolo'}, {id: 'plan'}]},
			models: {currentModelId: 'gemini-2.5-pro', availableModels: [{modelId: 'gemini-2.5-pro'}]},
		}),
		'session/load': () => ({modes: {currentModeId: 'default', availableModes: [{id: 'default'}, {id: 'plan'}]}, models: {currentModelId: 'gemini-2.5-pro'}}),
		'session/set_mode': () => ({}),
		'session/set_model': () => ({}),
	};

	constructor(readonly id = 'sess-1') {
		this.stdin.setEncoding('utf8');
		this.stdin.on('data', (chunk: string) => {
			this.buffer += chunk;
			let nl: number;
			while ((nl = this.buffer.indexOf('\n')) >= 0) {
				const line = this.buffer.slice(0, nl);
				this.buffer = this.buffer.slice(nl + 1);
				if (line.trim() !== '') this.onMessage(JSON.parse(line) as Msg);
			}
		});
	}

	process(): AgentProcess {
		const emitter = this.events;
		return {
			stdin: this.stdin,
			stdout: this.stdout,
			stderr: this.stderr,
			kill: (signal?: NodeJS.Signals) => {
				this.killed.push(signal ?? 'SIGTERM');
				if (this.killed.length === 1) setImmediate(() => this.exit(null, signal ?? 'SIGTERM'));
			},
			once: (event: string, cb: (...a: any[]) => void) => {
				emitter.once(event, cb);
			},
		} as AgentProcess;
	}

	exit(code: number | null, signal: string | null = null): void {
		this.stdout.end();
		this.events.emit('exit', code, signal);
	}

	private onMessage(m: Msg): void {
		this.received.push(m);
		if (m.method === undefined) {
			const w = this.waiters.get(m.id!);
			if (w) {
				this.waiters.delete(m.id!);
				w(m);
			}
			return;
		}
		this.events.emit(m.method, m.params, m);
		if (m.id === undefined) return;
		const h = this.handlers[m.method];
		if (!h) {
			this.send({id: m.id, error: {code: -32601, message: 'Method not found'}});
			return;
		}
		const result = h(m.params, m);
		// As the real one, it asks the servers it is given for their tools.
		if (m.method === 'session/new' || m.method === 'session/load') for (const s of m.params.mcpServers ?? []) void mcp(s, 'tools/list', {}).catch(() => undefined);
		if (result instanceof Promise) result.then(r => this.send({id: m.id, result: r}), e => this.send({id: m.id, error: {code: -32000, message: String(e?.message ?? e)}}));
		else if (result !== undefined) this.send({id: m.id, result});
	}

	send(m: Msg): void {
		this.stdout.write(`${JSON.stringify({jsonrpc: '2.0', ...m})}\n`);
	}

	reply(id: number | string, result: unknown): void {
		this.send({id, result});
	}

	update(update: Record<string, unknown>, sessionId = this.id): void {
		this.send({method: 'session/update', params: {sessionId, update}});
	}

	// The agent asks the client; resolves with the client's answer.
	ask(method: string, params: unknown): Promise<Msg> {
		const id = this.nextId++;
		return new Promise(resolve => {
			this.waiters.set(id, resolve);
			this.send({id, method, params});
		});
	}

	nextRequest(method: string): Promise<{params: any; msg: Msg}> {
		return new Promise(resolve => this.events.once(method, (params, msg) => resolve({params, msg})));
	}
}

export const tick = (ms = 0): Promise<void> => new Promise(r => setTimeout(r, ms));

// The policy engine's view of a call: the arguments as JSON with sorted top-level keys wrapped in NUL.
const argsJson = (args: Record<string, unknown>): string =>
	`{${Object.keys(args)
		.sort()
		.map(k => `\0${JSON.stringify(k)}:${JSON.stringify(args[k])}\0`)
		.join(',')}}`;

// What gemini takes as a rule's regex (compileArgsPattern); it leaves any other rule out without a word.
export const accepted = (pattern: string): boolean => pattern.length <= 2048 && !/\([^)]*[*+?{].*\)[*+?{]/.test(pattern);

const MODES_ALL = ['default', 'autoEdit', 'yolo', 'plan'];

// The decision of the highest-priority rule that matches, as gemini picks it (undefined: gemini's own defaults).
export const decide = (rules: ReturnType<typeof policyRules>, tool: string, args: Record<string, unknown>, mode = 'default'): string | undefined => {
	const json = argsJson(args);
	for (const r of rules) if (r.args !== undefined) assert.ok(accepted(r.args), `gemini drops the rule ${r.args.slice(0, 80)}`);
	const hits = rules
		.filter(r => (r.modes ?? MODES_ALL).includes(mode))
		.filter(r => {
			const names = Array.isArray(r.tools) ? r.tools : [r.tools];
			const named = names.some(n => n === tool || n === '*' || (n.endsWith('*') && tool.startsWith(n.slice(0, -1))));
			return named && (r.args === undefined || new RegExp(r.args).test(json));
		})
		.sort((a, b) => b.priority - a.priority);
	return hits[0]?.decision;
};

// Yena's console with a few commands; `run` answers a line. A line that starts with "ask" needs the user.
export const fakeBridge = (run: (req: CommandRunRequest) => {status: CommandRunStatus; output: string}): CommandBridge => ({
	list: () => [{name: 'project', usage: 'project', policy: 'safe', description: 'Projects', aliases: [], subcommands: []}] as unknown as ReturnType<CommandBridge['list']>,
	run: async req => {
		if (req.line.startsWith('ask')) {
			const [, command, subcommand] = req.line.split(' ');
			const ok = await req.confirm!({line: req.line, command: command!, ...(subcommand && {subcommand}), caller: req.caller});
			if (!ok) return {status: req.signal?.aborted ? 'aborted' : 'declined', output: '', truncated: false, ms: 1};
		}
		return {...run(req), truncated: false, ms: 1};
	},
});

type Entry = {url: string; headers: {name: string; value: string}[]};

// One MCP request, as the CLI sends it.
export async function mcp(entry: Entry, method: string, params: unknown, opts: {id?: number | null; signal?: AbortSignal} = {}): Promise<any> {
	const id = opts.id === undefined ? 1 : opts.id;
	const res = await fetch(entry.url, {
		method: 'POST',
		headers: {'content-type': 'application/json', accept: 'application/json, text/event-stream', ...Object.fromEntries(entry.headers.map(h => [h.name, h.value]))},
		body: JSON.stringify({jsonrpc: '2.0', ...(id !== null && {id}), method, params}),
		...(opts.signal && {signal: opts.signal}),
	});
	const text = await res.text();
	if (id === null) return undefined;
	if (!res.headers.get('content-type')?.includes('event-stream')) return JSON.parse(text);
	const data = text.split('\n').find(l => l.startsWith('data: '))!.slice(6);
	return {...JSON.parse(data), comments: text.split('\n').filter(l => l.startsWith(':')).length};
}
