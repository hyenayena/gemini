import {spawn, spawnSync} from 'node:child_process';
import {accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import type {Logger} from '../../../src/api.js';
import {loadAccountDenied} from './deps/account.js';
import {loadClaudeDenied} from './deps/claude.js';
import {hubDirFor} from './deps/md.js';
import {loadProjectAccess, type ProjectAccessReader} from './deps/project.js';
import {INDEX_MAX_AGE_MS, rulesIndex, rulesLists} from './deps/rules.js';
import {bwrapArgs, isInside, policyToml, settingsJson, type PolicyInput} from './policy.js';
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
	};
}

export const ensurePrivateDir = (dir: string): void => {
	mkdirSync(dir, {recursive: true, mode: 0o700});
	const st = lstatSync(dir);
	if (!st.isDirectory()) throw new Error(`Not a folder: ${dir}`);
	if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error(`Not your folder: ${dir}`);
	chmodSync(dir, 0o700);
};

const uid = (): string => (typeof process.getuid === 'function' ? String(process.getuid()) : 'user');

// Other chats' private run folders in /tmp (outside the sandbox gemini sees the container's /tmp).
const closedTmp = (): string[] => [`yena-claude-${uid()}`, `yena-serve-${uid()}`, `yena-grok-${uid()}`].map(n => path.join(tmpdir(), n));

const ENV_KEEP = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TZ', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'];

// The key never goes into the environment (commands gemini runs would inherit it): it is sent in `authenticate`.
export function buildEnv(base: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const k of ENV_KEEP) if (base[k] !== undefined) env[k] = base[k];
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
};

export async function withProjects(paths: Paths): Promise<ProjectAccessReader | undefined> {
	return loadProjectAccess(paths.dataDir, paths.hubDir);
}

export async function gatherPolicy(env: PolicyEnv, opts: {readOnly?: boolean; shell: boolean}): Promise<PolicyInput> {
	const {paths, log, projects} = env;
	const access = await projects?.read();
	const writable = access?.writable ?? [];
	const index = rulesIndex(paths.dataDir, {root: paths.projectDir});
	const rules = await rulesLists(
		{
			roots: [paths.projectDir, paths.hubDir],
			...(projects && {projects: () => projects.read()}),
			...(projects?.rulesFile && {rulesFile: (name: string) => projects.rulesFile?.(name)}),
			index,
			modules: async () => (await index.layout())?.modules ?? [],
		},
		{maxAgeMs: INDEX_MAX_AGE_MS},
	);
	if (rules.truncated) log.warn('rules expansion truncated');
	const accountDenied = (await loadAccountDenied(paths.dataDir)) ?? [];
	const claudeDenied = (await loadClaudeDenied(paths.dataDir)) ?? [];
	const deny = [
		...accountDenied,
		...claudeDenied,
		...rules.denyRead,
		path.join(paths.projectDir, '.yena'),
		path.join(homedir(), '.ssh'),
		paths.stateFile,
		...closedTmp(),
	];
	return {
		cwd: paths.projectDir,
		writable,
		readOnly: [...rules.denyWrite, ...rules.rulesFiles, paths.policyDir, paths.settingsFile],
		deny,
		askRead: rules.askRead,
		askWrite: rules.askWrite,
		home: paths.home,
		shell: opts.shell,
		...(opts.readOnly && {readOnlyChat: true}),
	};
}

const writePrivate = (file: string, text: string): void => {
	writeFileSync(file, text, {mode: 0o600});
	chmodSync(file, 0o600);
};

// Writes gemini's settings and yena's policy; done before every start, so a change of the isolated projects or the
// rules files reaches the next start.
export function writeGeminiConfig(paths: Paths, input: PolicyInput): void {
	ensurePrivateDir(paths.home);
	ensurePrivateDir(paths.geminiHome);
	ensurePrivateDir(paths.policyDir);
	writePrivate(paths.settingsFile, settingsJson());
	writePrivate(path.join(paths.policyDir, 'yena.toml'), policyToml(input));
}

export const editableIn = (roots: readonly string[]) => (p: string): boolean => isInside(p, roots);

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
