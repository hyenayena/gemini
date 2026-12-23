import type {Readable, Writable} from 'node:stream';
import type {Logger} from '../../../src/api.js';
import {AcpConnection, AcpError, methodNotFound} from './acp.js';
import {
	BASH_REVIEW_MAX,
	checkImages,
	clampChars,
	diffLines,
	isShellContext,
	isTimeContext,
	previewNewFile,
	SHELL_LIMITS,
	TurnStats,
	type ChatEvent,
	type ChatMode,
	type ChatSession,
	type ChatState,
	type PermissionDecision,
	type PermissionRequest,
	type PlanItem,
	type SendOptions,
	type ToolRequest,
	type TurnOutcome,
	type UiEvent,
} from './deps/chat.js';
import {canonicalTool, contentText, isRecord, readCommands, readModel, readModes, readOptions, readPlan, readToolCall, str, toolResultText, type Command, type ToolCall} from './map.js';

export type AgentProcess = {
	stdin: Writable;
	stdout: Readable;
	stderr: Readable;
	kill(signal?: NodeJS.Signals): void;
	once(event: 'exit', cb: (code: number | null, signal: NodeJS.Signals | null) => void): void;
	once(event: 'error', cb: (err: Error) => void): void;
};

export type SessionHooks = {
	session?(sessionId: string, model: string | undefined): void;
	user?(sessionId: string, text: string): void;
	assistant?(sessionId: string, text: string): void;
	turnEnd?(sessionId: string, outcome: TurnOutcome): void;
};

export type GeminiSessionOptions = {
	spawn: () => AgentProcess;
	cwd: string;
	// Sent in `authenticate`, never put into gemini's environment.
	apiKey: string;
	resume?: string;
	mode?: ChatMode;
	redact: (text: string) => string;
	log: Logger;
	// An edit the user need not confirm in acceptEdits mode: inside a writable root (the sandbox holds the rest).
	editable?: (path: string) => boolean;
	// Every request is refused at once (an ask, a module session that shows no prompts).
	denyAll?: boolean;
	hooks?: SessionHooks;
	now?: () => number;
	silenceMs?: number;
	cancelGraceMs?: number;
};

const PROTOCOL_VERSION = 1;
const SILENCE_MS = 10 * 60 * 1000;
const CANCEL_GRACE_MS = 8000;
const KILL_GRACE_MS = 3000;
const STDERR_KEEP = 4096;
const MAX_TOOLS = 512;

const TOOL_NAMES: ReadonlySet<string> = new Set(['Bash', 'Edit', 'Write', 'Read', 'Grep', 'WebFetch']);

type PromptBlock = {type: 'text'; text: string} | {type: 'image'; mimeType: string; data: string};

type Pending = {request: ToolRequest; resolve: (r: unknown) => void; allowOnce?: string; allowAlways?: string; reject?: string};

const STOP_OUTCOME: Record<string, TurnOutcome> = {
	end_turn: 'ok',
	cancelled: 'interrupted',
	max_turn_requests: 'max-turns',
	max_tokens: 'error',
	refusal: 'error',
};

const STOP_ERROR: Record<string, string> = {
	max_tokens: "The conversation no longer fits the model's context window; start a new chat",
	refusal: 'Gemini refused to answer',
};

// Gemini tells a mode change as a text chunk of its own.
const MODE_UPDATE = /^\[MODE_UPDATE\] ([A-Za-z_]+)$/;

const cancelled = {outcome: {outcome: 'cancelled'}};
const selected = (optionId: string) => ({outcome: {outcome: 'selected', optionId}});

export class GeminiChatSession implements ChatSession {
	state: ChatState = 'idle';
	sessionId: string | undefined;
	model: string | undefined;
	readonly needsNewSession = false;
	readonly takesImages = true;
	mode: ChatMode;
	title: string | undefined;
	plan: readonly PlanItem[] = [];
	context: {used: number; limit?: number} | undefined;
	commands: readonly Command[] = [];

	private readonly subs = new Set<(e: ChatEvent) => void>();
	private readonly pending = new Map<string, Pending>();
	private proc: AgentProcess | undefined;
	private conn: AcpConnection | undefined;
	private starting: Promise<void> | undefined;
	private modes: string[] = [];
	private stderr = '';
	private seq = 0;
	private msgSeq = 0;

