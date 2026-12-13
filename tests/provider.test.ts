import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {CredentialAccount, Credentials} from '../../../src/api.js';
import {createGeminiProvider, type Hub} from '../src/provider.js';
import {resolvePaths, type SpawnSpec} from '../src/runtime.js';
import {Store} from '../src/store.js';
import {FakeAgent, noopLog} from './helpers.js';

const KEY = 'AIza' + 'K3y_'.repeat(9);

const setup = (opts: {key?: boolean; sandbox?: 'on'; problem?: string; noRules?: boolean; onPrompt?: (agent: FakeAgent) => void} = {}) => {
	const root = mkdtempSync(path.join(tmpdir(), 'gemini-provider-'));
	const moduleDir = path.join(root, 'modules', 'gemini');
	mkdirSync(path.join(moduleDir, '.runtime', 'gemini', 'bundle'), {recursive: true});
	writeFileSync(path.join(moduleDir, '.runtime', 'gemini', 'bundle', 'gemini.js'), '');
	const dataDir = path.join(root, 'data', 'gemini');
	mkdirSync(dataDir, {recursive: true});
	const paths = resolvePaths(dataDir, moduleDir);
	const accounts: CredentialAccount[] = opts.key ? [{name: 'mykey', kind: 'gemini-key', fields: {}, secrets: ['key'], disabled: false, missing: []}] : [];
	const credentials: Credentials = {
		available: () => true,
		grants: async () => [],
		list: async () => accounts,
		read: async () => KEY,
		write: async () => undefined,
		create: async () => accounts[0]!,
		remove: async () => undefined,
	};
	const store = new Store(paths.stateFile, paths.historyDir);
	if (opts.sandbox) store.update({sandbox: opts.sandbox});
	const agents: FakeAgent[] = [];
	const spawns: SpawnSpec[] = [];
	const hub: Hub = {open: undefined, asking: undefined};
	const provider = createGeminiProvider(
		{
			paths,
			store,
			log: noopLog,
			credentials,
			env: {PATH: '/bin', ANTHROPIC_API_KEY: 'sk-ant-secret', GEMINI_API_KEY: ''},
			sandboxProblem: () => opts.problem,
			...(opts.noRules && {rules: async () => undefined}),
			spawn: spec => {
				spawns.push(spec);
				const agent = new FakeAgent();
				agent.handlers['session/prompt'] = (_p, msg) => {
					opts.onPrompt?.(agent);
					agent.update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: `answer to ${_p.prompt.at(-1).text}`}});
					setTimeout(() => agent.reply(msg.id!, {stopReason: 'end_turn'}), 2);
					return undefined;
				};
				agents.push(agent);
				return agent.process();
			},
		},
		hub,
	);
	return {provider, paths, store, agents, spawns, hub};
};

const notices: string[] = [];
const io = {print: () => undefined, notice: (t: string) => void notices.push(t), wait: async () => true};

test('a chat runs on the key, sent in the request, with yena-only settings, the admin policy and a clean environment', async () => {
	const {provider, paths, agents, spawns, store} = setup({key: true});
	const opened = await provider.open({origin: 'user', fresh: true}, io);
	assert.ok(opened);
	assert.deepEqual(agents[0]!.received[1]!.params, {methodId: 'gemini-api-key', _meta: {'api-key': KEY}});
	assert.equal(opened.account, 'mykey');
	const spec = spawns[0]!;
	assert.equal(spec.env['HOME'], paths.home);
	assert.equal(spec.env['GEMINI_API_KEY'], undefined);
	assert.equal(spec.env['ANTHROPIC_API_KEY'], undefined);
	assert.equal(spec.policyDir, paths.policyDir);
	assert.equal(spec.sandbox, undefined);
	assert.deepEqual(spec.include, []);
	assert.match(readFileSync(paths.settingsFile, 'utf8'), /"selectedType": "gemini-api-key"/);
	assert.match(readFileSync(path.join(paths.policyDir, 'yena.toml'), 'utf8'), /decision = "deny"/);
	assert.equal(store.read().lastSessionId, 'sess-1');
	await assert.rejects(provider.open({origin: 'user', fresh: true}, io), /A chat is already open/);
	assert.throws(() => opened.admitSend('unattended'), /does not take messages from unattended runs/);
	opened.close();
	await opened.flush();
	assert.equal(provider.redact(`key ${KEY}`), 'key [gemini key]');
});

test('without a key every run is refused', async () => {
	const none = setup({});
	await assert.rejects(none.provider.admit('user'), /needs an API key/);
	await assert.rejects(none.provider.open({origin: 'user', fresh: true}, io), /needs an API key/);
});

