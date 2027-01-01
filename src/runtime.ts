import {spawn, spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {accessSync, constants, existsSync, lstatSync, readdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {cleanEnv, ensurePrivateDir, type AgentProcess, type ModelPaths} from './deps/connector.js';
import {writeFileAtomicSync} from './deps/host.js';
import {bwrapArgs, closedToml, policyToml, settingsJson, type PolicyInput} from './policy.js';

export type Paths = ModelPaths & {
	// Gemini CLI's entry script; it runs on yena's own node.
	script: string;
	geminiHome: string;
	settingsFile: string;
	// The admin-tier policy folder, outside gemini's home.
	policyDir: string;
};

export function geminiPaths(base: ModelPaths): Paths {
	const geminiHome = path.join(base.home, '.gemini');
	return {
		...base,
		script: path.join(base.moduleDir, '.runtime', 'gemini', 'bundle', 'gemini.js'),
		geminiHome,
		settingsFile: path.join(geminiHome, 'settings.json'),
		policyDir: path.join(base.dataDir, 'policy'),
	};
}

// The key never goes into the environment (commands gemini runs would inherit it): it is sent in `authenticate`.
export const buildEnv = (base: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv =>
	cleanEnv(base, {HOME: home, GEMINI_CLI_HOME: home, GEMINI_CLI_NO_RELAUNCH: 'true', GEMINI_SANDBOX: 'false', NO_BROWSER: 'true'});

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
	writeFileAtomicSync(file, system.replaceAll('${', '$ {'));
	return file;
}

const INSTRUCTIONS_FILE = 'yena-instructions.md';

// The user's standing instructions as one more context file of gemini's home. Only a gemini that gets the returned
// settings file reads it, so the agents of a module chat and the check of auto mode do not.
export function writeInstructions(paths: Paths, policyDir: string, text: string): string {
	// Gemini puts files named with @ into a context file, but not inside a code block, so all of it is one.
	const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map(m => m[0].length + 1)));
	writeFileAtomicSync(path.join(paths.geminiHome, INSTRUCTIONS_FILE), `${fence}md\n${text}\n${fence}\n`);
	const settings = path.join(policyDir, 'settings.json');
	writeFileAtomicSync(settings, `${JSON.stringify({context: {fileName: ['GEMINI.md', INSTRUCTIONS_FILE]}})}\n`);
	return settings;
}

function writeConfig(paths: Paths, policyDir: string, policy: string): void {
	ensurePrivateDir(paths.home);
	ensurePrivateDir(paths.geminiHome);
	ensurePrivateDir(paths.policyDir);
	ensurePrivateDir(policyDir);
	writeFileAtomicSync(paths.settingsFile, settingsJson());
	writeFileAtomicSync(path.join(policyDir, 'yena.toml'), policy);
}

// Gemini keeps every conversation under the name of the folder it ran in.
export function forgetAsides(paths: Paths): void {
	const name = path.basename(paths.asideDir);
	for (const kind of ['tmp', 'history']) rmSync(path.join(paths.geminiHome, kind, name), {recursive: true, force: true});
}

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
		// quiet: there is no such folder before the first chat
		return;
	}
	for (const n of names) {
		const dir = path.join(paths.policyDir, n);
		try {
			if (/^[0-9a-f]{12}$/.test(n) && now - lstatSync(dir).mtimeMs > STALE_MS) removePolicy(dir);
		} catch {
			// quiet: it is gone already
		}
	}
}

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

/** The mounts of a start and where gemini's script is inside them. */
export function sandboxMounts(paths: Paths, input: PolicyInput): {sandbox: string[]; script: string} {
	const tmp = tmpdir();
	const from = path.dirname(path.dirname(paths.script));
	const to = path.join(tmp, 'gemini-program');
	return {sandbox: bwrapArgs({...input, settingsFile: paths.settingsFile, tmp, program: {from, to}}), script: path.join(to, path.relative(from, paths.script))};
}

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
	if (!dirs.some(dir => exists(path.join(dir, 'bwrap')))) return 'bubblewrap is not installed (rebuild the image: ./yenapi build, then ./yenapi rebuild)';
	const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--tmpfs', '/proc', '--unshare-user', '--unshare-pid', '--die-with-parent', '--', 'true'];
	try {
		if (run('bwrap', args, {stdio: 'ignore', timeout: 5000}).status === 0) return undefined;
	} catch {
		// quiet: reported below
	}
	return 'bubblewrap cannot create its namespaces in this container (recreate it with the seccomp profile from compose.yaml: ./yenapi rebuild)';
}
