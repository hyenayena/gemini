import {CONSOLE_TOOLS, type ConsoleTool} from './console.js';
import type {PlanItem} from './deps/chat.js';

// Gemini's ACP shapes, read loosely: a field that is not what we expect is left out, never trusted.

export type Rec = Record<string, unknown>;

export const isRecord = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
export const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

const MAX_TOOL_TEXT = 64 * 1024;
const MAX_PLAN = 50;
const MAX_PLAN_TEXT = 200;

export type ToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

export type ToolCall = {
	id: string;
	title: string;
	kind?: string;
	status?: ToolStatus;
	rawInput?: unknown;
	rawOutput?: unknown;
	content: unknown[];
	locations: string[];
};

const STATUSES: readonly string[] = ['pending', 'in_progress', 'completed', 'failed'];

export function readToolCall(v: unknown, prev?: ToolCall): ToolCall | undefined {
	if (!isRecord(v)) return undefined;
	const id = str(v['toolCallId']);
	if (id === undefined || id === '' || id.length > 200) return undefined;
	const status = str(v['status']);
	const locations = Array.isArray(v['locations'])
		? v['locations'].flatMap(l => (isRecord(l) && typeof l['path'] === 'string' ? [l['path']] : []))
		: undefined;
	return {
		id,
		title: str(v['title']) ?? prev?.title ?? 'tool',
		...((str(v['kind']) ?? prev?.kind) !== undefined && {kind: str(v['kind']) ?? prev?.kind}),
		...(status !== undefined && STATUSES.includes(status) ? {status: status as ToolStatus} : prev?.status !== undefined && {status: prev.status}),
		...('rawInput' in v ? {rawInput: v['rawInput']} : prev && 'rawInput' in prev && {rawInput: prev.rawInput}),
		...('rawOutput' in v ? {rawOutput: v['rawOutput']} : prev && 'rawOutput' in prev && {rawOutput: prev.rawOutput}),
		content: Array.isArray(v['content']) ? v['content'] : (prev?.content ?? []),
		locations: locations ?? prev?.locations ?? [],
	};
}

const pick = (input: unknown, ...keys: string[]): string | undefined => {
	if (!isRecord(input)) return undefined;
	for (const k of keys) {
		const v = input[k];
		if (typeof v === 'string' && v !== '') return v;
	}
	return undefined;
};

type Diff = {path: string; oldText?: string; newText: string};

export function diffOf(call: ToolCall): Diff | undefined {
	for (const c of call.content) {
		if (!isRecord(c) || c['type'] !== 'diff') continue;
		const path = str(c['path']);
		const newText = str(c['newText']);
		if (path === undefined || newText === undefined) continue;
		const oldText = str(c['oldText']);
		return {path, newText, ...(oldText !== undefined && {oldText})};
	}
	return undefined;
}

export type Canonical = {name: string; input: Record<string, unknown>};

// The tool of yena's console this call runs: gemini names an MCP tool only in the id of its call.
export function consoleToolOf(call: ToolCall, server: string | undefined): ConsoleTool | undefined {
	return server === undefined ? undefined : CONSOLE_TOOLS.find(t => call.id.startsWith(`${consoleToolName(server, t)}__`));
}

export const consoleToolName = (server: string, tool: ConsoleTool): string => `mcp_${server}_${tool}`;

// The chat draws Claude Code's tool names (file cards for Edit and Write, folded reads, the command box), so gemini's
// calls are shown under the closest of them; the rest keep their title.
export function canonicalTool(call: ToolCall): Canonical {
	const raw = call.rawInput;
	const path = pick(raw, 'file_path', 'target_file', 'path', 'filePath') ?? call.locations[0];
	switch (call.kind) {
		case 'execute': {
			const command = pick(raw, 'command', 'cmd') ?? call.title;
			const description = pick(raw, 'description');
			return {name: 'Bash', input: {command, ...(description !== undefined && {description})}};
		}
		case 'read':
			return {name: 'Read', input: {file_path: path ?? call.title}};
		case 'search':
			return {name: 'Grep', input: {pattern: pick(raw, 'pattern', 'query', 'regex') ?? call.title, ...(path !== undefined && {path})}};
		case 'fetch':
			return {name: 'WebFetch', input: {url: pick(raw, 'url') ?? call.title}};
		case 'edit':
		case 'delete':
		case 'move': {
			const diff = diffOf(call);
			const file = diff?.path ?? path;
			if (file === undefined) break;
			const oldString = pick(raw, 'old_string') ?? diff?.oldText;
			const newString = (isRecord(raw) && typeof raw['new_string'] === 'string' ? raw['new_string'] : undefined) ?? diff?.newText;
			if (call.kind === 'edit' && newString !== undefined) {
				if (oldString === undefined || oldString === '') return {name: 'Write', input: {file_path: file, content: newString}};
				return {name: 'Edit', input: {file_path: file, old_string: oldString, new_string: newString}};
			}
			return {name: call.kind === 'delete' ? 'Delete' : 'Move', input: {file_path: file}};
		}
		default:
			break;
	}
	return {name: call.title.slice(0, 80) || 'tool', input: isRecord(raw) ? raw : {}};
}

