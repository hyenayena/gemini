import type {Readable, Writable} from 'node:stream';
import type {CommandBridge, CommandConfirmRequest, Logger} from '../../../src/api.js';
import {AcpConnection, AcpError, methodNotFound} from './acp.js';
import {stopProcess} from './aside.js';
import {NOT_CHECKED, type Judge} from './auto.js';
import {
	commandKey,
	consoleServerName,
	callSkill,
	consoleToolSpecs,
	createConsoleTools,
	EDIT_TOOL,
	isConsoleTool,
	neverAlways,
	startConsoleServer,
	type ConsoleServer,
	type ConsoleTool,
	type ConsoleTools,
	type ToolResult,
} from './console.js';
import {
	BASH_REVIEW_MAX,
	checkImages,
	clampChars,
	CONSOLE_SERVER_NAME,
	diffLines,
	isShellContext,
	isTimeContext,
	previewNewFile,
	SHELL_LIMITS,
	TurnStats,
	type AuditEntry,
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
import {sanitizeText} from './kit.js';
import {ALIAS, type InstructionsFile} from './instructions.js';
import {canonicalTool, consoleToolOf, contentText, isRecord, readCommands, readModel, readModes, readOptions, readPlan, readToolCall, str, toolResultText, type Canonical, type Command, type ToolCall} from './map.js';
import {SKILL_TOOL, type Skills} from './skills.js';
import {TABLE_SERVER, type Table} from './table.js';

export type AgentProcess = {
	stdin: Writable;
	stdout: Readable;
	stderr: Readable;
	kill(signal?: NodeJS.Signals): void;
	once(event: 'exit', cb: (code: number | null, signal: NodeJS.Signals | null) => void): void;
	once(event: 'error', cb: (err: Error) => void): void;
};

// What a start of the CLI depends on: the name of the console's MCP server (when the chat has it) and the model.
export type Launch = {server?: string; model?: string};

export type SessionHooks = {
	// A seeded chat got its session.
	forked?(sessionId: string): void;
	session?(sessionId: string, model: string | undefined): void;
	user?(sessionId: string, text: string): void;
	assistant?(sessionId: string, text: string): void;
	turnEnd?(sessionId: string, outcome: TurnOutcome): void;
};

export type GeminiSessionOptions = {
	spawn: (launch: Launch) => AgentProcess;
	cwd: string;
	// Sent in `authenticate`, never put into gemini's environment.
	apiKey: string;
	resume?: string;
	mode?: ChatMode;
	model?: string;
	// The chat this one continues, as text: it goes before the first message of a new gemini session.
	seed?: string;
	// Yena's console: with it the chat gets the console tools.
	commandBridge?: CommandBridge;
	// The user's instructions, when the chat may change them (through a tool of the console).
	instructionsFile?: InstructionsFile;
	skills?: Skills;
	// Throws when no more chats may work now.
	admitTurn?: () => void;
	// Auto mode: what looks at an action first, and what it may not decide.
	auto?: {judge: Judge; userDecides: (request: ToolRequest) => boolean};
	// A module chat: its tools instead of the console's.
	table?: Table;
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
// How long a module chat waits for the CLI to take its tools.
const TOOLS_WAIT_MS = 5000;
const SAID_KEEP = 6;
const STDERR_KEEP = 4096;
const MAX_TOOLS = 512;

const TOOL_NAMES: ReadonlySet<string> = new Set(['Bash', 'Edit', 'Write', 'Read', 'Grep', 'WebFetch']);

type PromptBlock = {type: 'text'; text: string} | {type: 'image'; mimeType: string; data: string};

type Pending = {request: ToolRequest; settle: (d: PermissionDecision) => AuditEntry['outcome']};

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

// Shown with a question that auto mode left to the user.
const whyAsked = (reason: string | undefined): ToolRequest['highlights'] => (reason === undefined ? [] : [{level: 'info', text: `Auto mode asks: ${reason}`}]);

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
	private wantedModel: string | undefined;
	private modelChanged = false;
	private console: ConsoleServer | undefined;
	private readonly consoleTools: ConsoleTools | undefined;
	// Console commands, agents and checks of auto mode that run now: the CLI is silent because of them.
	private busy = 0;
	// What the user wrote last, for auto mode.
	private said: string[] = [];
	private autoFailed = false;
	// Calls of agents that have no answer yet.
	private readonly calling = new Set<string>();
	// Console commands the user allowed for the rest of the chat.
	private readonly approved = new Set<string>();
	private seed: string | undefined;
	// Arguments of console calls whose tool call gemini has not told yet.
	private readonly consoleArgs: {tool: ConsoleTool; args: Record<string, unknown>}[] = [];
	private msgSeq = 0;

	private turn:
		| {
				startedAt: number;
				stats: TurnStats;
				interrupted: boolean;
				timedOut: boolean;
				ended: AbortController;
				seeded: boolean;
				silence?: ReturnType<typeof setTimeout>;
				grace?: ReturnType<typeof setTimeout>;
		  }
		| undefined;
	private text = '';
	private thought: {text: string; startedAt: number} | undefined;
	private readonly tools = new Map<string, {call: ToolCall; shown: boolean; done: boolean; startedAt: number}>();

	constructor(private readonly opts: GeminiSessionOptions) {
		this.mode = opts.table || opts.mode === undefined || (opts.mode === 'auto' && !opts.auto) ? 'default' : opts.mode;
		if (opts.resume !== undefined) this.sessionId = opts.resume;
		this.wantedModel = opts.model;
		this.seed = opts.seed;
		if (opts.commandBridge && !opts.denyAll && !opts.table) {
			this.consoleTools = createConsoleTools({
				bridge: opts.commandBridge,
				redact: opts.redact,
				log: opts.log,
				confirm: (req, signal) => this.confirmCommand(req, signal),
			});
		}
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
		if (this.conn && !this.conn.closed && !this.starting) return this.modelChanged ? this.syncModel().catch(() => undefined) : Promise.resolve();
		this.starting ??= this.launch().finally(() => {
			this.starting = undefined;
		});
		return this.starting;
	}

	private async launch(): Promise<void> {
		const {table} = this.opts;
		const server = table
			? await startConsoleServer({name: TABLE_SERVER, tools: table.tools, call: (name, args, signal) => this.tableCall(table, name, args, signal), log: this.opts.log})
			: this.consoleTools
				? await startConsoleServer({name: consoleServerName(), tools: consoleToolSpecs(this.opts.instructionsFile && ALIAS, this.opts.skills?.list()), call: (name, args, signal) => this.consoleCall(name, args, signal), log: this.opts.log})
				: undefined;
		if (this.isClosed()) {
			server?.close();
			throw new Error('The chat is closed');
		}
		let proc: AgentProcess;
		try {
			proc = this.opts.spawn({...(server && {server: server.entry.name}), ...(this.wantedModel !== undefined && {model: this.wantedModel})});
		} catch (err) {
			server?.close();
			throw this.startError(err);
		}
		this.console = server;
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
			closed: err => {
				server?.close();
				this.onClosed(conn, err);
			},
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
			const base = {cwd: this.opts.cwd, mcpServers: server ? [server.entry] : []};
			let result: unknown;
			// A chat whose seed has not gone out yet has nothing in gemini's session to load.
			if (this.sessionId !== undefined && this.seed === undefined) {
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
				if (this.seed !== undefined) this.opts.hooks?.forked?.(id);
			}
			if (table && server) await Promise.race([server.listed, new Promise<void>(r => setTimeout(r, TOOLS_WAIT_MS).unref())]);
			this.model = readModel(result) ?? this.model;
			this.modes = readModes(result);
			this.modelChanged = false;
			// A loaded chat comes back with the model it had.
			if (this.wantedModel !== undefined && this.wantedModel !== this.model) await this.syncModel().catch(() => undefined);
			this.ui({kind: 'session', sessionId: this.sessionId, ...(this.model !== undefined && {model: this.model})});
			this.opts.hooks?.session?.(this.sessionId, this.model);
			if (this.mode === 'plan') await this.applyMode('plan');
		} catch (err) {
			server?.close();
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
		this.console = undefined;
		this.cancelPending('closed');
		if (err && this.state !== 'closed') this.opts.log.warn('gemini connection closed', {errClass: err.name});
	}

	send(text: string, opts: SendOptions = {}): void {
		if (this.state === 'closed') throw new Error('The chat is closed');
		if (this.state === 'running') throw new Error('yena is still answering');
		this.opts.admitTurn?.();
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
		const seeded = !plain && this.seed !== undefined;
		if (seeded) blocks.unshift({type: 'text', text: this.seed!});
		this.title ??= clampChars(text.replace(/\s+/g, ' ').trim(), 60) || undefined;
		this.turn = {startedAt: this.now(), stats: new TurnStats(), interrupted: false, timedOut: false, seeded, ended: new AbortController()};
		this.said = [...this.said, text].slice(-SAID_KEEP);
		this.opts.table?.sent(text, opts.context);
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
		turn.ended.abort();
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
		for (const id of this.calling) this.ui({kind: 'tool-result', toolUseId: id, isError: true, text: 'Interrupted'});
		this.calling.clear();
		this.tools.clear();
		this.console?.abort();
		this.cancelPending('interrupted');
		this.consoleArgs.length = 0;
		if (outcome !== 'error' && turn.seeded) this.seed = undefined;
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
			// It is the user, a console command or an agent that takes long, not the model.
			if (this.pending.size > 0 || this.busy > 0) return this.armSilence();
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
		turn.ended.abort();
		this.console?.abort();
		this.cancelPending('interrupted');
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
		const refused = this.opts.table ? 'A module chat has no modes' : mode === 'auto' && !this.opts.auto ? 'Auto mode is not available in this chat' : mode === 'sandbox' ? 'Sandbox mode is for Claude only' : undefined;
		if (refused !== undefined) {
			this.emit({type: 'mode', mode: this.mode, error: refused});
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

	// A new model for this chat: at once, or with the next message while it answers or is not running.
	async setModel(model: string): Promise<void> {
		this.wantedModel = model;
		this.modelChanged = true;
		if (this.state === 'idle' && this.conn && !this.conn.closed && !this.starting && this.sessionId !== undefined) await this.syncModel();
	}

	private async syncModel(): Promise<void> {
		const model = this.wantedModel;
		this.modelChanged = false;
		if (model === undefined || model === this.model || !this.conn) return;
		try {
			await this.conn.request('session/set_model', {sessionId: this.sessionId, modelId: model});
		} catch (err) {
			this.wantedModel = this.model;
			this.opts.log.warn('model not taken', {errClass: err instanceof Error ? err.name : typeof err});
			throw new Error(`Gemini did not take the model ${model}: ${this.opts.redact(err instanceof Error ? err.message : String(err))}`);
		}
		this.model = model;
		this.ui({kind: 'session', sessionId: this.sessionId!, model});
	}

	private isClosed(): boolean {
		return this.state === 'closed';
	}

	// --- yena's console

	private async consoleCall(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
		const turn = this.turn;
		if (!turn || turn.interrupted || !this.consoleTools || !isConsoleTool(name)) return {content: [{type: 'text', text: 'The chat is not answering now.'}], isError: true};
		this.showConsoleCall(name, args);
		this.busy++;
		try {
			if (name === SKILL_TOOL) return callSkill(this.opts.skills, args);
			return name === EDIT_TOOL ? await this.editInstructions(args, signal) : await this.consoleTools.call(name, args, signal);
		} finally {
			this.busy--;
			if (this.turn) this.armSilence();
		}
	}

	// The instructions hold for every model, so the user confirms each change; only acceptEdits stands for that, as it does
	// for other edits. The check of auto mode never decides here.
	private async editInstructions(args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
		const file = this.opts.instructionsFile;
		const reply = (text: string, isError: boolean): ToolResult => ({content: [{type: 'text', text}], ...(isError && {isError: true})});
		const {old_string: from, new_string: to} = args;
		if (!file) return reply(`${ALIAS} cannot be changed in this chat.`, true);
		if (typeof from !== 'string' || typeof to !== 'string') return reply('Give old_string and new_string.', true);
		if (this.mode === 'plan') return reply('Plan mode changes no files.', true);
		const problem = file.edit(from, to, true);
		if (problem !== undefined) return reply(problem, true);
		if (this.mode === 'acceptEdits') this.emit({type: 'audit', entry: {outcome: 'auto-accepted', toolName: 'Edit', summary: clampChars(file.path, 200)}});
		else if (!(await this.confirmEdit(file.path, from, to, signal))) return reply('The user did not allow the change.', true);
		// The file may have changed while the user read the question.
		const failed = file.edit(from, to, false);
		return failed === undefined ? reply(`${ALIAS} is changed. The change holds for every assistant, in new chats.`, false) : reply(failed, true);
	}

	private confirmEdit(file: string, from: string, to: string, signal: AbortSignal): Promise<boolean> {
		if (signal.aborted || !this.turn || this.turn.interrupted) return Promise.resolve(false);
		const seq = ++this.seq;
		const request: ToolRequest = {
			kind: 'tool',
			id: `p${seq}-instructions`,
			seq,
			toolName: 'Edit',
			input: {file_path: file, old_string: from, new_string: to},
			cwd: this.opts.cwd,
			path: file,
			preview: diffLines(from, to),
			highlights: [],
			defaultToNo: false,
			always: false,
			oversize: false,
		};
		return new Promise(resolve => {
			const onAbort = (): void => void this.answerPermission(request.id, {kind: 'cancel', cause: 'aborted'});
			signal.addEventListener('abort', onAbort, {once: true});
			this.ask(request, d => {
				signal.removeEventListener('abort', onAbort);
				resolve(d.kind === 'allow');
				return d.kind === 'allow' ? 'allowed' : d.kind === 'deny' ? 'denied' : 'cancelled';
			});
		});
	}

	// --- the agents of a module chat

	private async tableCall(table: Table, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
		const turn = this.turn;
		if (!turn || turn.interrupted) return {content: [{type: 'text', text: 'The chat is not answering now.'}], isError: true};
		this.flushThought();
		this.flushText(false);
		this.busy++;
		try {
			return await table.call(name, args, AbortSignal.any([signal, turn.ended.signal]), event => {
				// An ended turn has closed its calls already.
				if (this.turn !== turn) return;
				if (event.kind === 'tool-use') {
					this.calling.add(event.toolUseId);
					turn.stats.use(event.toolUseId, event.name, isRecord(event.input) ? event.input : {});
				} else if (event.kind === 'tool-result') {
					this.calling.delete(event.toolUseId);
					turn.stats.result(event.toolUseId, event.isError);
				}
				this.ui(event);
			});
		} finally {
			this.busy--;
			if (this.turn) this.armSilence();
		}
	}

	// --- auto mode

	// Undefined when the action may run; otherwise why the user is asked.
	private async autoAsks(action: {tool: string; input: Record<string, unknown>}): Promise<string | undefined> {
		const turn = this.turn;
		const auto = this.opts.auto;
		if (!turn || !auto) return NOT_CHECKED;
		this.busy++;
		try {
			const verdict = await auto.judge.judge({...action, cwd: this.opts.cwd}, this.said, turn.ended.signal);
			// The mode can change while the check runs.
			if (verdict.allow && this.mode === 'auto' && this.turn === turn && !turn.interrupted) return undefined;
			if (verdict.reason === NOT_CHECKED && !this.autoFailed && this.turn === turn && !turn.interrupted) {
				this.autoFailed = true;
				this.emit({type: 'mode', mode: this.mode, note: 'Auto mode could not check this action, so yena asks you; the mode stays on'});
			}
			return verdict.reason || 'auto mode was not sure';
		} finally {
			this.busy--;
			if (this.turn) this.armSilence();
		}
	}

	private async confirmCommand(req: CommandConfirmRequest, signal: AbortSignal): Promise<boolean> {
		const stopped = (): boolean => signal.aborted || !this.turn || this.turn.interrupted;
		if (stopped()) return false;
		const key = commandKey(req);
		// A question from a running command is always put to the user.
		const question = req.question;
		const alwaysOk = question === undefined && this.mode !== 'plan' && !neverAlways(key);
		if (alwaysOk && this.approved.has(key)) {
			this.emit({type: 'audit', entry: {outcome: 'always-allowed', toolName: 'Command', summary: clampChars(req.line, 200)}});
			return true;
		}
		let unsure: string | undefined;
		if (this.mode === 'auto' && question === undefined && !neverAlways(key)) {
			unsure = await this.autoAsks({tool: 'yena console command', input: {command: req.line}});
			if (stopped()) return false;
			if (unsure === undefined) {
				this.emit({type: 'audit', entry: {outcome: 'auto-accepted', toolName: 'Command', summary: clampChars(req.line, 200)}});
				return true;
			}
		}
		const seq = ++this.seq;
		const request: ToolRequest = {
			kind: 'tool',
			id: `p${seq}-command`,
			seq,
			toolName: 'Command',
			input: {command: req.line, ...(question !== undefined && {question})},
			cwd: this.opts.cwd,
			highlights: whyAsked(unsure),
			defaultToNo: false,
			always: alwaysOk ? {label: `Yes, always for "${sanitizeText(key, 120)}"`} : false,
			oversize: false,
		};
		return new Promise(resolve => {
			const onAbort = (): void => void this.answerPermission(request.id, {kind: 'cancel', cause: 'aborted'});
			signal.addEventListener('abort', onAbort, {once: true});
			this.ask(request, d => {
				signal.removeEventListener('abort', onAbort);
				resolve(d.kind === 'allow');
				if (d.kind !== 'allow') return d.kind === 'deny' ? 'denied' : 'cancelled';
				if (d.always !== true || !alwaysOk) return 'allowed';
				this.approved.add(key);
				return 'always-allowed';
			});
		});
	}

	// --- questions to the user

	private ask(request: ToolRequest, settle: Pending['settle']): void {
		this.pending.set(request.id, {request, settle});
		this.emit({type: 'permission-requested', request, pending: this.pending.size});
	}

	private cancelPending(cause: 'interrupted' | 'closed'): void {
		for (const [id, p] of [...this.pending]) {
			this.pending.delete(id);
			p.settle({kind: 'cancel', cause});
			this.emit({type: 'permission-resolved', id, pending: this.pending.size});
		}
	}

	answerPermission(id: string, decision: PermissionDecision): boolean {
		const p = this.pending.get(id);
		if (!p) return false;
		this.pending.delete(id);
		const summary = clampChars(String(p.request.input['command'] ?? p.request.path ?? p.request.input['file_path'] ?? ''), 200);
		this.emit({type: 'audit', entry: {outcome: p.settle(decision), toolName: p.request.toolName, summary}});
		if (decision.kind === 'deny' && decision.stop) void this.interrupt();
		this.emit({type: 'permission-resolved', id, pending: this.pending.size});
		return true;
	}

	reset(): void {
		if (this.state === 'running') throw new Error('yena is still answering');
		if (this.proc) this.stop(this.proc);
		this.conn?.end();
		this.sessionId = undefined;
		this.approved.clear();
		this.said = [];
		this.seed = undefined;
		this.model = undefined;
		this.title = undefined;
		this.plan = [];
		this.context = undefined;
	}

	close(): void {
		if (this.state === 'closed') return;
		if (this.turn) this.endTurn('interrupted', undefined);
		this.setState('closed');
		this.opts.table?.close();
		this.opts.auto?.judge.close();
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
		stopProcess(proc);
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
		// The calls of a module chat are shown by its table, as calls of agents.
		if (!this.turn || this.opts.table) return;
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
			const tool = consoleToolOf(call, this.console?.entry.name);
			// Gemini tells a console call without its arguments: they come with the call itself, a moment later or before.
			const at = tool === undefined ? -1 : this.consoleArgs.findIndex(c => c.tool === tool);
			const args = at < 0 ? undefined : this.consoleArgs.splice(at, 1)[0]!.args;
			if (tool === undefined) this.showTool(id, entry, canonicalTool(call));
			else if (args !== undefined || call.status === 'completed' || call.status === 'failed') {
				this.showTool(id, entry, {name: `mcp__${CONSOLE_SERVER_NAME}__${tool}`, input: args ?? (tool === 'run_command' ? {command: call.title} : {})});
			}
		}
		if (!entry.done && (call.status === 'completed' || call.status === 'failed')) {
			entry.done = true;
			const isError = call.status === 'failed';
			this.turn.stats.result(id, isError);
			this.ui({kind: 'tool-result', toolUseId: id, isError, text: toolResultText(call), durationMs: Math.max(0, this.now() - entry.startedAt)});
		}
	}

	private showTool(id: string, entry: {shown: boolean; startedAt: number}, {name, input}: Canonical): void {
		this.flushThought();
		this.flushText(false);
		entry.shown = true;
		this.turn?.stats.use(id, name, input);
		this.ui({kind: 'tool-use', toolUseId: id, name, input, at: entry.startedAt});
	}

	// A console call arrived: it belongs to the first such tool call that is not shown yet.
	private showConsoleCall(tool: ConsoleTool, args: Record<string, unknown>): void {
		for (const [id, entry] of this.tools) {
			if (entry.shown || consoleToolOf(entry.call, this.console?.entry.name) !== tool) continue;
			this.showTool(id, entry, {name: `mcp__${CONSOLE_SERVER_NAME}__${tool}`, input: args});
			return;
		}
		this.consoleArgs.push({tool, args});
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
		// The policy file lets the table's own tools through; nothing else has a place in a module chat.
		if (this.opts.table) return reject ? selected(reject) : cancelled;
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
		if (this.mode === 'auto' && allowOnce && this.opts.auto?.userDecides(request) === false) {
			const turn = this.turn;
			const edit = (request.toolName === 'Edit' || request.toolName === 'Write') && request.path !== undefined && this.opts.editable?.(request.path) === true;
			const unsure = edit ? undefined : await this.autoAsks({tool: request.toolName, input: request.input});
			if (this.turn !== turn || turn.interrupted) return cancelled;
			if (unsure === undefined) {
				this.emit({type: 'audit', entry: {outcome: 'auto-accepted', toolName: request.toolName, summary}});
				return selected(allowOnce);
			}
			request.highlights = whyAsked(unsure);
		}
		return new Promise(resolve => {
			this.ask(request, d => {
				if (d.kind === 'allow') {
					const always = d.always === true && allowAlways !== undefined;
					const option = always ? allowAlways.optionId : allowOnce;
					if (option !== undefined) {
						resolve(selected(option));
						return always ? 'always-allowed' : 'allowed';
					}
				}
				resolve(d.kind === 'deny' && reject ? selected(reject) : cancelled);
				return d.kind === 'deny' ? 'denied' : 'cancelled';
			});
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
