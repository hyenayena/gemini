import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import type {ChatPolicy} from '../src/deps/connector.js';
import {policyRules, WRITE_TOOLS, type PolicyInput} from '../src/policy.js';
import {createGemini} from '../src/adapter.js';
import {modelPaths, Store, type PathPolicy, type PolicyRequest, type Verdict} from '../src/deps/testing.js';
import {decide, gatherPolicy, loadRulesKit, loadRulesPolicy, noopLog} from './helpers.js';

const {checkConformance, conformanceFixture} = await loadRulesKit();
const fx = conformanceFixture('gemini');
after(fx.remove);

// gemini's reader of the isolated projects, over the fixture's.
const projects = {dataDir: '', read: () => fx.request.projects!.read(), readSync: () => undefined};

const base = {...modelPaths(fx.request.dataDir, '/app/modules/gemini'), projectDir: fx.request.projectDir};
const {adapter, paths} = createGemini({paths: base, store: new Store(base.stateFile, base.historyDir), log: noopLog, env: {}});

const withShell = (policy: ChatPolicy): PolicyInput => ({...policy, cwd: paths.projectDir, home: paths.home, shell: true});

// Gemini's policy engine on a file tool call; no rule left means gemini's own default, which lets a read through.
const judgeOf = (rules: ReturnType<typeof policyRules>) => (p: string, access: 'read' | 'write'): Verdict => {
	const tool = access === 'read' ? 'read_file' : 'write_file';
	const d = decide(rules, tool, access === 'read' ? {file_path: p} : {file_path: p, content: 'x'});
	return d === 'deny' ? 'deny' : d === 'ask_user' ? 'ask' : 'allow';
};

// The rules module as gemini calls it, seeing the fixture's home and temp folder; it keeps what it answered.
const spied = async () => {
	const rules = await loadRulesPolicy();
	assert.ok(rules);
	const seen: {req?: PolicyRequest; policy?: PathPolicy} = {};
	const spy = {
		resolvePolicy: async (req: PolicyRequest) => {
			seen.req = req;
			seen.policy = await rules.resolvePolicy({...req, home: fx.paths.home, tmp: fx.paths.tmp});
			return seen.policy;
		},
	};
	return {spy: {...spy, ...(rules.reachOf && {reachOf: rules.reachOf})}, seen};
};

test('the policy gemini writes is at least as strict as the rules module\'s', async () => {
	const {spy, seen} = await spied();
	const input = withShell(await gatherPolicy(adapter, {kind: 'chat', log: noopLog, projects, rules: spy}));
	assert.ok(seen.policy);
	assert.deepEqual(await checkConformance(seen.policy, judgeOf(policyRules(input))), []);
	assert.deepEqual(seen.req?.ownDenied, [paths.stateFile]);
	assert.deepEqual(seen.req?.ownReadOnly, [paths.policyDir, paths.settingsFile]);
	assert.ok(seen.policy.deny.includes(fx.paths.denyRead) && seen.policy.askRead.includes(fx.paths.askRead));
});

test('a read-only chat writes nothing, whatever the rules allow', async () => {
	const {spy, seen} = await spied();
	const input = withShell(await gatherPolicy(adapter, {kind: 'ask', log: noopLog, projects, rules: spy}));
	assert.ok(seen.policy);
	const extra = [{path: `${fx.paths.writable}/a.txt`, access: 'write' as const, want: 'deny' as const, why: 'read-only chat'}];
	assert.deepEqual(await checkConformance(seen.policy, judgeOf(policyRules(input)), extra), []);
});

test('without the rules module every tool is refused', async () => {
	const input = withShell(await gatherPolicy(adapter, {kind: 'chat', log: noopLog, projects}));
	assert.equal(input.toolsOff, true);
	const rules = policyRules(input);
	for (const tool of ['read_file', 'list_directory', 'glob', 'grep_search', 'run_shell_command', 'web_fetch', 'google_web_search', 'mcp_x_y', ...WRITE_TOOLS]) {
		assert.equal(decide(rules, tool, {file_path: fx.paths.writable}), 'deny', tool);
		assert.equal(decide(rules, tool, {}, 'plan'), 'deny', `${tool} in plan mode`);
	}
});

test('a chat that was given only a part reads nothing else of the projects and the hub', async () => {
	const {spy, seen} = await spied();
	const root = (await fx.request.projects!.read())!.roots[0]!;
	const [mine, other] = ['mine', 'other'].map(n => path.join(root, n)) as [string, string];
	const knowledge = path.join(paths.hubDir, 'guides');
	for (const d of [mine, other, knowledge, path.join(paths.hubDir, 'skills')]) mkdirSync(d, {recursive: true});
	const policy = await gatherPolicy(adapter, {kind: 'chat', log: noopLog, projects, rules: spy, workspace: {write: [], read: [mine]}});
	assert.deepEqual(policy.given, [mine]);
	const judge = judgeOf(policyRules(withShell(policy)));
	const closed = (p: string) => ({path: path.join(p, 'a.txt'), access: 'read' as const, want: 'deny' as const, why: 'not given'});
	assert.deepEqual(await checkConformance(seen.policy!, judge, [closed(other), closed(knowledge)]), []);
	for (const open of [mine, path.join(paths.hubDir, 'skills')]) assert.equal(judge(path.join(open, 'a.txt'), 'read'), 'allow', open);
	const {reachOf: _, ...old} = spy;
	await assert.rejects(gatherPolicy(adapter, {kind: 'chat', log: noopLog, projects, rules: old, workspace: {write: [], read: [mine]}}), /update it: mod install rules/);
});