test('an unattended run starts fresh, is not recorded and cannot resume a chat of yours', async () => {
	const {provider, agents, store} = setup({key: true});
	store.update({lastSessionId: 'old-1'});
	await provider.admit('unattended');
	const opened = await provider.open({origin: 'unattended', fresh: false}, io);
	assert.ok(opened);
	assert.equal(agents[0]!.received[2]!.method, 'session/new');
	assert.equal(store.read().lastSessionId, 'old-1');
	opened.close();
	await opened.flush();
	await assert.rejects(provider.open({origin: 'unattended', fresh: false, resume: 'old-1'}, io), /cannot be resumed by an unattended run/);
});

test('the sandbox wraps gemini in bubblewrap; when it cannot start the shell is off and the chat says so', async () => {
	const on = setup({key: true, sandbox: 'on'});
	const opened = await on.provider.open({origin: 'user', fresh: true}, io);
	const mounts = on.spawns[0]!.sandbox!;
	assert.ok(mounts.includes('--ro-bind') && mounts.includes(on.paths.home));
	assert.doesNotMatch(readFileSync(path.join(on.paths.policyDir, 'yena.toml'), 'utf8'), /toolName = "run_shell_command"/);
	opened!.close();
	await opened!.flush();

	notices.length = 0;
	const broken = setup({key: true, sandbox: 'on', problem: 'bubblewrap is not installed'});
	const second = await broken.provider.open({origin: 'user', fresh: true}, io);
	assert.equal(broken.spawns[0]!.sandbox, undefined);
	assert.match(readFileSync(path.join(broken.paths.policyDir, 'yena.toml'), 'utf8'), /toolName = "run_shell_command"\ndecision = "deny"/);
	assert.match(notices[0]!, /shell is off/);
	second!.close();
	await second!.flush();
});

test('without the rules module the chat only talks: every tool refused, no shell, sandbox or extra folders, and it says so', async () => {
	notices.length = 0;
	let permission: unknown;
	const {provider, paths, spawns} = setup({
		key: true,
		sandbox: 'on',
		noRules: true,
		onPrompt: agent =>
			void agent
				.ask('session/request_permission', {
					sessionId: 'sess-1',
					toolCall: {toolCallId: 'r', title: 'read', kind: 'read'},
					options: [
						{optionId: 'y', name: 'Allow', kind: 'allow_once'},
						{optionId: 'n', name: 'Reject', kind: 'reject_once'},
					],
				})
				.then(r => (permission = r.result)),
	});
	const opened = await provider.open({origin: 'user', fresh: true}, io);
	assert.ok(opened);
	assert.match(notices[0]!, /rules module is not installed/);
	assert.equal(spawns[0]!.sandbox, undefined);
	assert.deepEqual(spawns[0]!.include, []);
	const policy = readFileSync(path.join(paths.policyDir, 'yena.toml'), 'utf8');
	assert.equal(policy.match(/\[\[rule\]\]/g)?.length, 1);
	assert.match(policy, /toolName = "\*"\ndecision = "deny"\npriority = 999/);
	opened.session.send('hi');
	while (permission === undefined) await new Promise(r => setTimeout(r, 2));
	assert.deepEqual(permission, {outcome: {outcome: 'selected', optionId: 'n'}});
	opened.close();
	await opened.flush();
});

test('ask: a read-only one-shot that prints the answer and records it', async () => {
	const {provider, paths, store} = setup({key: true});
	const lines: string[] = [];
	await provider.ask({origin: 'user', text: 'what is up', fresh: true}, {print: t => lines.push(t)});
	assert.ok(lines.includes('answer to what is up'));
	assert.match(lines.at(-1)!, /^\[session sess-1 · model gemini-2\.5-pro · mykey\]$/);
	assert.match(readFileSync(path.join(paths.policyDir, 'yena.toml'), 'utf8'), /denyMessage = "This chat is read-only"/);
	assert.deepEqual(store.history('sess-1'), [
		{role: 'user', text: 'what is up'},
		{role: 'assistant', text: 'answer to what is up'},
	]);
});

test('sessions, history, rename and the chat model', async () => {
	const {provider, store, spawns} = setup({key: true});
	store.update({chatModel: 'gemini-2.5-flash'});
	assert.equal(await provider.openingModel!({origin: 'user', fresh: true}), 'gemini-2.5-flash');
	const opened = await provider.open({origin: 'user', fresh: true}, io);
	assert.equal(spawns[0]!.model, 'gemini-2.5-flash');
	opened!.session.send('hello');
	while (opened!.session.state === 'running') await new Promise(r => setTimeout(r, 2));
	await provider.rename('sess-1', 'Greeting');
	assert.equal(opened!.session.title, 'Greeting');
	const list = await provider.sessions(5);
	assert.equal(list[0]!.title, 'Greeting');
	assert.equal((await provider.running()).sessions.length, 1);
	opened!.close();
	await opened!.flush();
	assert.equal((await provider.running()).sessions.length, 0);
	assert.equal(provider.validModel('gemini-2.5-pro'), true);
	assert.equal(provider.validModel('rm -rf'), false);
});
