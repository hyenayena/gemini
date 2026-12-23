import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {bwrapArgs, isInside, literal, policyRules, policyToml, settingsJson, userDecides, type PolicyInput} from '../src/policy.js';
import {editableIn, geminiArgs} from '../src/runtime.js';
import {decide} from './helpers.js';

const dir = () => mkdtempSync(path.join(tmpdir(), 'gemini-policy-'));

const input = (extra: Partial<PolicyInput> = {}): PolicyInput => ({
	cwd: '/w/yena',
	writable: [],
	readOnly: [],
	deny: [],
	askRead: [],
	askWrite: [],
	home: '/data/gemini/home',
	shell: true,
	...extra,
});

test('denied paths are closed to every tool, as an absolute path, a relative one or inside a command', () => {
	const rules = policyRules(input({deny: ['/data/account/vault', '/w/yena/.yena', '/w/yena/secrets/**']}));
	assert.equal(decide(rules, 'read_file', {file_path: '/data/account/vault/k'}), 'deny');
	assert.equal(decide(rules, 'read_file', {file_path: '/data/account/vaults'}), undefined);
	assert.equal(decide(rules, 'grep_search', {pattern: 'x', dir_path: '.yena'}), 'deny');
	assert.equal(decide(rules, 'list_directory', {dir_path: './.yena/x'}), 'deny');
	assert.equal(decide(rules, 'read_many_files', {include: ['secrets/a.txt']}), 'deny');
	assert.equal(decide(rules, 'run_shell_command', {command: 'cat /data/account/vault/k | head'}), 'deny');
	assert.equal(decide(rules, 'read_file', {file_path: 'src/../.yena/x'}), 'deny');
	assert.equal(decide(rules, 'read_file', {file_path: 'src/a.ts'}), undefined);
	assert.equal(decide(rules, 'mcp_github_search', {q: 'x'}), 'deny');
});

test('writes: asked inside the isolated projects, refused elsewhere and on read-only files', () => {
	const rules = policyRules(input({writable: ['/w/proj', '/w/yena'], readOnly: ['/w/proj/.yenarules']}));
	assert.equal(decide(rules, 'write_file', {file_path: '/w/proj/a.ts', content: 'x'}), 'ask_user');
	assert.equal(decide(rules, 'replace', {file_path: 'src/a.ts', old_string: 'a', new_string: 'b'}), 'ask_user', 'relative to the isolated checkout');
	assert.equal(decide(rules, 'write_file', {file_path: '/w/projx/a.ts', content: 'x'}), 'deny');
	assert.equal(decide(rules, 'write_file', {file_path: '/etc/passwd', content: 'x'}), 'deny');
	assert.equal(decide(rules, 'write_file', {file_path: '/w/proj/.yenarules', content: 'x'}), 'deny');
	assert.equal(decide(rules, 'write_file', {file_path: '/w/proj/../other/a', content: 'x'}), 'deny');
	assert.equal(decide(rules, 'write_file', {file_path: '/data/gemini/home/.gemini/tmp/h/plans/p.md', content: 'x'}, 'plan'), undefined, "plan mode keeps gemini's rules");
	const outside = policyRules(input({writable: ['/w/proj']}));
	assert.equal(decide(outside, 'write_file', {file_path: 'src/a.ts', content: 'x'}), 'deny', 'the checkout is not isolated');
});

test('a read-only chat writes nothing and has no shell; a shell without its sandbox is off', () => {
	const ro = policyRules(input({writable: ['/w/proj'], readOnlyChat: true}));
	assert.equal(decide(ro, 'write_file', {file_path: '/w/proj/a.ts', content: 'x'}, 'plan'), 'deny');
	assert.equal(decide(ro, 'run_shell_command', {command: 'ls'}), 'deny');
	assert.equal(decide(policyRules(input({shell: false})), 'run_shell_command', {command: 'ls'}), 'deny');
	assert.equal(decide(policyRules(input()), 'run_shell_command', {command: 'ls'}), undefined);
});

