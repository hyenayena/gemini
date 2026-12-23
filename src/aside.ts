import type {Logger} from '../../../src/api.js';
import {AcpConnection, AcpError, methodNotFound} from './acp.js';
import {contentText, isRecord, str} from './map.js';
import type {AgentProcess} from './session.js';

// A second Gemini beside the chat, with a system prompt of its own and no tools: a character of a module chat, or the
// check of auto mode. It starts with the first question and stops when nobody asks for a while.

export type AsideOptions = {
	spawn: () => AgentProcess;
	auth: Record<string, unknown>;
	// What session/new and session/load take: the folder, and what makes the system prompt.
	session: Record<string, unknown>;
	// It remembers what was said to it; otherwise every question is a conversation of its own.
	remembers: boolean;
	idleMs: number;
	timeoutMs: number;
	redact: (text: string) => string;
	log: Logger;
};

const KILL_GRACE_MS = 3000;
const MAX_ANSWER = 64 * 1024;

export function stopProcess(proc: AgentProcess): void {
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

type Running = {proc: AgentProcess; conn: AcpConnection; ready: Promise<void>; opened?: string};

export class Aside {
	private running: Running | undefined;
	private sessionId: string | undefined;
	// The answer that is being given now.
	private answer: {sessionId: string; text: string; fail: (err: Error) => void} | undefined;
	private queue: Promise<unknown> = Promise.resolve();
	private idle: ReturnType<typeof setTimeout> | undefined;
	private closed = false;

	constructor(private readonly opts: AsideOptions) {}

	// One question at a time; the next one waits.
	ask(text: string, signal?: AbortSignal): Promise<string> {
		const next = this.queue.then(() => this.run(text, signal));
		this.queue = next.catch(() => undefined);
		return next;
	}

	close(): void {
		this.closed = true;
		this.stop();
	}

	private stop(): void {
		clearTimeout(this.idle);
		const r = this.running;
		this.running = undefined;
		if (!r) return;
		stopProcess(r.proc);
		r.conn.end(new AcpError('It was stopped'));
	}

	private async run(text: string, signal: AbortSignal | undefined): Promise<string> {
		if (this.closed) throw new Error('The chat is closed');
		if (signal?.aborted) throw new Error('Interrupted');
		clearTimeout(this.idle);
		let fail!: (err: Error) => void;
		const failed = new Promise<never>((_, reject) => (fail = reject));
		failed.catch(() => undefined);
		const onAbort = (): void => fail(new Error('Interrupted'));
		signal?.addEventListener('abort', onAbort, {once: true});
		const timer = setTimeout(() => fail(new Error('It did not answer in time')), this.opts.timeoutMs);
		timer.unref?.();
		try {
			const answer = await Promise.race([this.exchange(text, fail), failed]);
			this.idle = setTimeout(() => this.stop(), this.opts.idleMs);
			this.idle.unref?.();
			return answer;
		} catch (err) {
			// Whatever it was doing must not reach the next question; that one starts it again.
			this.stop();
			throw new Error(this.opts.redact(err instanceof Error ? err.message : String(err)).slice(0, 500));
		} finally {
			this.answer = undefined;
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
		}
	}

	private async exchange(text: string, fail: (err: Error) => void): Promise<string> {
		const r = (this.running ??= this.start());
		await r.ready;
		const sessionId = await this.session(r);
		const answer = {sessionId, text: '', fail};
		this.answer = answer;
		const result = await r.conn.request('session/prompt', {sessionId, prompt: [{type: 'text', text}]});
		const reason = isRecord(result) ? str(result['stopReason']) : undefined;
		if (reason !== 'end_turn') throw new Error(`The answer ended early (${reason ?? 'no reason'})`);
		if (this.opts.remembers) this.sessionId = sessionId;
		return answer.text.trim();
	}

	private async session(r: Running): Promise<string> {
		if (this.opts.remembers && r.opened !== undefined) return r.opened;
		if (this.opts.remembers && this.sessionId !== undefined) {
			try {
				await r.conn.request('session/load', {...this.opts.session, sessionId: this.sessionId});
				return (r.opened = this.sessionId);
			} catch (err) {
				this.opts.log.warn('aside not loaded', {errClass: err instanceof Error ? err.name : typeof err});
			}
		}
		const made = await r.conn.request('session/new', this.opts.session);
		const id = isRecord(made) ? str(made['sessionId']) : undefined;
		if (id === undefined || id === '' || id.length > 200) throw new Error('Gemini did not open a session');
		return (r.opened = id);
	}

	private start(): Running {
		const proc = this.opts.spawn();
		proc.stderr.resume();
		const conn = new AcpConnection(proc.stdout, proc.stdin, {
			notification: (method, params) => this.onNotification(method, params),
			request: async method => {
				if (method !== 'session/request_permission') throw methodNotFound(method);
				return {outcome: {outcome: 'cancelled'}};
			},
			closed: () => {
				if (this.running?.conn === conn) this.running = undefined;
			},
		});
		const broken = new Promise<never>((_, reject) => proc.once('error', reject));
		broken.catch(() => conn.end());
		proc.once('exit', () => conn.end());
		const greet = async (): Promise<void> => {
			await conn.request('initialize', {
				protocolVersion: 1,
				clientCapabilities: {fs: {readTextFile: false, writeTextFile: false}, terminal: false},
				clientInfo: {name: 'yena', version: '1'},
			});
			await conn.request('authenticate', this.opts.auth);
		};
		const ready = Promise.race([greet(), broken]);
		ready.catch(() => undefined);
		return {proc, conn, ready};
	}

	private onNotification(method: string, params: unknown): void {
		const answer = this.answer;
		if (!answer || method !== 'session/update' || !isRecord(params) || params['sessionId'] !== answer.sessionId) return;
		const update = params['update'];
		if (!isRecord(update)) return;
		// It has no tools; if it finds one after all, it is not the voice that was asked for.
		if (update['sessionUpdate'] === 'tool_call') return answer.fail(new Error('It tried to use a tool'));
		if (update['sessionUpdate'] !== 'agent_message_chunk') return;
		// A retried answer starts over.
		if (isRecord(update['_meta']) && update['_meta']['reset'] === true) answer.text = '';
		answer.text = (answer.text + (contentText(update['content']) ?? '')).slice(0, MAX_ANSWER);
	}
}
