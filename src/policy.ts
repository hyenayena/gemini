import {lstatSync} from 'node:fs';
import path from 'node:path';
import {cleanParent, CONSOLE_TOOLS, isInside, literal, uniq, type ChatPolicy} from './deps/connector.js';

// What gemini may touch. Gemini CLI has no kernel sandbox of its own on Linux, so yena writes two layers before
// every start: an admin-tier policy file (its rules outrank the user tier and every "allow always"), and, with the
// shell sandbox on, the bubblewrap mounts gemini runs in.

export type PolicyInput = ChatPolicy & {
	// The folder chats start in (gemini's workspace).
	cwd: string;
	// Gemini's own home (HOME); in the sandbox it stays writable, its settings file read-only.
	home: string;
	// The shell tool: off when the sandbox is wanted but bubblewrap cannot start.
	shell: boolean;
};

/** How gemini names a tool of an MCP server. */
export const serverToolName = (server: string, tool: string): string => `mcp_${server}_${tool}`;

// --- the policy file

// Gemini's file tools and the argument names that carry paths.
export const PATH_TOOLS = ['read_file', 'read_many_files', 'list_directory', 'glob', 'grep_search', 'write_file', 'replace'];
export const WRITE_TOOLS = ['write_file', 'replace'];
const SHELL_TOOL = 'run_shell_command';