	private turn:
		| {
				startedAt: number;
				stats: TurnStats;
				interrupted: boolean;
				timedOut: boolean;
				silence?: ReturnType<typeof setTimeout>;
				grace?: ReturnType<typeof setTimeout>;
		  }
		| undefined;
	private text = '';
	private thought: {text: string; startedAt: number} | undefined;
	private readonly tools = new Map<string, {call: ToolCall; shown: boolean; done: boolean; startedAt: number}>();

	constructor(private readonly opts: GeminiSessionOptions) {
		this.mode = opts.mode === 'plan' || opts.mode === 'acceptEdits' ? opts.mode : 'default';
		if (opts.resume !== undefined) this.sessionId = opts.resume;
	}

	get pendingPermissions(): readonly PermissionRequest[] {
		return [...this.pending.values()].map(p => p.request);
	}

	private now(): number {
		return (this.opts.now ?? Date.now)();
	}

	subscribe(cb: (e: ChatEvent) => void): () => void {
		this.subs.add(cb);
		return () => this.subs.delete(cb);
	}

	private emit(e: ChatEvent): void {
		for (const cb of [...this.subs]) {
			try {
				cb(e);
			} catch (err) {
				this.opts.log.warn('chat subscriber failed', {err});
			}
		}
	}

	private ui(event: UiEvent): void {
		this.emit({type: 'ui', event});
	}

	private setState(state: ChatState): void {
		if (this.state === state) return;
		this.state = state;
		this.emit({type: 'state', state});
	}

	// Starts gemini, signs in with the key and opens (or loads) the session; a later call after gemini died starts it again.
	start(): Promise<void> {
		if (this.state === 'closed') return Promise.reject(new Error('The chat is closed'));
		if (this.conn && !this.conn.closed) return Promise.resolve();
		this.starting ??= this.launch().finally(() => {
			this.starting = undefined;
		});
		return this.starting;
	}

	private async launch(): Promise<void> {
		const proc = this.opts.spawn();
		this.proc = proc;
		this.stderr = '';
		proc.stderr.setEncoding('utf8');
		proc.stderr.on('data', (chunk: string) => {
			this.stderr = (this.stderr + chunk).slice(-STDERR_KEEP);
		});
		const spawnError = new Promise<never>((_, reject) => proc.once('error', reject));
		spawnError.catch(() => undefined);
		const conn = new AcpConnection(proc.stdout, proc.stdin, {
			notification: (method, params) => this.onNotification(method, params),
			request: (method, params) => this.onRequest(method, params),
			closed: err => this.onClosed(conn, err),
		});
		this.conn = conn;
		proc.once('exit', (code, signal) => {
			this.opts.log.info('gemini exited', {code, signal});
			conn.end(new AcpError(this.exitMessage(code, signal)));
		});
		const call = (method: string, params: unknown) => Promise.race([conn.request(method, params), spawnError]);
		try {
			await call('initialize', {
				protocolVersion: PROTOCOL_VERSION,
				clientCapabilities: {fs: {readTextFile: false, writeTextFile: false}, terminal: false},
				clientInfo: {name: 'yena', version: '1'},
			});
			await call('authenticate', {methodId: 'gemini-api-key', _meta: {'api-key': this.opts.apiKey}});
			const base = {cwd: this.opts.cwd, mcpServers: []};
			let result: unknown;
			if (this.sessionId !== undefined) {
				this.loading = true;
				try {
					result = await call('session/load', {...base, sessionId: this.sessionId});
				} finally {
					this.loading = false;
				}
			} else {
				result = await call('session/new', base);
				const id = isRecord(result) ? str(result['sessionId']) : undefined;
				if (id === undefined || id === '' || id.length > 200) throw new Error('Gemini did not open a session');
				this.sessionId = id;
			}
			this.model = readModel(result) ?? this.model;
			this.modes = readModes(result);
			this.ui({kind: 'session', sessionId: this.sessionId, ...(this.model !== undefined && {model: this.model})});
			this.opts.hooks?.session?.(this.sessionId, this.model);
			if (this.mode === 'plan') await this.applyMode('plan');
		} catch (err) {
			this.stop(proc);
			throw this.startError(err);
		}
	}

