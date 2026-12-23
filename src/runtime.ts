import {spawn, spawnSync} from 'node:child_process';
import {accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import type {Logger} from '../../../src/api.js';
import {hubDirFor} from './deps/md.js';
import {loadProjectAccess, type ProjectAccessReader} from './deps/project.js';
import type {RulesPolicy} from './deps/rules.js';
import {bwrapArgs, closedToml, isInside, policyToml, settingsJson, type PolicyInput} from './policy.js';
import type {AgentProcess} from './session.js';

export const MODULE_DIR = fileURLToPath(new URL('..', import.meta.url));

export type Paths = {
	dataDir: string;
	moduleDir: string;
	// Gemini CLI's entry script; it runs on yena's own node.
	script: string;
	// The folder chats start in (yena's checkout, as for Claude Code).
	projectDir: string;
	hubDir: string;
	// HOME of gemini; its own files are in home/.gemini.
	home: string;
	geminiHome: string;
	settingsFile: string;
	// The admin-tier policy folder, outside gemini's home.
	policyDir: string;
	stateFile: string;
	historyDir: string;
	// The folder of module chats: empty, so no project instructions or config reach them.
	tableDir: string;
	// The folder of the second Geminis beside a chat; their conversations are thrown away.
	asideDir: string;
};

export function resolvePaths(dataDir: string, moduleDir = MODULE_DIR): Paths {
	const home = path.join(dataDir, 'home');
	const geminiHome = path.join(home, '.gemini');
	return {
		dataDir,
		moduleDir,
		script: path.join(moduleDir, '.runtime', 'gemini', 'bundle', 'gemini.js'),
		projectDir: path.resolve(moduleDir, '..', '..'),
		hubDir: hubDirFor(dataDir),
		home,
		geminiHome,
		settingsFile: path.join(geminiHome, 'settings.json'),
		policyDir: path.join(dataDir, 'policy'),
		stateFile: path.join(dataDir, 'state.json'),
		historyDir: path.join(dataDir, 'history'),
		tableDir: path.join(dataDir, 'table'),
		asideDir: path.join(dataDir, 'aside'),
	};
}

export const ensurePrivateDir = (dir: string): void => {
	mkdirSync(dir, {recursive: true, mode: 0o700});
	const st = lstatSync(dir);
	if (!st.isDirectory()) throw new Error(`Not a folder: ${dir}`);
	if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error(`Not your folder: ${dir}`);
	chmodSync(dir, 0o700);
};

// The console's MCP server is on the loopback interface, which no proxy reaches.
const noProxy = (env: NodeJS.ProcessEnv): void => {
	if (env['HTTPS_PROXY'] === undefined && env['HTTP_PROXY'] === undefined) return;
	const list = (env['NO_PROXY'] ?? '').split(',').filter(Boolean);
	if (!list.includes('127.0.0.1')) env['NO_PROXY'] = [...list, '127.0.0.1'].join(',');
};

const ENV_KEEP = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TZ', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'];

// The key never goes into the environment (commands gemini runs would inherit it): it is sent in `authenticate`.
export function buildEnv(base: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const k of ENV_KEEP) if (base[k] !== undefined) env[k] = base[k];
	noProxy(env);
	env['HOME'] = home;
	env['GEMINI_CLI_HOME'] = home;
	env['GEMINI_CLI_NO_RELAUNCH'] = 'true';
	env['GEMINI_SANDBOX'] = 'false';
	env['NO_BROWSER'] = 'true';
	return env;
}

export type PolicyEnv = {
	paths: Paths;
	log: Logger;
	projects?: ProjectAccessReader;
	// The rules module; without it the chat gets no tools.
	rules?: RulesPolicy;
};

export async function withProjects(paths: Paths): Promise<ProjectAccessReader | undefined> {
	return loadProjectAccess(paths.dataDir, paths.hubDir);
}

