import {appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import type {DetailLine, HistoryMessage, PromptEntry, SessionSummary} from './deps/chat.js';

// yena's own record of gemini chats: gemini keeps its sessions in its home in a shape of its own, so the list,
// history and titles the chat shows come from here.

export type State = {lastSessionId?: string; chatModel?: string; lastModel?: string; sandbox?: 'on'};

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export const isSessionId = (v: unknown): v is string => typeof v === 'string' && SESSION_ID.test(v);

const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const isModelId = (v: unknown): v is string => typeof v === 'string' && MODEL_ID.test(v);

const MAX_LINE_TEXT = 200_000;
const MAX_TITLE = 80;
export const NOT_IN_RECORD = 'That message is not in the record of the chat';

type Entry =
	| {t: number; role: 'user'; text: string; uuid: string}
	| {t: number; role: 'assistant'; text: string}
	| {t: number; role: 'title'; text: string}
	| {t: number; role: 'end'; outcome: string}
	// The messages above come from the chat this one was forked from; gemini has not been told them yet.
	| {t: number; role: 'fork'};

export class Store {
	constructor(
		private readonly stateFile: string,
		private readonly historyDir: string,
	) {}

	read(): State {
		try {
			const raw = JSON.parse(readFileSync(this.stateFile, 'utf8')) as Record<string, unknown>;
			if (raw['v'] !== 1) return {};
			return {
				...(isSessionId(raw['lastSessionId']) && {lastSessionId: raw['lastSessionId']}),
				...(isModelId(raw['chatModel']) && {chatModel: raw['chatModel']}),
				...(isModelId(raw['lastModel']) && {lastModel: raw['lastModel']}),
				...(raw['sandbox'] === 'on' && {sandbox: 'on' as const}),
			};
		} catch {
			return {};
		}
	}

	update(patch: Partial<Record<keyof State, string | undefined>>): void {
		const next: Record<string, unknown> = {...this.read()};
		for (const [k, v] of Object.entries(patch)) {
			if (v === undefined) delete next[k];
			else next[k] = v;
		}
		mkdirSync(path.dirname(this.stateFile), {recursive: true, mode: 0o700});
		const tmp = `${this.stateFile}.${process.pid}.tmp`;
		writeFileSync(tmp, `${JSON.stringify({v: 1, ...next})}\n`, {mode: 0o600});
		renameSync(tmp, this.stateFile);
	}

	private file(id: string): string {
		if (!isSessionId(id)) throw new Error('Invalid session id');
		return path.join(this.historyDir, `${id}.jsonl`);
	}

	private append(id: string, entry: Entry): void {
		mkdirSync(this.historyDir, {recursive: true, mode: 0o700});
		appendFileSync(this.file(id), `${JSON.stringify(entry)}\n`, {mode: 0o600});
	}

	user(id: string, text: string, uuid: string): void {
		this.append(id, {t: Date.now(), role: 'user', text: text.slice(0, MAX_LINE_TEXT), uuid});
	}

	assistant(id: string, text: string): void {
		this.append(id, {t: Date.now(), role: 'assistant', text: text.slice(0, MAX_LINE_TEXT)});
	}

	end(id: string, outcome: string): void {
		this.append(id, {t: Date.now(), role: 'end', outcome});
	}

	rename(id: string, title: string): void {
		this.append(id, {t: Date.now(), role: 'title', text: title.slice(0, MAX_TITLE)});
	}

	// The record of a copy of a chat: all of it, or up to the end of the turn that prompt `until` began.
	fork(source: string, id: string, until?: string): void {
		const all = this.entries(source);
		let end = all.length;
		if (until !== undefined) {
			const at = all.findIndex(e => e.role === 'user' && e.uuid === until);
			if (at < 0) throw new Error(NOT_IN_RECORD);
			const next = all.findIndex((e, i) => i > at && e.role === 'user');
			if (next >= 0) end = next;
		}
		const named = all.slice(end).filter(e => e.role === 'title').at(-1);
		const kept: Entry[] = [...all.slice(0, end).filter(e => e.role !== 'fork'), ...(named ? [named] : []), {t: Date.now(), role: 'fork' as const}];
		mkdirSync(this.historyDir, {recursive: true, mode: 0o700});
		writeFileSync(this.file(id), kept.map(e => `${JSON.stringify(e)}\n`).join(''), {mode: 0o600});
	}

	// A fork nobody has written in yet: gemini's own session of it is empty.
	unsent(id: string): boolean {
		const all = this.entries(id);
		const mark = all.map(e => e.role).lastIndexOf('fork');
		return mark >= 0 && !all.slice(mark).some(e => e.role === 'user');
	}

	private entries(id: string): Entry[] {
		let text: string;
		try {
			text = readFileSync(this.file(id), 'utf8');
		} catch {
			return [];
		}
		const out: Entry[] = [];
		for (const line of text.split('\n')) {
			if (line === '') continue;
			try {
				const e = JSON.parse(line) as Entry;
				if (typeof e === 'object' && e !== null && typeof e.role === 'string') out.push(e);
			} catch {
				// a line cut by a crash
			}
		}
		return out;
	}

	title(id: string): string | undefined {
		const all = this.entries(id);
		const named = all.filter(e => e.role === 'title').at(-1);
		if (named && named.role === 'title') return named.text;
		const first = all.find(e => e.role === 'user');
		return first && first.role === 'user' ? first.text.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE) : undefined;
	}

	history(id: string, limit?: number, until?: string): HistoryMessage[] {
		const out: HistoryMessage[] = [];
		for (const e of this.entries(id)) {
			if (e.role === 'user') {
				if (until !== undefined && e.uuid === until) break;
				out.push({role: 'user', text: e.text});
			} else if (e.role === 'assistant') {
				out.push({role: 'assistant', text: e.text});
			}
		}
		return limit !== undefined && limit > 0 ? out.slice(-limit) : out;
	}

	prompts(id: string): PromptEntry[] {
		let parent: string | null = null;
		const out: PromptEntry[] = [];
		for (const e of this.entries(id)) {
			if (e.role !== 'user') continue;
			out.push({uuid: e.uuid, parentUuid: parent, text: e.text});
			parent = e.uuid;
		}
		return out;
	}

	detail(id: string): DetailLine[] {
		return this.entries(id).flatMap((e): DetailLine[] => {
			if (e.role === 'user') return [`> ${e.text}`];
			if (e.role === 'assistant') return [{kind: 'text', text: e.text}];
			return [];
		});
	}

	sessions(limit = 20): SessionSummary[] {
		let names: string[];
		try {
			names = readdirSync(this.historyDir).filter(n => n.endsWith('.jsonl'));
		} catch {
			return [];
		}
		const rows: SessionSummary[] = [];
		for (const n of names) {
			const id = n.slice(0, -'.jsonl'.length);
			if (!isSessionId(id) || this.unsent(id)) continue;
			let modified: number;
			try {
				modified = statSync(path.join(this.historyDir, n)).mtimeMs;
			} catch {
				continue;
			}
			rows.push({sessionId: id, title: this.title(id) ?? '(untitled)', modified, prompts: 0});
		}
		rows.sort((a, b) => b.modified - a.modified);
		const shown = rows.slice(0, limit);
		for (const r of shown) r.prompts = this.prompts(r.sessionId).length;
		return shown;
	}
}