	private loading = false;

	private exitMessage(code: number | null, signal: NodeJS.Signals | null): string {
		const tail = this.opts.redact(this.stderr.trim().split('\n').slice(-3).join(' ')).slice(0, 500);
		const how = signal ? `was stopped (${signal})` : `exited with code ${code}`;
		return tail ? `Gemini ${how}: ${tail}` : `Gemini ${how}`;
	}

	private startError(err: unknown): Error {
		const message = err instanceof Error ? err.message : String(err);
		if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return new Error('Gemini CLI or bubblewrap is not installed. Run modules/gemini/bin/install.');
		if (err instanceof AcpError && /auth|api key/i.test(message)) return new Error(`The Gemini API key was refused: ${this.opts.redact(message)}`);
		return new Error(`Gemini did not start: ${this.opts.redact(message)}`);
	}

	private onClosed(conn: AcpConnection, err?: Error): void {
		if (this.conn !== conn) return;
		this.conn = undefined;
		this.proc = undefined;
		for (const [id, p] of this.pending) {
			p.resolve(cancelled);
			this.emit({type: 'permission-resolved', id, pending: this.pending.size - 1});
		}
		this.pending.clear();
		if (err && this.state !== 'closed') this.opts.log.warn('gemini connection closed', {errClass: err.name});
	}

	send(text: string, opts: SendOptions = {}): void {
		if (this.state === 'closed') throw new Error('The chat is closed');
		if (this.state === 'running') throw new Error('yena is still answering');
		const images = opts.images ?? [];
		checkImages(images);
		const blocks: PromptBlock[] = [];
		const plain = opts.command === true || text.startsWith('/');
		if (!plain && opts.time !== undefined) {
			if (!isTimeContext(opts.time)) throw new Error('The time context is invalid');
			blocks.push({type: 'text', text: opts.time});
		}
		if (!plain && opts.context !== undefined) {
			if (opts.context.length > SHELL_LIMITS.contextChars || !isShellContext(opts.context)) throw new Error('The shell context is too long');
			blocks.push({type: 'text', text: opts.context});
		}
		for (const i of images) blocks.push({type: 'image', mimeType: i.mediaType, data: i.data});
		blocks.push({type: 'text', text});
		this.title ??= clampChars(text.replace(/\s+/g, ' ').trim(), 60) || undefined;
		this.turn = {startedAt: this.now(), stats: new TurnStats(), interrupted: false, timedOut: false};
		this.text = '';
		this.thought = undefined;
		this.tools.clear();
		this.setState('running');
		this.emit({type: 'sent', text});
		void this.runTurn(blocks, text);
	}

	private async runTurn(prompt: PromptBlock[], text: string): Promise<void> {
		let outcome: TurnOutcome = 'error';
		let error: string | undefined;
		this.armSilence();
		try {
			await this.start();
			const sessionId = this.sessionId!;
			this.opts.hooks?.user?.(sessionId, text);
			this.opts.log.info('turn started', {blocks: prompt.length, chars: text.length});
			const result = await this.conn!.request('session/prompt', {sessionId, prompt});
			const reason = isRecord(result) ? str(result['stopReason']) : undefined;
			outcome = (reason !== undefined ? STOP_OUTCOME[reason] : undefined) ?? 'ok';
			if (reason !== undefined && STOP_ERROR[reason] !== undefined) error = STOP_ERROR[reason];
		} catch (err) {
			error = this.opts.redact(err instanceof Error ? err.message : String(err));
		}
		this.endTurn(outcome, error);
	}