// What the chat may touch, as the rules module decides it; gemini only writes it into its policy and sandbox.
export async function gatherPolicy(env: PolicyEnv, opts: {readOnly?: boolean; shell: boolean}): Promise<PolicyInput> {
	const {paths, log, projects, rules} = env;
	if (!rules) return toolsOffInput(paths);
	const policy = await rules.resolvePolicy({
		provider: 'gemini',
		dataDir: paths.dataDir,
		projectDir: paths.projectDir,
		...(projects && {projects}),
		ownDenied: [paths.stateFile],
		ownReadOnly: [paths.policyDir, paths.settingsFile],
		...(opts.readOnly && {readOnly: true}),
	});
	if (policy.truncated) log.warn('rules expansion truncated');
	return {
		cwd: paths.projectDir,
		writable: policy.writable,
		readOnly: policy.readOnly,
		deny: policy.deny,
		askRead: policy.askRead,
		askWrite: policy.askWrite,
		home: paths.home,
		shell: opts.shell,
		...(policy.readOnlyChat && {readOnlyChat: true}),
	};
}

// No rules module: no tool runs, so nothing is listed.
export const toolsOffInput = (paths: Paths): PolicyInput => ({
	cwd: paths.projectDir,
	writable: [],
	readOnly: [],
	deny: [],
	askRead: [],
	askWrite: [],
	home: paths.home,
	shell: false,
	readOnlyChat: true,
	toolsOff: true,
});

// Whole at every moment: another chat may be starting and reading the file.
const writePrivate = (file: string, text: string): void => {
	const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
	writeFileSync(tmp, text, {mode: 0o600, flag: 'wx'});
	renameSync(tmp, file);
};

// Writes gemini's settings and yena's policy; done before every start, so a change of the isolated projects or the
// rules files reaches the next start.
export function writeGeminiConfig(paths: Paths, policyDir: string, input: PolicyInput, server?: string): void {
	writeConfig(paths, policyDir, policyToml(input, server));
}

// For a gemini with a system prompt of its own and only the named tools; returns the file GEMINI_SYSTEM_MD names.
export function writeVoiceConfig(paths: Paths, policyDir: string, system: string, tools: string[] = []): string {
	writeConfig(paths, policyDir, closedToml(tools));
	const file = path.join(policyDir, 'system.md');
	// Gemini fills in \${...} in this file.
	writePrivate(file, system.replaceAll('${', '$ {'));
	return file;
}

const INSTRUCTIONS_FILE = 'yena-instructions.md';

// The user's standing instructions as one more context file of gemini's home. Only a gemini that gets the returned
// settings file reads it, so the agents of a module chat and the check of auto mode do not.
export function writeInstructions(paths: Paths, policyDir: string, text: string): string {
	// Gemini puts files named with @ into a context file, but not inside a code block, so all of it is one.
	const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map(m => m[0].length + 1)));
	writePrivate(path.join(paths.geminiHome, INSTRUCTIONS_FILE), `${fence}md\n${text}\n${fence}\n`);
	const settings = path.join(policyDir, 'settings.json');
	writePrivate(settings, `${JSON.stringify({context: {fileName: ['GEMINI.md', INSTRUCTIONS_FILE]}})}\n`);
	return settings;
}

function writeConfig(paths: Paths, policyDir: string, policy: string): void {
	ensurePrivateDir(paths.home);
	ensurePrivateDir(paths.geminiHome);
	ensurePrivateDir(paths.policyDir);
	ensurePrivateDir(policyDir);
	writePrivate(paths.settingsFile, settingsJson());
	writePrivate(path.join(policyDir, 'yena.toml'), policy);
}

// Gemini keeps every conversation under the name of the folder it ran in.
export function forgetAsides(paths: Paths): void {
	const name = path.basename(paths.asideDir);
	for (const kind of ['tmp', 'history']) rmSync(path.join(paths.geminiHome, kind, name), {recursive: true, force: true});
}

// The model for each strength a module chat asks for, by gemini's own names of the current ones.
export const TIER_MODEL = {light: 'flash-lite', standard: 'flash', strong: 'pro', max: 'pro'} as const;

