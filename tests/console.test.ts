import assert from 'node:assert/strict';
import {request} from 'node:http';
import {test} from 'node:test';
import type {CommandBridge} from '../../../src/api.js';
import {consoleServerName, consoleToolSpecs, createConsoleTools, neverAlways, startConsoleServer, type ConsoleServer} from '../src/console.js';
import {fakeBridge, mcp, noopLog, tick} from './helpers.js';

const never = new AbortController().signal;
const tools = (bridge: CommandBridge, confirm: (line: string) => boolean = () => true) =>
	createConsoleTools({bridge, redact: s => s.replaceAll('SECRET', '[key]'), log: noopLog, confirm: async req => confirm(req.line)});

test('run_command: one line, a batch that stops at a failure, redacted output', async () => {
	const lines: string[] = [];
	const t = tools(fakeBridge(req => (lines.push(req.line), req.line === 'bad' ? {status: 'error', output: 'no'} : {status: 'ok', output: `ran ${req.line} SECRET`})));
	assert.deepEqual(await t.call('run_command', {command: ' project list '}, never), {content: [{type: 'text', text: 'ran project list [key]'}]});
	const batch = await t.call('run_command', {commands: ['a', 'bad', 'c']}, never);
	assert.equal(batch.isError, true);
	assert.match(batch.content[0]!.text, /\[1\/3 ok\] a[\s\S]*\[2\/3 error\] bad[\s\S]*\[3\/3 skipped\] c\nnot run: an earlier line failed/);
	assert.deepEqual(lines, ['project list', 'a', 'bad']);
	const all = await t.call('run_command', {commands: ['bad', 'c'], stopOnError: false}, never);
	assert.match(all.content[0]!.text, /\[2\/2 ok\] c/);
});

test('run_command refuses what is not a command line', async () => {
	const t = tools(fakeBridge(() => assert.fail('nothing runs')));
	for (const args of [{}, {command: 'a', commands: ['b']}, {commands: []}, {commands: Array(9).fill('a')}, {commands: 'ls'}, {command: 5}, {command: 'x'.repeat(5000)}, {command: ' '}, {command: 'a\0b'}]) {
		assert.equal((await t.call('run_command', args, never)).isError, true, JSON.stringify(args).slice(0, 60));
	}
});

test('a long output is shortened and read_output gives the rest', async () => {
	const t = tools(fakeBridge(() => ({status: 'ok', output: Array.from({length: 500}, (_, i) => `line ${i + 1}`).join('\n')})));
	const first = (await t.call('run_command', {command: 'log'}, never)).content[0]!.text;
	assert.ok(first.includes('line 1\n') && !first.includes('line 250\n'));
	const id = /[a-z0-9]{3}-1\b/.exec(first)![0];
	assert.match((await t.call('read_output', {id, from: 250, lines: 2}, never)).content[0]!.text, /line 250/);
	assert.match((await t.call('read_output', {id, grep: 'line 377'}, never)).content[0]!.text, /line 377/);
	for (const args of [{}, {id, from: 0}, {id, lines: 9999}, {id, grep: 'x'.repeat(300)}, {id: 'gone-1'}]) assert.equal((await t.call('read_output', args, never)).isError, true);
});

test('list_commands lists and shows one command', async () => {
	const t = tools(fakeBridge(() => ({status: 'ok', output: ''})));
	assert.match((await t.call('list_commands', {}, never)).content[0]!.text, /project \[safe\]/);
	assert.equal((await t.call('list_commands', {command: 'nope'}, never)).isError, true);
});

test('some commands are asked every time', () => {
	for (const k of ['chat send', 'chat start', 'claude tier', 'claude auth', 'claude auth add', 'export']) assert.equal(neverAlways(k), true, k);
	assert.equal(neverAlways('project new'), false);
});

const raw = (server: ConsoleServer, opts: {method?: string; path?: string; headers?: Record<string, string>; body?: string}): Promise<number> =>
	new Promise((resolve, reject) => {
		const url = new URL(server.entry.url);
		const req = request(
			{host: url.hostname, port: url.port, path: opts.path ?? url.pathname, method: opts.method ?? 'POST', headers: {authorization: server.entry.headers[0]!.value, ...opts.headers}},
			res => {
				res.resume();
				resolve(res.statusCode!);
			},
		);
		req.on('error', reject);
		req.end(opts.body ?? '{"jsonrpc":"2.0","id":1,"method":"ping"}');
	});

