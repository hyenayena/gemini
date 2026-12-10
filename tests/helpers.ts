import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import type {Logger} from '../../../src/api.js';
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
			sessionId: 'sess-1',
			modes: {currentModeId: 'default', availableModes: [{id: 'default'}, {id: 'autoEdit'}, {id: 'yolo'}, {id: 'plan'}]},
			models: {currentModelId: 'gemini-2.5-pro', availableModels: [{modelId: 'gemini-2.5-pro'}]},
		}),
		'session/load': () => ({modes: {currentModeId: 'default', availableModes: [{id: 'default'}, {id: 'plan'}]}, models: {currentModelId: 'gemini-2.5-pro'}}),
		'session/set_mode': () => ({}),
	};

	constructor() {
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
		if (result instanceof Promise) result.then(r => this.send({id: m.id, result: r}), e => this.send({id: m.id, error: {code: -32000, message: String(e?.message ?? e)}}));
		else if (result !== undefined) this.send({id: m.id, result});
	}

	send(m: Msg): void {
		this.stdout.write(`${JSON.stringify({jsonrpc: '2.0', ...m})}\n`);
	}

	reply(id: number | string, result: unknown): void {
		this.send({id, result});
	}

	update(update: Record<string, unknown>, sessionId = 'sess-1'): void {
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