// Every chat has a policy folder of its own: chats run side by side, a read-only one among them.
export const chatPolicyDir = (paths: Paths): string => path.join(paths.policyDir, randomBytes(6).toString('hex'));

export const removePolicy = (dir: string): void => rmSync(dir, {recursive: true, force: true});

const STALE_MS = 24 * 60 * 60 * 1000;

// Folders a crash left behind. Gemini reads its policy only when it starts, and every start writes the folder again.
export function sweepPolicies(paths: Paths, now = Date.now()): void {
	let names: string[];
	try {
		names = readdirSync(paths.policyDir);
	} catch {
		return;
	}
	for (const n of names) {
		const dir = path.join(paths.policyDir, n);
		try {
			if (/^[0-9a-f]{12}$/.test(n) && now - lstatSync(dir).mtimeMs > STALE_MS) removePolicy(dir);
		} catch {
			// gone already
		}
	}
}

// Inside a writable folder, unless a rules file asks before that path is written.
export const editableIn = (roots: readonly string[], ask: readonly string[] = []) => (p: string): boolean => isInside(p, roots) && !isInside(p, ask);

// include: folders added to gemini's workspace (its file tools refuse paths outside it), the isolated projects.
export type SpawnSpec = {script: string; cwd: string; env: NodeJS.ProcessEnv; policyDir: string; include?: string[]; model?: string; sandbox?: string[]};

export function geminiArgs(spec: SpawnSpec): string[] {
	// gemini splits the flag's value at commas, so a folder with one in its name is left out.
	const include = (spec.include ?? []).filter(d => path.isAbsolute(d) && !d.includes(',')).flatMap(d => ['--include-directories', d]);
	return [spec.script, '--acp', '--admin-policy', spec.policyDir, ...include, ...(spec.model ? ['--model', spec.model] : [])];
}

export function spawnAgent(spec: SpawnSpec): AgentProcess {
	const node = [process.execPath, ...geminiArgs(spec)];
	const [cmd, ...args] = spec.sandbox ? ['bwrap', ...spec.sandbox, '--', ...node] : node;
	return spawn(cmd!, args, {cwd: spec.cwd, env: spec.env, stdio: ['pipe', 'pipe', 'pipe']}) as unknown as AgentProcess;
}

export const isInstalled = (paths: Paths): boolean => existsSync(paths.script);

export function runtimeVersion(paths: Paths): string | undefined {
	try {
		const v = readFileSync(path.join(paths.moduleDir, '.runtime', 'version'), 'utf8').trim();
		return /^\d+\.\d+\.\d+([-.\w]*)$/.test(v) ? v : undefined;
	} catch {
		return undefined;
	}
}

export const sandboxMounts = (paths: Paths, input: PolicyInput): string[] => bwrapArgs({...input, settingsFile: paths.settingsFile, tmp: tmpdir()});

// --- whether bubblewrap works here

const isExecutable = (file: string): boolean => {
	try {
		accessSync(file, constants.X_OK);
		return true;
	} catch {
		return false;
	}
};

type Run = (cmd: string, args: string[], opts: {stdio: 'ignore'; timeout: number}) => {status: number | null};

// Why the sandbox cannot run here, or undefined when it can.
export function sandboxProblem(pathVar: string | undefined, run: Run = spawnSync, exists: (file: string) => boolean = isExecutable): string | undefined {
	const dirs = (pathVar ?? '').split(path.delimiter).filter(Boolean);
	if (!dirs.some(dir => exists(path.join(dir, 'bwrap')))) return 'bubblewrap is not installed (rebuild the image: ./yena build, then ./yena rebuild)';
	const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--tmpfs', '/proc', '--unshare-user', '--unshare-pid', '--die-with-parent', '--', 'true'];
	try {
		if (run('bwrap', args, {stdio: 'ignore', timeout: 5000}).status === 0) return undefined;
	} catch {
		// reported below
	}
	return 'bubblewrap cannot create its namespaces in this container (recreate it with the seccomp profile from compose.yaml: ./yena rebuild)';
}
