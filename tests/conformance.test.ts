import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {policyRules, WRITE_TOOLS} from '../src/policy.js';
import {gatherPolicy, resolvePaths} from '../src/runtime.js';
import {loadRulesKit, loadRulesPolicy, type PathPolicy, type PolicyRequest, type Verdict} from '../src/deps/rules.js';
import {decide, noopLog} from './helpers.js';

const {checkConformance, conformanceFixture} = await loadRulesKit();
const fx = conformanceFixture('gemini');
after(fx.remove);

// gemini's reader of the isolated projects, over the fixture's.
const projects = {dataDir: '', read: () => fx.request.projects!.read(), readSync: () => undefined};

const paths = () => ({...resolvePaths(fx.request.dataDir), projectDir: fx.request.projectDir});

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
	return {spy, seen};
};

test('the policy gemini writes is at least as strict as the rules module\'s', async () => {
	const {spy, seen} = await spied();
	const input = await gatherPolicy({paths: paths(), log: noopLog, projects, rules: spy}, {shell: true});
	assert.ok(seen.policy);
	assert.deepEqual(await checkConformance(seen.policy, judgeOf(policyRules(input))), []);
	assert.deepEqual(seen.req?.ownDenied, [paths().stateFile]);
	assert.deepEqual(seen.req?.ownReadOnly, [paths().policyDir, paths().settingsFile]);
	assert.ok(seen.policy.deny.includes(fx.paths.denyRead) && seen.policy.askRead.includes(fx.paths.askRead));
});

test('a read-only chat writes nothing, whatever the rules allow', async () => {
	const {spy, seen} = await spied();
	const input = await gatherPolicy({paths: paths(), log: noopLog, projects, rules: spy}, {shell: true, readOnly: true});
	assert.ok(seen.policy);
	const extra = [{path: `${fx.paths.writable}/a.txt`, access: 'write' as const, want: 'deny' as const, why: 'read-only chat'}];
	assert.deepEqual(await checkConformance(seen.policy, judgeOf(policyRules(input)), extra), []);
});

test('without the rules module every tool is refused', async () => {
	const input = await gatherPolicy({paths: paths(), log: noopLog, projects}, {shell: true});
	assert.equal(input.toolsOff, true);
	assert.equal(input.shell, false);
	const rules = policyRules(input);
	for (const tool of ['read_file', 'list_directory', 'glob', 'grep_search', 'run_shell_command', 'web_fetch', 'google_web_search', 'mcp_x_y', ...WRITE_TOOLS]) {
		assert.equal(decide(rules, tool, {file_path: fx.paths.writable}), 'deny', tool);
		assert.equal(decide(rules, tool, {}, 'plan'), 'deny', `${tool} in plan mode`);
	}
});