test('the policy file is TOML gemini reads; a path a rule cannot hold is left out', () => {
	const toml = policyToml(input({deny: ['/data/a"b', '/data/claude'], askRead: ['/w/yena/notes']}));
	assert.match(toml, /^\[\[rule\]\]\ntoolName = "\*"\nargsPattern = ".*claude.*"\ndecision = "deny"\npriority = 999\ndenyMessage = /m);
	assert.ok(!toml.includes('a\\"b'));
	assert.match(toml, /decision = "ask_user"\npriority = 940/);
});

test('settings: an API key, no updates, telemetry, hooks or MCP servers', () => {
	const s = JSON.parse(settingsJson()) as Record<string, any>;
	assert.equal(s['security'].auth.selectedType, 'gemini-api-key');
	assert.equal(s['security'].disableYoloMode, true);
	assert.equal(s['general'].enableAutoUpdate, false);
	assert.equal(s['telemetry'].enabled, false);
	assert.equal(s['hooksConfig'].enabled, false);
	assert.deepEqual(s['mcpServers'], {});
});

test('bubblewrap: the root read-only, home and projects writable, secrets masked last', () => {
	const root = dir();
	const home = path.join(root, 'home');
	const proj = path.join(root, 'proj');
	const secret = path.join(root, 'secret');
	mkdirSync(path.join(home, '.gemini'), {recursive: true});
	mkdirSync(proj);
	mkdirSync(secret);
	writeFileSync(path.join(home, '.gemini', 'settings.json'), '{}');
	writeFileSync(path.join(proj, '.yenarules'), '');
	writeFileSync(path.join(root, 'state.json'), '{}');
	const args = bwrapArgs({
		...input({cwd: proj, home, writable: [proj, path.join(root, 'gone')], readOnly: [path.join(proj, '.yenarules')], deny: [secret, path.join(root, 'state.json'), '/run-tmp/yena-claude-1']}),
		settingsFile: path.join(home, '.gemini', 'settings.json'),
		tmp: '/run-tmp',
	});
	const line = args.join(' ');
	assert.ok(line.startsWith('--ro-bind / / --dev /dev --tmpfs /proc --tmpfs /run-tmp'));
	assert.ok(line.includes(`--bind ${home} ${home}`));
	assert.ok(line.includes(`--bind ${proj} ${proj}`));
	assert.ok(!line.includes('gone'));
	assert.ok(line.includes(`--ro-bind ${path.join(home, '.gemini', 'settings.json')}`));
	assert.ok(line.includes(`--tmpfs ${secret} --remount-ro ${secret}`));
	assert.ok(line.includes(`--ro-bind /dev/null ${path.join(root, 'state.json')}`));
	assert.ok(!line.includes('yena-claude'), '/tmp is private already');
	assert.ok(args.indexOf(`--bind`) < args.indexOf('/dev/null'));
	assert.deepEqual(args.slice(-2), ['--chdir', proj]);
	const ro = bwrapArgs({...input({cwd: proj, home, writable: [proj], readOnlyChat: true}), settingsFile: path.join(home, '.gemini', 'settings.json'), tmp: '/run-tmp'});
	assert.ok(!ro.join(' ').includes(`--bind ${proj}`));
});

test('literal and isInside', () => {
	assert.equal(literal('/'), undefined);
	assert.equal(literal('/nope/nowhere'), undefined);
	assert.equal(literal('/tmp/../tmp'), '/tmp');
	assert.equal(isInside('/w/p/a.ts', ['/w/p']), true);
	assert.equal(isInside('/w/pp/a.ts', ['/w/p']), false);
});