	private endTurn(outcome: TurnOutcome, error: string | undefined): void {
		const turn = this.turn;
		if (!turn) return;
		this.turn = undefined;
		clearTimeout(turn.silence);
		clearTimeout(turn.grace);
		if (turn.timedOut) {
			outcome = 'timeout';
			error = `Gemini was silent for ${Math.round((this.opts.silenceMs ?? SILENCE_MS) / 60000)} minutes`;
		} else if (turn.interrupted) {
			outcome = 'interrupted';
			error = undefined;
		}
		this.flushThought();
		this.flushText(outcome !== 'ok');
		for (const [id, t] of this.tools) {
			if (t.shown && !t.done) this.ui({kind: 'tool-result', toolUseId: id, isError: true, text: 'Interrupted'});
		}
		this.tools.clear();
		for (const [id, p] of this.pending) {
			p.resolve(cancelled);
			this.emit({type: 'permission-resolved', id, pending: this.pending.size - 1});
		}
		this.pending.clear();
		this.ui({kind: 'result', ok: outcome === 'ok', subtype: outcome, ...(error !== undefined && {errors: [error]}), ...(this.sessionId && {sessionId: this.sessionId})});
		const summary = turn.stats.finish(this.now() - turn.startedAt, 0);
		this.opts.log.info('turn ended', {outcome, ms: summary.durationMs, tools: summary.tools});
		if (this.sessionId) this.opts.hooks?.turnEnd?.(this.sessionId, outcome);
		this.emit({type: 'turn-end', outcome, ...(error !== undefined && {error}), summary});
		if (this.state !== 'closed') this.setState('idle');
	}

	private armSilence(): void {
		const turn = this.turn;
		if (!turn) return;
		clearTimeout(turn.silence);
		turn.silence = setTimeout(() => {
			turn.timedOut = true;
			this.opts.log.warn('turn timed out');
			void this.interrupt();
		}, this.opts.silenceMs ?? SILENCE_MS);
		turn.silence.unref?.();
	}

	async interrupt(): Promise<void> {
		const turn = this.turn;
		if (!turn || turn.grace) return;
		turn.interrupted = true;
		for (const [id, p] of this.pending) {
			p.resolve(cancelled);
			this.emit({type: 'permission-resolved', id, pending: this.pending.size - 1});
		}
		this.pending.clear();
		if (this.sessionId && this.conn) this.conn.notify('session/cancel', {sessionId: this.sessionId});
		// Gemini answers a cancel by ending the prompt; when it does not, it is stopped and the next message loads the session again.
		turn.grace = setTimeout(() => {
			if (this.turn !== turn) return;
			this.opts.log.warn('cancel not answered, stopping gemini');
			if (this.proc) this.stop(this.proc);
			this.conn?.end(new AcpError('Gemini did not stop'));
		}, this.opts.cancelGraceMs ?? CANCEL_GRACE_MS);
		turn.grace.unref?.();
	}

	setMode(mode: ChatMode): void {
		if (mode === 'auto') {
			this.emit({type: 'mode', mode: this.mode, error: 'Gemini has no auto mode in yena'});
			return;
		}
		const previous = this.mode;
		this.mode = mode;
		this.emit({type: 'mode', mode});
		if ((mode === 'plan') !== (previous === 'plan') && this.conn && this.sessionId) {
			this.applyMode(mode === 'plan' ? 'plan' : 'default').catch(err => {
				this.mode = previous;
				this.emit({type: 'mode', mode: previous, error: this.opts.redact(err instanceof Error ? err.message : String(err))});
			});
		}
	}

	private async applyMode(modeId: string): Promise<void> {
		if (this.modes.length > 0 && !this.modes.includes(modeId)) throw new Error(`Gemini has no ${modeId} mode`);
		await this.conn!.request('session/set_mode', {sessionId: this.sessionId, modeId});
	}

	answerPermission(id: string, decision: PermissionDecision): boolean {
		const p = this.pending.get(id);
		if (!p) return false;
		this.pending.delete(id);
		const summary = clampChars(String(p.request.input['command'] ?? p.request.path ?? p.request.input['file_path'] ?? ''), 200);
		const audit = (outcome: 'allowed' | 'always-allowed' | 'denied' | 'cancelled') =>
			this.emit({type: 'audit', entry: {outcome, toolName: p.request.toolName, summary}});
		switch (decision.kind) {
			case 'allow': {
				const option = decision.always && p.allowAlways ? p.allowAlways : p.allowOnce;
				if (option) {
					p.resolve(selected(option));
					audit(option === p.allowAlways ? 'always-allowed' : 'allowed');
				} else {
					p.resolve(cancelled);
					audit('cancelled');
				}
				break;
			}
			case 'deny':
				p.resolve(p.reject ? selected(p.reject) : cancelled);
				audit('denied');
				if (decision.stop) void this.interrupt();
				break;
			default:
				p.resolve(cancelled);
				audit('cancelled');
		}
		this.emit({type: 'permission-resolved', id, pending: this.pending.size});
		return true;
	}

