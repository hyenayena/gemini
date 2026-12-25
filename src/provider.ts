import {randomUUID} from 'node:crypto';
import type {CommandBridge, Credentials, Logger} from '../../../src/api.js';
import {findApiKey, NO_KEY, redactKeys, type ApiKey} from './credentials.js';
import {
	isFollowUp,
	isInteractive,
	narrowReader,
	makeReveal,
	makeScrub,
	type AskEnv,
	type ChatEvent,
	type ChatProfile,
	type ChatProvider,
	type OpenedChat,
	type OpenEnv,
	type OpenRequest,
	type Origin,
	type TableEntry,
	type Workspace,
} from './deps/chat.js';
import {Aside} from './aside.js';
import {createJudge, JUDGE_TIMEOUT_MS, judgePrompt} from './auto.js';
import {consoleToolName} from './map.js';
import {
	buildEnv,
	chatPolicyDir,
	editableIn,
	ensurePrivateDir,
	forgetAsides,
	gatherPolicy,
	isInstalled,
	removePolicy,
	runtimeVersion,
	sandboxMounts,
	sandboxProblem,
	spawnAgent,
	sweepPolicies,
	TIER_MODEL,
	withProjects,
	writeGeminiConfig,
	writeInstructions,
	writeVoiceConfig,
	type Paths,
	type SpawnSpec,
} from './runtime.js';
import {presentDirs, userDecides} from './policy.js';
import {loadRulesPolicy, NO_RULES_NOTICE, type RulesPolicy} from './deps/rules.js';
import {GeminiChatSession, type AgentProcess, type Launch} from './session.js';
import {seedText} from './seed.js';
import {instructionsToEdit, readInstructions} from './instructions.js';
import {createSkills} from './skills.js';
import {isModelId, NOT_IN_RECORD, Store} from './store.js';
import {checkTools, createTable, TABLE_TOOLS} from './table.js';

export type ProviderDeps = {
	paths: Paths;
	store: Store;
	log: Logger;
	credentials?: Credentials;
	env: NodeJS.ProcessEnv;
	// The installed modules, for their skills.
	modules?: readonly {name: string; skill?: string}[];
	// Tests replace gemini and the bubblewrap probe.
	spawn?: (spec: SpawnSpec) => AgentProcess;
	sandboxProblem?: () => string | undefined;
	// Tests replace the rules module (null: not installed).
	rules?: () => Promise<RulesPolicy | undefined>;
	askTimeoutMs?: number;
};

export type Hub = {
	open: Map<GeminiChatSession, {startedAt: number}>;
	// Chats that are starting: they count as open, and their session cannot be opened twice.
	opening: Set<{resume?: string}>;
	asking: AbortController | undefined;
};

export const createHub = (): Hub => ({open: new Map(), opening: new Set(), asking: undefined});

// As many as the claude module holds.
export const MAX_OPEN = 8;
export const MAX_WORKING = 4;

export const openSessions = (hub: Hub): GeminiChatSession[] => [...hub.open.keys()].filter(s => s.state !== 'closed');

const ASK_THERE = 'That chat is open; ask there, or start a new one';
const ASK_TIMEOUT_MS = 5 * 60 * 1000;
const ASIDE_IDLE_MS = 10 * 60 * 1000;
const AGENT_TIMEOUT_MS = 3 * 60 * 1000;
// The chat a new one copies: all of it, or up to and with prompt `until`; `seed` tells it to gemini.
type ForkFrom = {source: string; until?: string; seed: string};

const NOT_INSTALLED = 'Gemini CLI is not installed. Run modules/gemini/bin/install.';

// Fails closed: whatever is not known to be interactive (a missing or unexpected value included) is unattended.
const interactiveOrigin = (origin: Origin): boolean => isInteractive(origin);