// Policy rules match a regex over the call's arguments as JSON, so a path with a quote, a backslash or a control
// character cannot be written as one; such paths are left to the sandbox.
const ruleSafe = (p: string): boolean => path.isAbsolute(p) && !/["\\\u0000-\u001f]/.test(p);

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The path as written in a policy rule: glob characters cut back to the clean parent, like the mounts.
const rulePath = (p: string): string | undefined => {
	if (!ruleSafe(p)) return undefined;
	const q = cleanParent(p);
	return q === '/' ? undefined : q.replace(/\/$/, '');
};

const rulePaths = (paths: readonly string[]): string[] => uniq(paths.map(rulePath));

// Gemini drops a rule, with no word to the client, when its regex is over 2048 characters, compiles to over 2000 steps
// or has a repeated group. So no group here is repeated, and a long list of paths becomes several rules.
const MAX_PATHS_CHARS = 1000;

const alternatives = (paths: readonly string[]): string[] => {
	const out: string[] = [];
	let part = '';
	for (const p of paths.map(reEscape)) {
		if (part !== '' && part.length + p.length > MAX_PATHS_CHARS) {
			out.push(`(?:${part})`);
			part = '';
		}
		part += part === '' ? p : `|${p}`;
	}
	if (part !== '') out.push(`(?:${part})`);
	return out;
};

// The path, or one under it, anywhere in the arguments (a command line included), ending at a character no name goes on with.
const mentions = (paths: string[]): string[] => alternatives(paths).map(p => `${p}(?:[^A-Za-z0-9._-]|$)`);

// The tools that name one path in an argument of its own; the other two take patterns and lists of them. Text the
// model writes is left out: it may well quote a path.
const PATH_ARG = '"(?:file_path|dir_path|path)":"';
const LIST_TOOLS = ['read_many_files', 'glob'];

// A path argument that is one of the paths or under it.
const named = (tools: readonly string[], paths: string[]): {tools: string[]; args: string}[] => {
	const one = tools.filter(t => !LIST_TOOLS.includes(t));
	const many = tools.filter(t => LIST_TOOLS.includes(t));
	return alternatives(paths).flatMap(p => [
		{tools: one, args: `${PATH_ARG}${p}["/]`},
		...(many.length > 0 ? [{tools: many, args: `"${p}["/]`}] : []),
	]);
};

// The relative spellings of the paths inside the workspace (gemini resolves relative paths against it).
const relative = (cwd: string, paths: string[]): string[] =>
	uniq(paths.filter(p => isInside(p, [cwd]) && p !== cwd).flatMap(p => {
		const rel = path.relative(cwd, p);
		return [rel, `./${rel}`];
	}));

const toml = (s: string): string => JSON.stringify(s);
const list = (items: string[]): string => `[${items.map(toml).join(', ')}]`;

type Rule = {tools: string[] | string; args?: string; decision: 'allow' | 'deny' | 'ask_user'; priority: number; message?: string; modes?: string[]};

const ruleToml = (r: Rule): string =>
	[
		'[[rule]]',
		`toolName = ${Array.isArray(r.tools) ? list(r.tools) : toml(r.tools)}`,
		...(r.args !== undefined ? [`argsPattern = ${toml(r.args)}`] : []),
		`decision = ${toml(r.decision)}`,
		`priority = ${r.priority}`,
		...(r.message !== undefined ? [`denyMessage = ${toml(r.message)}`] : []),
		...(r.modes !== undefined ? [`modes = ${list(r.modes)}`] : []),
		'',
	].join('\n');

// Modes in which yena decides about writes; plan mode keeps gemini's own read-only rules.
const WRITE_MODES = ['default', 'autoEdit', 'yolo'];

// What gemini calls the tools of each kind. A rule with no pattern also takes the tool out of what the model sees.
const KINDS = {read: PATH_TOOLS.filter(t => !WRITE_TOOLS.includes(t)), write: WRITE_TOOLS, bash: [SHELL_TOOL], web: ['google_web_search', 'web_fetch']};

export const TOOLS_OFF_MESSAGE = 'This chat has no tools: the rules module is not installed';

// server: the name of the console's MCP server in this start, when the chat has it.
export function policyRules(input: PolicyInput, server?: string): Rule[] {
	if (input.toolsOff) return [{tools: '*', decision: 'deny', priority: 999, message: TOOLS_OFF_MESSAGE}];
	const rules: Rule[] = [];
	const add = (matches: {tools: string[] | string; args: string}[], rest: Omit<Rule, 'tools' | 'args'>): void => {
		for (const m of matches) rules.push({...m, ...rest});
	};
	const deny = rulePaths(input.deny);
	const closed = {decision: 'deny' as const, priority: 999, message: 'yena keeps this path closed to the chat'};
	add(mentions(deny).map(args => ({tools: '*', args})), closed);
	add(named(PATH_TOOLS, relative(input.cwd, deny)), closed);
	// A `..` segment could step out of an allowed folder past the prefix match.
	const dots = {decision: 'deny' as const, priority: 999, message: 'Use a path without ".." segments'};
	rules.push({tools: PATH_TOOLS.filter(t => !LIST_TOOLS.includes(t)), args: `${PATH_ARG}(?:|[^"]*/)\\.\\.["/]`, ...dots});
	rules.push({tools: LIST_TOOLS, args: '["/]\\.\\.["/]', ...dots});
	// MCP servers would run inside the chat without yena's say.
	rules.push({tools: 'mcp_*', decision: 'deny', priority: 980, message: 'MCP servers are off in yena'});
	// Yena's own console asks for itself, per command. Named one by one: gemini does not match a wildcard to a server.
	if (server !== undefined) rules.push({tools: CONSOLE_TOOLS.map(t => serverToolName(server, t)), decision: 'allow', priority: 990});
	for (const kind of input.without ?? []) rules.push({tools: KINDS[kind], decision: 'deny', priority: 999, message: 'This chat was not given this tool; if the work needs it, say so in your report'});
	if (!input.shell || input.readOnlyChat) {
		rules.push({tools: SHELL_TOOL, decision: 'deny', priority: 999, message: input.readOnlyChat ? 'This chat is read-only' : 'The shell is off: the sandbox cannot start here'});
	}
	const spelled = (paths: string[]): string[] => [...paths, ...relative(input.cwd, paths)];
	add(named(WRITE_TOOLS, spelled(rulePaths(input.readOnly))), {decision: 'deny', priority: 945, message: 'This file is read-only for the chat'});
	add(named(PATH_TOOLS, spelled(rulePaths(input.askRead))), {decision: 'ask_user', priority: 940});
	if (input.readOnlyChat) {
		rules.push({tools: WRITE_TOOLS, decision: 'deny', priority: 999, message: 'This chat is read-only'});
		return rules;
	}
	add(named(WRITE_TOOLS, spelled(rulePaths(input.askWrite))), {decision: 'ask_user', priority: 930, modes: WRITE_MODES});
	const writable = rulePaths(input.writable);
	const writes = {decision: 'ask_user' as const, priority: 900, modes: WRITE_MODES};
	add(named(WRITE_TOOLS, writable), writes);
	if (isInside(input.cwd, writable)) rules.push({tools: WRITE_TOOLS, args: '"file_path":"[^/"]', ...writes});
	rules.push({tools: WRITE_TOOLS, decision: 'deny', priority: 800, message: 'The chat writes only inside the isolated projects (project isolate)', modes: WRITE_MODES});
	return rules;
}

const policyFile = (rules: Rule[]): string => ['# Written by yena before every start of gemini; changes here are lost.', '', ...rules.map(ruleToml)].join('\n');

export const policyToml = (input: PolicyInput, server?: string): string => policyFile(policyRules(input, server));

// No tools but these, by the names gemini gives them: a module chat and the second Geminis beside a chat.
export function closedToml(tools: string[] = []): string {
	return policyFile([
		{tools: '*', decision: 'deny', priority: 980, message: 'This chat has no such tool'},
		...(tools.length > 0 ? [{tools, decision: 'allow' as const, priority: 990}] : []),
	]);
}

// Gemini's user settings: an API key only, no updates, telemetry, hooks, MCP servers, skills or extensions of its own.
export function settingsJson(): string {
	const settings = {
		general: {enableAutoUpdate: false, enableAutoUpdateNotification: false},
		privacy: {usageStatisticsEnabled: false},
		telemetry: {enabled: false},
		security: {
			auth: {selectedType: 'gemini-api-key'},
			disableYoloMode: true,
			enablePermanentToolApproval: false,
			folderTrust: {enabled: false},
		},
		tools: {sandbox: false},
		hooksConfig: {enabled: false},
		mcpServers: {},
		skills: {enabled: false},
		ide: {enabled: false},
		// Its own tool for a plan tells no client; yena gives one that does.
		useWriteTodos: false,
	};
	return `${JSON.stringify(settings, null, '\t')}\n`;
}

// --- the bubblewrap sandbox

// `program`: the folder of gemini itself and the name it is shown under, for its own folder may be denied (yena installs
// its modules in the data root, which is closed to every chat).
export type SandboxInput = PolicyInput & {settingsFile: string; tmp: string; program?: {from: string; to: string}};

const under = (p: string, dir: string): boolean => p === dir || p.startsWith(`${dir}/`);

// The mounts gemini runs in: the root read-only, its own /tmp and an empty /proc (the container's holds start-up
// environments), its home and the isolated projects writable, read-only and denied paths masked last so they win.
export function bwrapArgs(input: SandboxInput): string[] {
	const tmpOk = (p: string): boolean => !under(p, input.tmp) && !under(p, '/proc') && !under(p, '/dev');
	const denied = uniq(input.deny.map(literal)).filter(tmpOk);
	const isDir = (p: string): boolean => lstatSync(p).isDirectory();
	// What lies in a denied folder is shut with it, and nothing can be mounted there any more.
	const shut = denied.filter(isDir);
	const deny = denied.filter(p => !shut.some(d => p !== d && under(p, d)));
	const readOnly = uniq([...input.readOnly.map(literal), literal(input.settingsFile)]).filter(tmpOk);
	const writable = input.readOnlyChat ? [] : uniq(input.writable.map(literal)).filter(p => tmpOk(p) && !deny.some(d => under(p, d)));
	const args = [
		'--ro-bind', '/', '/',
		'--dev', '/dev',
		'--tmpfs', '/proc',
		'--tmpfs', input.tmp,
		'--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts',
		'--die-with-parent', '--new-session',
	];
	if (input.program) args.push('--ro-bind', input.program.from, input.program.to);
	const home = literal(input.home);
	if (home) args.push('--bind', home, home);
	for (const w of writable) args.push('--bind', w, w);
	for (const r of readOnly) args.push('--ro-bind', r, r);
	for (const d of deny) {
		if (isDir(d)) args.push('--tmpfs', d, '--remount-ro', d);
		else args.push('--ro-bind', '/dev/null', d);
	}
	args.push('--chdir', input.cwd);
	return args;
}