	reset(): void {
		if (this.state === 'running') throw new Error('yena is still answering');
		if (this.proc) this.stop(this.proc);
		this.conn?.end();
		this.sessionId = undefined;
		this.model = undefined;
		this.title = undefined;
		this.plan = [];
		this.context = undefined;
	}

	close(): void {
		if (this.state === 'closed') return;
		if (this.turn) this.endTurn('interrupted', undefined);
		this.setState('closed');
		if (this.proc) this.stop(this.proc);
		this.conn?.end();
	}

	end(): void {
		this.close();
	}

	setTitle(title: string): void {
		this.title = title;
		this.emit({type: 'title', title});
	}

	private stop(proc: AgentProcess): void {
		try {
			proc.stdin.end();
			proc.kill('SIGTERM');
		} catch {
			return;
		}
		const killer = setTimeout(() => {
			try {
				proc.kill('SIGKILL');
			} catch {
				// already gone
			}
		}, KILL_GRACE_MS);
		killer.unref?.();
		proc.once('exit', () => clearTimeout(killer));
	}

	// --- agent to client

	private onNotification(method: string, params: unknown): void {
		if (method !== 'session/update' || !isRecord(params) || this.loading) return;
		if (params['sessionId'] !== this.sessionId) return;
		const update = params['update'];
		if (!isRecord(update)) return;
		if (this.turn) this.armSilence();
		switch (update['sessionUpdate']) {
			case 'agent_message_chunk': {
				const text = contentText(update['content']);
				if (text === undefined || !this.turn) return;
				const modeUpdate = MODE_UPDATE.exec(text);
				if (modeUpdate) {
					this.onModeUpdate(modeUpdate[1]!);
					return;
				}
				// A retried answer starts over: the text streamed before the retry is dropped.
				const meta = update['_meta'];
				if (isRecord(meta) && meta['reset'] === true) this.text = '';
				this.flushThought();
				this.text += text;
				this.ui({kind: 'text-delta', text});
				return;
			}
			case 'agent_thought_chunk': {
				const text = contentText(update['content']);
				if (text === undefined || !this.turn) return;
				this.flushText(false);
				if (!this.thought) {
					this.thought = {text: '', startedAt: this.now()};
					this.ui({kind: 'thinking'});
				}
				this.thought.text += text;
				return;
			}
			case 'tool_call':
			case 'tool_call_update':
				this.onToolCall(update);
				return;
			case 'plan':
				this.plan = readPlan(update['entries']);
				this.ui({kind: 'plan', items: [...this.plan]});
				return;
			case 'available_commands_update':
				this.commands = readCommands(update['availableCommands']);
				return;
			case 'current_mode_update': {
				const id = str(update['currentModeId']);
				if (id !== undefined) this.onModeUpdate(id);
				return;
			}
			case 'usage_update': {
				const used = update['used'];
				const size = update['size'];
				if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) return;
				this.context = {used, ...(typeof size === 'number' && size > 0 && {limit: size})};
				this.ui({kind: 'context', ...this.context});
				return;
			}
			default:
				return;
		}
	}

	private onModeUpdate(id: string): void {
		const mode: ChatMode = id === 'plan' ? 'plan' : this.mode === 'plan' ? 'default' : this.mode;
		if (mode !== this.mode) {
			this.mode = mode;
			this.emit({type: 'mode', mode});
		}
	}

	private onToolCall(update: Record<string, unknown>): void {
		if (!this.turn) return;
		const id = str(update['toolCallId']);
		if (id === undefined) return;
		const known = this.tools.get(id);
		const call = readToolCall(update, known?.call);
		if (!call) return;
		if (!known && this.tools.size >= MAX_TOOLS) return;
		const entry = known ?? {call, shown: false, done: false, startedAt: this.now()};
		entry.call = call;
		this.tools.set(id, entry);
		if (!entry.shown) {
			this.flushThought();
			this.flushText(false);
			const {name, input} = canonicalTool(call);
			entry.shown = true;
			this.turn.stats.use(id, name, input);
			this.ui({kind: 'tool-use', toolUseId: id, name, input, at: entry.startedAt});
		}
		if (!entry.done && (call.status === 'completed' || call.status === 'failed')) {
			entry.done = true;
			const isError = call.status === 'failed';
			this.turn.stats.result(id, isError);
			this.ui({kind: 'tool-result', toolUseId: id, isError, text: toolResultText(call), durationMs: Math.max(0, this.now() - entry.startedAt)});
		}
	}

	private flushText(aborted: boolean): void {
		const text = this.text;
		this.text = '';
		if (text.trim() === '') return;
		this.ui({kind: 'text', messageId: `m${++this.msgSeq}`, text, ...(aborted && {aborted: true})});
		if (this.sessionId) this.opts.hooks?.assistant?.(this.sessionId, text);
	}

	private flushThought(): void {
		const t = this.thought;
		this.thought = undefined;
		if (!t || t.text.trim() === '') return;
		this.ui({kind: 'thinking-text', text: t.text, durationMs: Math.max(0, this.now() - t.startedAt)});
	}

	private async onRequest(method: string, params: unknown): Promise<unknown> {
		if (method !== 'session/request_permission') throw methodNotFound(method);
		if (!isRecord(params) || params['sessionId'] !== this.sessionId || !this.turn || this.turn.interrupted) return cancelled;
		const options = readOptions(params['options']);
		const known = isRecord(params['toolCall']) ? this.tools.get(str(params['toolCall']['toolCallId']) ?? '') : undefined;
		const call = readToolCall(params['toolCall'], known?.call);
		if (!call) return cancelled;
		const allowOnce = options.find(o => o.kind === 'allow_once')?.optionId;
		const allowAlways = options.find(o => o.kind === 'allow_always');
		const reject = options.find(o => o.kind === 'reject_once')?.optionId ?? options.find(o => o.kind === 'reject_always')?.optionId;
		const request = this.toolRequest(call, allowAlways?.name);
		const summary = clampChars(String(request.input['command'] ?? request.path ?? request.input['__mcpTool'] ?? ''), 200);
		if (this.opts.denyAll) {
			this.emit({type: 'audit', entry: {outcome: 'denied-by-policy', toolName: request.toolName, summary}});
			return reject ? selected(reject) : cancelled;
		}
		if (
			this.mode === 'acceptEdits' &&
			allowOnce &&
			(request.toolName === 'Edit' || request.toolName === 'Write') &&
			request.path !== undefined &&
			this.opts.editable?.(request.path) === true
		) {
			this.emit({type: 'audit', entry: {outcome: 'auto-accepted', toolName: request.toolName, summary}});
			return selected(allowOnce);
		}
		return new Promise(resolve => {
			this.pending.set(request.id, {request, resolve, ...(allowOnce && {allowOnce}), ...(allowAlways && {allowAlways: allowAlways.optionId}), ...(reject && {reject})});
			this.emit({type: 'permission-requested', request, pending: this.pending.size});
		});
	}

	private toolRequest(call: ToolCall, alwaysLabel: string | undefined): ToolRequest {
		const {name, input} = canonicalTool(call);
		const known = TOOL_NAMES.has(name);
		const toolName = (known ? name : 'Mcp') as ToolRequest['toolName'];
		const path = typeof input['file_path'] === 'string' ? input['file_path'] : undefined;
		let preview: ToolRequest['preview'];
		if (name === 'Edit') preview = diffLines(String(input['old_string'] ?? ''), String(input['new_string'] ?? ''));
		else if (name === 'Write') preview = previewNewFile(String(input['content'] ?? ''));
		const command = typeof input['command'] === 'string' ? input['command'] : '';
		return {
			kind: 'tool',
			id: `p${++this.seq}-${call.id}`.slice(0, 120),
			seq: this.seq,
			toolName,
			input: known ? input : {__mcpTool: `gemini: ${call.title}`, ...input},
			cwd: this.opts.cwd,
			...(path !== undefined && {path}),
			...(preview && {preview}),
			highlights: [],
			defaultToNo: false,
			always: alwaysLabel !== undefined ? {label: clampChars(alwaysLabel, 200)} : false,
			oversize: command.length > BASH_REVIEW_MAX,
		};
	}
}