export function createGeminiProvider(deps: ProviderDeps, hub: Hub): ChatProvider {
	const isOpen = (id: string | undefined): boolean =>
		id !== undefined && (openSessions(hub).some(s => s.sessionId === id) || [...hub.opening].some(o => o.resume === id));

	const admitTurn = (): void => {
		if (openSessions(hub).filter(s => s.state === 'running').length >= MAX_WORKING) {
			throw new Error(`${MAX_WORKING} chats are working right now, the most at once. Your message stays in the input; send it when one of them is done.`);
		}
	};
	const {paths, store, log} = deps;
	const redact = (text: string) => redactKeys(text);
	const scrub = makeScrub(redact);
	const reveal = makeReveal(redact);
	const probe = deps.sandboxProblem ?? (() => sandboxProblem(deps.env['PATH']));

	// Gemini cannot copy a session, so a copy of a chat is a new session that is told the conversation so far.
	const forkFrom = (source: string, until: string | undefined): ForkFrom => {
		const prompts = store.prompts(source);
		const at = until === undefined ? prompts.length - 1 : prompts.findIndex(p => p.uuid === until);
		if (at < 0) throw new Error(NOT_IN_RECORD);
		return {source, ...(until !== undefined && {until}), seed: seedText(store.history(source, undefined, prompts[at + 1]?.uuid))};
	};

	const key = async (): Promise<ApiKey> => {
		if (!isInstalled(paths)) throw new Error(NOT_INSTALLED);
		const found = await findApiKey(deps.credentials, deps.env, log);
		if (!found) throw new Error(NO_KEY);
		return found;
	};

	// The shell sandbox when it is on and works; when it is on and does not, the chat runs without it and without a shell.
	const sandboxFor = (notice: (text: string) => void): {on: boolean; shell: boolean} => {
		if (store.read().sandbox !== 'on') return {on: false, shell: true};
		const problem = probe();
		if (problem === undefined) return {on: true, shell: true};
		log.warn('gemini sandbox unavailable');
		notice(`The Gemini shell sandbox cannot start (${problem}); the shell is off in this chat.`);
		return {on: false, shell: false};
	};

	const makeSession = async (apiKey: ApiKey, opts: {resume?: string; model?: string; mode?: OpenRequest['mode']; readOnly?: boolean; record: boolean; notice: (text: string) => void; bridge?: CommandBridge; from?: ForkFrom; profile?: ChatProfile; table?: readonly TableEntry[]; workspace?: Workspace}) => {
		const rules = await (deps.rules ?? loadRulesPolicy)();
		if (!rules) {
			log.warn('rules module missing: tools off');
			opts.notice(NO_RULES_NOTICE);
		}
		// Without tools there is no shell to sandbox.
		const sandbox = rules ? sandboxFor(opts.notice) : {on: false, shell: false};
		const wide = await withProjects(paths);
		const projects = wide && narrowReader(wide, opts.workspace);
		const policy = await gatherPolicy({paths, log, ...(projects && {projects}), ...(rules && {rules})}, {shell: sandbox.shell, ...(opts.readOnly && {readOnly: true})});
		const env = buildEnv(deps.env, paths.home);
		const spawn = deps.spawn ?? spawnAgent;
		sweepPolicies(paths);
		const policyDir = chatPolicyDir(paths);
		const {profile} = opts;
		const cwd = profile ? paths.tableDir : paths.projectDir;
		if (profile) ensurePrivateDir(paths.tableDir);
		const voiceDirs: string[] = [];
		// A second Gemini beside this chat, with no tools; it needs no sandbox, for it runs nothing.
		const aside = (system: string, model: string, o: {remembers: boolean; idleMs: number; timeoutMs: number}): Aside => {
			const dir = chatPolicyDir(paths);
			voiceDirs.push(dir);
			return new Aside({
				...o,
				spawn: () => {
					ensurePrivateDir(paths.asideDir);
					return spawn({script: paths.script, cwd: paths.asideDir, env: {...env, GEMINI_SYSTEM_MD: writeVoiceConfig(paths, dir, system)}, policyDir: dir, model});
				},
				auth: {methodId: 'gemini-api-key', _meta: {'api-key': apiKey.value}},
				session: {cwd: paths.asideDir, mcpServers: []},
				redact,
				log,
			});
		};
		const start = (launch: Launch): AgentProcess => {
			const instructions = profile?.loadInstructions === false ? undefined : readInstructions(paths.hubDir, policy.deny, opts.notice);
			if (profile) {
				const tools = policy.toolsOff || launch.server === undefined ? [] : TABLE_TOOLS.map(t => consoleToolName(launch.server!, t));
				const system = `${profile.appendSystemPrompt}${instructions !== undefined ? `\n\n${instructions}` : ''}${tools.length > 0 ? `\n\nHere the tool Agent is called ${tools[0]} and the tool SendMessage is called ${tools[1]}.` : ''}`;
				return spawn({script: paths.script, cwd, env: {...env, GEMINI_SYSTEM_MD: writeVoiceConfig(paths, policyDir, system, tools)}, policyDir, ...(launch.model !== undefined && {model: launch.model})});
			}
			writeGeminiConfig(paths, policyDir, policy, launch.server);
			const spec: SpawnSpec = {
				script: paths.script,
				cwd: paths.projectDir,
				env: {...env, ...(instructions !== undefined && {GEMINI_CLI_SYSTEM_SETTINGS_PATH: writeInstructions(paths, policyDir, instructions)})},
				policyDir,
				include: policy.readOnlyChat ? [] : presentDirs(policy.writable).filter(d => d !== paths.projectDir),
				...(launch.model !== undefined && {model: launch.model}),
				...(sandbox.on && {sandbox: sandboxMounts(paths, policy)}),
			};
			return spawn(spec);
		};
		const record = opts.record;
		const skills = opts.readOnly || profile || policy.toolsOff || !opts.bridge ? undefined : createSkills({hub: paths.hubDir, deny: policy.deny, ...(deps.modules && {modules: deps.modules})});
		const toEdit = opts.readOnly || profile || opts.workspace || policy.toolsOff || policy.readOnlyChat ? undefined : instructionsToEdit(paths.hubDir, [...policy.deny, ...policy.readOnly]);
		// `chat continue` goes back to the last ordinary chat the user wrote in, not to an empty one.
		const goBackTo = (id: string): void => {
			if (store.read().lastSessionId !== id) store.update({lastSessionId: id});
		};
		const session = new GeminiChatSession({
			spawn: start,
			cwd,
			apiKey: apiKey.value,
			...(profile
				? {
						table: createTable({
							profile,
							voice: name =>
								aside(profile.agents[name]!.prompt, TIER_MODEL[profile.agents[name]!.tier ?? 'light'], {remembers: true, idleMs: profile.keepAliveMs ?? ASIDE_IDLE_MS, timeoutMs: AGENT_TIMEOUT_MS}),
							redact,
							log,
							...(opts.table && {earlier: opts.table}),
						}),
					}
				: !opts.readOnly &&
					!policy.toolsOff && {
						auto: {
							judge: createJudge({
								voice: aside(
									judgePrompt({projectDir: cwd, writable: policy.readOnlyChat ? [] : policy.writable, ask: [...policy.askRead, ...policy.askWrite], sandboxed: sandbox.on}),
									TIER_MODEL.standard,
									{remembers: false, idleMs: ASIDE_IDLE_MS, timeoutMs: JUDGE_TIMEOUT_MS},
								),
								log,
							}),
							userDecides: userDecides(policy, cwd),
						},
					}),
			...(opts.resume && {resume: opts.resume}),
			...(opts.mode && {mode: opts.mode}),
			redact,
			log,
			editable: editableIn(policy.readOnlyChat ? [] : policy.writable, policy.askWrite),
			...((opts.readOnly || policy.toolsOff) && {denyAll: true}),
			...(opts.model && {model: opts.model}),
			...(opts.bridge && {commandBridge: opts.bridge}),
			...(toEdit && {instructionsFile: toEdit}),
			...(skills && {skills}),
			...(!opts.readOnly && {admitTurn}),
			...(opts.from && {seed: opts.from.seed}),
			hooks: {
				forked: id => opts.from && store.fork(opts.from.source, id, opts.from.until),
				session: (id, model) => {
					if (!record || profile) return;
					if (opts.resume || opts.from) goBackTo(id);
					if (model && isModelId(model)) store.update({lastModel: model});
				},
				user: (id, text) => {
					if (!record) return;
					store.user(id, text, randomUUID());
					if (!profile) goBackTo(id);
				},
				assistant: (id, text) => record && store.assistant(id, text),
				turnEnd: (id, outcome) => record && store.end(id, outcome),
			},
		});
		return {session, sandboxed: sandbox.on, cleanup: () => [policyDir, ...voiceDirs].forEach(removePolicy)};
	};

	const runAsk = async (text: string, fresh: boolean, interactive: boolean, io: AskEnv): Promise<void> => {
		const apiKey = await key();
		const state = store.read();
		const resume = fresh || !interactive ? undefined : state.lastSessionId;
		if (isOpen(resume)) throw new Error(ASK_THERE);
		const {session, cleanup} = await makeSession(apiKey, {
			...(resume && (store.unsent(resume) ? {from: forkFrom(resume, undefined)} : {resume})),
			...(state.chatModel && {model: state.chatModel}),
			readOnly: true,
			record: interactive,
			notice: io.print,
		});
		const controller = hub.asking ?? new AbortController();
		const timer = setTimeout(() => controller.abort(), deps.askTimeoutMs ?? ASK_TIMEOUT_MS);
		timer.unref?.();
		const onAbort = () => controller.abort();
		io.signal?.addEventListener('abort', onAbort, {once: true});
		const parts: string[] = [];
		try {
			io.print('Asking yena (Gemini)…');
			const outcome = await new Promise<{outcome: string; error?: string}>((resolve, reject) => {
				const off = session.subscribe((e: ChatEvent) => {
					if (e.type === 'ui' && e.event.kind === 'text') parts.push(e.event.text);
					if (e.type === 'turn-end') {
						off();
						resolve({outcome: e.outcome, ...(e.error !== undefined && {error: e.error})});
					}
				});
				controller.signal.addEventListener('abort', () => void session.interrupt(), {once: true});
				session.start().then(
					() => {
						if (controller.signal.aborted) throw new Error('The ask was stopped or timed out');
						session.send(text);
					},
				).catch((err: unknown) => {
					off();
					reject(err as Error);
				});
			});
			if (outcome.outcome !== 'ok') throw new Error(controller.signal.aborted ? 'The ask was stopped or timed out' : (outcome.error ?? `The ask ended: ${outcome.outcome}`));
			io.print(scrub(parts.join('\n\n')));
			io.print(scrub(`[session ${(session.sessionId ?? '').slice(0, 8)} · model ${session.model ?? 'unknown'} · ${apiKey.account}]`));
		} finally {
			clearTimeout(timer);
			io.signal?.removeEventListener('abort', onAbort);
			session.close();
			cleanup();
		}
	};

	const provider: ChatProvider = {
		id: 'gemini',
		label: 'Gemini CLI',
		modes: ['default', 'acceptEdits', 'plan', 'auto'],
		profiles: true,
		workspaces: true,
		redact,

		admit: async () => {
			if (hub.asking) throw new Error('An ask is already running');
			if (!(await findApiKey(deps.credentials, deps.env, log))) throw new Error(NO_KEY);
		},

		openingModel: async req => {
			const state = store.read();
			return req.model ?? state.chatModel ?? (req.fresh ? undefined : state.lastModel);
		},

		open: async (req: OpenRequest, io: OpenEnv): Promise<OpenedChat | undefined> => {
			if (hub.asking) throw new Error('An ask is already running');
			const {profile} = req;
			if (profile) checkTools(profile);
			const interactive = interactiveOrigin(req.origin);
			if (req.resume && !interactive) throw new Error('A chat of yours cannot be resumed by an unattended run');
			const apiKey = await key();
			const state = store.read();
			// Unattended runs start fresh and are not recorded: the session list is the user's.
			const resume = interactive ? (req.resume ?? (req.fresh || profile ? undefined : state.lastSessionId)) : undefined;
			const model = req.model ?? (profile?.mainTier ? TIER_MODEL[profile.mainTier] : state.chatModel);
			const forking = resume !== undefined && (req.fork === true || store.unsent(resume));
			if (openSessions(hub).length + hub.opening.size >= MAX_OPEN) throw new Error(`${MAX_OPEN} chats are open here, the most at once; end one first`);
			if (!forking && isOpen(resume)) throw new Error('This chat is already open');
			const opening = {...(resume && !forking && {resume})};
			if (openSessions(hub).length + hub.opening.size === 0) forgetAsides(paths);
			hub.opening.add(opening);
			let made: Awaited<ReturnType<typeof makeSession>> | undefined;
			try {
				made = await makeSession(apiKey, {
					...(profile && {profile, ...(req.table && {table: req.table})}),
					...(forking ? {from: forkFrom(resume, req.fork ? req.resumeAt : undefined)} : resume && {resume}),
					...(model && {model}),
					...(req.mode && {mode: req.mode}),
					record: interactive,
					notice: io.notice,
					...(io.commandBridge && {bridge: io.commandBridge}),
					...(req.workspace && {workspace: req.workspace}),
				});
				await made.session.start();
			} catch (err) {
				made?.cleanup();
				throw err;
			} finally {
				hub.opening.delete(opening);
			}
			const {session, sandboxed, cleanup} = made;
			if (resume) session.title = store.title(session.sessionId ?? resume);
			hub.open.set(session, {startedAt: Date.now()});
			log.info('chat opened', {...(profile && {profile: profile.id}), resumed: resume !== undefined, forked: forking, interactive, sandboxed});
			return {
				session,
				scrub,
				reveal,
				projectDir: paths.projectDir,
				...(session.model !== undefined && {model: session.model}),
				account: apiKey.account,
				...(resume && {resume}),
				detachedWhileRunning: () => false,
				admitSend: origin => {
					// A follow-up is the outcome of work the user started from this chat; the chat module bounds what it may start.
					if (!interactiveOrigin(origin) && !isFollowUp(origin) && interactive) throw new Error('The open chat does not take messages from unattended runs');
				},
				close: () => session.close(),
				flush: async () => {
					hub.open.delete(session);
					cleanup();
				},
			};
		},

		lastSession: async () => store.read().lastSessionId,
		sessions: async limit => store.sessions(limit),
		history: async (id, opts) => store.history(id, opts?.limit, opts?.until),
		prompts: async id => store.prompts(id),
		detail: async id => store.detail(id),
		title: async id => store.title(id),
		rename: async (id, name) => {
			store.rename(id, name);
			for (const s of openSessions(hub)) if (s.sessionId === id) s.setTitle(name);
		},
		projectDir: () => paths.projectDir,

		running: async () => {
			const sessions = openSessions(hub).map(s => ({
				kind: 'chat' as const,
				where: 'local' as const,
				state: s.pendingPermissions.length > 0 ? ('waiting-permission' as const) : s.state === 'running' ? ('running' as const) : ('idle' as const),
				...(s.title && {title: scrub(s.title).slice(0, 80)}),
				...(s.sessionId && {session8: s.sessionId.slice(0, 8)}),
				startedAt: hub.open.get(s)!.startedAt,
				pid: process.pid,
				pending: s.pendingPermissions.length,
				queued: 0,
			}));
			return {sessions, starting: hub.opening.size > 0};
		},

		stop: async id => {
			const open = openSessions(hub);
			if (id === undefined) {
				if (hub.asking) {
					hub.asking.abort();
					return {kind: 'ask', via: 'signal'};
				}
				if (open.length === 0) return undefined;
				await Promise.all(open.map(s => s.interrupt()));
				return {kind: 'chat', via: 'signal'};
			}
			const found = open.filter(s => (s.sessionId ?? '').startsWith(id.toLowerCase()));
			if (found.length === 0) throw new Error(`No running session matches "${scrub(id).slice(0, 40)}". Usage: chat stop [session]`);
			if (found.length > 1) throw new Error(`Several running sessions match "${scrub(id).slice(0, 40)}"; give more of the id`);
			await found[0]!.interrupt();
			return {kind: 'chat', via: 'signal'};
		},

		commandHints: () => [...(openSessions(hub).at(-1)?.commands ?? [])],

		describe: async () => {
			const state = store.read();
			return [
				{label: 'Session', value: scrub(state.lastSessionId ?? '(none)')},
				{label: 'Model', value: scrub(state.lastModel ?? '(unknown)')},
				{label: 'Chat model', value: scrub(state.chatModel ?? 'default')},
				{label: 'Gemini CLI', value: isInstalled(paths) ? (runtimeVersion(paths) ?? 'installed') : '(not installed)'},
				{label: 'Shell sandbox', value: state.sandbox === 'on' ? 'on' : 'off'},
			];
		},

		ask: async (req, io) => {
			if (hub.asking) throw new Error('An ask is already running');
			// Taken before the first wait, so a second ask cannot start beside it.
			hub.asking = new AbortController();
			try {
				await runAsk(req.text, req.fresh, interactiveOrigin(req.origin), io);
			} finally {
				hub.asking = undefined;
			}
		},

		validModel: isModelId,
	};
	return provider;
}