test('the server answers only its own chat: the token, no web page, no other path', async () => {
	const server = await startConsoleServer({name: 'yenax', tools: consoleToolSpecs(), call: async () => ({content: []}), log: noopLog});
	try {
		assert.match(server.entry.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
		assert.equal(await raw(server, {}), 200);
		assert.equal(await raw(server, {headers: {authorization: 'Bearer nope'}}), 401);
		assert.equal(await raw(server, {headers: {authorization: ''}}), 401);
		assert.equal(await raw(server, {headers: {origin: 'https://evil.example'}}), 403);
		assert.equal(await raw(server, {headers: {host: 'evil.example'}}), 403);
		assert.equal(await raw(server, {path: '/other'}), 404);
		assert.equal(await raw(server, {method: 'GET', body: ''}), 405);
		assert.equal(await raw(server, {body: 'not json'}), 400);
		assert.equal(await raw(server, {body: '[]'}), 400);
		assert.equal(await raw(server, {body: `"${'x'.repeat(1024 * 1024 + 10)}"`}), 413);
	} finally {
		server.close();
	}
	assert.notEqual(consoleServerName(), consoleServerName());
});

test('the protocol: initialize, the tools, a call that waits with comments, an unknown tool', async () => {
	const server = await startConsoleServer({
		name: 'yenax', tools: consoleToolSpecs(),
		call: async (name, args) => {
			await tick(40);
			return {content: [{type: 'text', text: `${name} ${JSON.stringify(args)}`}]};
		},
		log: noopLog,
		keepaliveMs: 10,
	});
	try {
		assert.equal((await mcp(server.entry, 'initialize', {protocolVersion: '2025-03-26'})).result.protocolVersion, '2025-03-26');
		assert.equal((await mcp(server.entry, 'initialize', {protocolVersion: '1999-01-01'})).result.protocolVersion, '2025-06-18');
		const list = await mcp(server.entry, 'tools/list', {});
		assert.deepEqual(list.result.tools.map((t: {name: string}) => t.name), ['list_commands', 'run_command', 'read_output']);
		assert.equal(list.result.tools[1].inputSchema.type, 'object');
		const called = await mcp(server.entry, 'tools/call', {name: 'run_command', arguments: {command: 'a'}});
		assert.equal(called.result.content[0].text, 'run_command {"command":"a"}');
		assert.ok(called.comments >= 2, 'comments keep a waiting call alive');
		assert.equal((await mcp(server.entry, 'tools/call', {name: 'rm'})).error.code, -32602);
		assert.equal((await mcp(server.entry, 'resources/list', {})).error.code, -32601);
	} finally {
		server.close();
	}
});

test('a call ends when the CLI goes away, cancels it or the turn is interrupted', async () => {
	const signals: AbortSignal[] = [];
	const server = await startConsoleServer({
		name: 'yenax', tools: consoleToolSpecs(),
		call: (_n, _a, signal) => {
			signals.push(signal);
			return new Promise(resolve => signal.addEventListener('abort', () => resolve({content: [], isError: true})));
		},
		log: noopLog,
	});
	const until = async (n: number): Promise<void> => {
		while (signals.length < n) await tick(2);
	};
	try {
		const gone = new AbortController();
		const lost = mcp(server.entry, 'tools/call', {name: 'run_command'}, {id: 1, signal: gone.signal}).catch(() => 'lost');
		await until(1);
		gone.abort();
		assert.equal(await lost, 'lost');
		while (!signals[0]!.aborted) await tick(2);

		const second = mcp(server.entry, 'tools/call', {name: 'run_command'}, {id: 2});
		await until(2);
		await mcp(server.entry, 'notifications/cancelled', {requestId: 2}, {id: null});
		assert.equal((await second).result.isError, true);

		const third = mcp(server.entry, 'tools/call', {name: 'run_command'}, {id: 3});
		await until(3);
		server.abort();
		assert.equal((await third).result.isError, true);
	} finally {
		server.close();
	}
});