test('the isolated projects join the workspace; a folder with a comma is left out', () => {
	const args = geminiArgs({script: '/m/gemini.js', cwd: '/w/yena', env: {}, policyDir: '/d/policy', include: ['/w/a', '/w/b,c', 'rel'], model: 'gemini-2.5-pro'});
	assert.deepEqual(args, ['/m/gemini.js', '--acp', '--admin-policy', '/d/policy', '--include-directories', '/w/a', '--model', 'gemini-2.5-pro']);
});

test("the console's own tools pass, by the name of this start; every other MCP tool and a denied path do not", () => {
	const rules = policyRules(input({deny: ['/data/account/vault']}), 'yenaab12');
	assert.equal(decide(rules, 'mcp_yenaab12_run_command', {command: 'project list'}), 'allow');
	assert.equal(decide(rules, 'mcp_yenaab12_run_command', {command: 'files read /data/account/vault/k'}), 'deny');
	assert.equal(decide(rules, 'mcp_yenaab12_other', {}), 'deny');
	assert.equal(decide(rules, 'mcp_yena_run_command', {command: 'x'}), 'deny');
	assert.equal(decide(policyRules(input()), 'mcp_yenaab12_run_command', {command: 'x'}), 'deny');
	assert.equal(decide(policyRules(input({toolsOff: true}), 'yenaab12'), 'mcp_yenaab12_run_command', {}), 'deny');
});

test('gemini takes every rule, however many paths there are', () => {
	const many = Array.from({length: 200}, (_, i) => `/w/yena/data/some-module-${i}/private folder (copy) ${i}`);
	const rules = policyRules(input({deny: many, readOnly: many, askRead: many, askWrite: many, writable: many}));
	for (const p of [many[0]!, many[99]!, many[199]!]) {
		assert.equal(decide(rules, 'read_file', {file_path: `${p}/x`}), 'deny');
		assert.equal(decide(rules, 'read_file', {file_path: `${p.slice('/w/yena/'.length)}/x`}), 'deny');
	}
	const open = policyRules(input({writable: many}));
	assert.equal(decide(open, 'write_file', {file_path: `${many[150]}/a.ts`, content: 'x'}), 'ask_user');
});

test('what a file says is not taken for its path', () => {
	const rules = policyRules(input({writable: ['/w/yena'], deny: ['/w/yena/secrets'], readOnly: ['/w/yena/.yenarules']}));
	const content = 'import a from "../../a.js"; const files = ["secrets/a", ".yenarules", {"file_path": "../x"}];';
	assert.equal(decide(rules, 'write_file', {file_path: 'src/a.ts', content}), 'ask_user');
	assert.equal(decide(rules, 'write_file', {file_path: 'src/../a.ts', content: ''}), 'deny');
	assert.equal(decide(rules, 'write_file', {file_path: '..', content: ''}), 'deny');
	assert.equal(decide(rules, 'write_file', {file_path: '.yenarules', content: ''}), 'deny');
	assert.equal(decide(rules, 'glob', {pattern: 'src/../secrets/*'}), 'deny');
	assert.equal(decide(rules, 'grep_search', {pattern: '"../', dir_path: 'src'}), undefined);
});

test('a path a rules file asks about is left to the user in every mode', () => {
	const asks = userDecides({askRead: ['/app/secret.txt'], askWrite: ['/app/deploy']}, '/app');
	assert.equal(asks({toolName: 'Edit', path: '/app/deploy/x.sh', input: {}}), true);
	assert.equal(asks({toolName: 'Edit', path: 'deploy/x.sh', input: {}}), true);
	assert.equal(asks({toolName: 'Edit', path: '/app/src/x.ts', input: {}}), false);
	assert.equal(asks({toolName: 'Bash', input: {command: 'cat ./secret.txt'}}), true);
	assert.equal(asks({toolName: 'Bash', input: {command: 'ls'}}), false);
	const editable = editableIn(['/app'], ['/app/deploy']);
	assert.equal(editable('/app/src/x.ts'), true);
	assert.equal(editable('/app/deploy/x.sh'), false);
	assert.equal(editable('/etc/passwd'), false);
});