const textOfBlock = (b: unknown): string | undefined => {
	if (!isRecord(b)) return undefined;
	if (b['type'] === 'text') return str(b['text']);
	if (b['type'] === 'resource_link') return str(b['uri']);
	return undefined;
};

export function toolResultText(call: ToolCall): string {
	const parts: string[] = [];
	for (const c of call.content) {
		if (!isRecord(c)) continue;
		if (c['type'] === 'content') {
			const t = textOfBlock(c['content']);
			if (t !== undefined) parts.push(t);
		} else if (c['type'] === 'diff' && typeof c['path'] === 'string') {
			parts.push(`Updated ${c['path']}`);
		}
	}
	if (parts.length === 0 && call.rawOutput !== undefined) {
		const out = call.rawOutput;
		if (typeof out === 'string') parts.push(out);
		else if (isRecord(out) && typeof out['output'] === 'string') parts.push(out['output']);
		else if (isRecord(out) && typeof out['stdout'] === 'string') parts.push(out['stdout']);
		else parts.push(JSON.stringify(out) ?? '');
	}
	const text = parts.join('\n');
	return text.length > MAX_TOOL_TEXT ? `${text.slice(0, MAX_TOOL_TEXT)}\n[output cut at 64 KiB]` : text;
}

export function contentText(content: unknown): string | undefined {
	if (Array.isArray(content)) {
		const parts = content.map(textOfBlock).filter((t): t is string => t !== undefined);
		return parts.length > 0 ? parts.join('') : undefined;
	}
	return textOfBlock(content);
}

export function readPlan(entries: unknown): PlanItem[] {
	if (!Array.isArray(entries)) return [];
	const items: PlanItem[] = [];
	for (const e of entries.slice(0, MAX_PLAN)) {
		if (!isRecord(e)) continue;
		const content = str(e['content']);
		if (content === undefined || content.trim() === '') continue;
		const status = str(e['status']);
		items.push({
			content: content.slice(0, MAX_PLAN_TEXT),
			status: status === 'in_progress' || status === 'completed' ? status : 'pending',
		});
	}
	return items;
}

export type Command = {name: string; description?: string};

export function readCommands(v: unknown): Command[] {
	if (!Array.isArray(v)) return [];
	const out: Command[] = [];
	for (const c of v.slice(0, 200)) {
		if (!isRecord(c)) continue;
		const name = str(c['name']);
		if (name === undefined || !/^[A-Za-z0-9][\w:.-]{0,63}$/.test(name)) continue;
		const description = str(c['description']);
		out.push({name, ...(description !== undefined && {description: description.slice(0, 200)})});
	}
	return out;
}

export type PermissionOption = {optionId: string; name: string; kind: string};

export function readOptions(v: unknown): PermissionOption[] {
	if (!Array.isArray(v)) return [];
	return v.flatMap(o => {
		if (!isRecord(o)) return [];
		const optionId = str(o['optionId']);
		const kind = str(o['kind']);
		if (optionId === undefined || kind === undefined) return [];
		return [{optionId, kind, name: str(o['name']) ?? kind}];
	});
}

// The model id from session/new's configOptions (or the models state gemini sends).
export function readModel(result: unknown): string | undefined {
	if (!isRecord(result)) return undefined;
	const options = result['configOptions'];
	if (Array.isArray(options)) {
		for (const o of options) {
			if (!isRecord(o) || o['id'] !== 'model') continue;
			const v = o['currentValue'] ?? o['value'];
			if (typeof v === 'string') return v;
			if (isRecord(v) && typeof v['value'] === 'string') return v['value'];
		}
	}
	const models = result['models'];
	if (isRecord(models) && typeof models['currentModelId'] === 'string') return models['currentModelId'];
	return undefined;
}

export function readModes(result: unknown): string[] {
	if (!isRecord(result) || !isRecord(result['modes'])) return [];
	const list = result['modes']['availableModes'];
	if (!Array.isArray(list)) return [];
	return list.flatMap(m => (isRecord(m) && typeof m['id'] === 'string' ? [m['id']] : []));
}
