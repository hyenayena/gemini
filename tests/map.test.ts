import assert from 'node:assert/strict';
import {test} from 'node:test';
import {canonicalTool, readCommands, readModel, readModes, readPlan, readToolCall, toolResultText} from '../src/map.js';

const call = (v: Record<string, unknown>) => readToolCall({toolCallId: 'c', title: 't', ...v})!;

test("gemini's calls show under the chat names from their title, locations and diff", () => {
	assert.deepEqual(canonicalTool(call({kind: 'execute', title: 'npm test'})), {name: 'Bash', input: {command: 'npm test'}});
	assert.deepEqual(canonicalTool(call({kind: 'read', title: 'src/a.ts', locations: [{path: '/app/src/a.ts'}]})), {name: 'Read', input: {file_path: '/app/src/a.ts'}});
	assert.deepEqual(canonicalTool(call({kind: 'edit', content: [{type: 'diff', path: '/w/a.ts', oldText: 'x', newText: 'y'}]})), {
		name: 'Edit',
		input: {file_path: '/w/a.ts', old_string: 'x', new_string: 'y'},
	});
	assert.deepEqual(canonicalTool(call({kind: 'edit', content: [{type: 'diff', path: '/w/n.ts', oldText: '', newText: 'new'}]})), {name: 'Write', input: {file_path: '/w/n.ts', content: 'new'}});
	assert.deepEqual(canonicalTool(call({kind: 'search', title: "'foo' within src"})), {name: 'Grep', input: {pattern: "'foo' within src"}});
	assert.deepEqual(canonicalTool(call({kind: 'other', title: 'Searching the web for: "q"'})), {name: 'Searching the web for: "q"', input: {}});
});

test('tool output: a text block or the diff', () => {
	assert.equal(toolResultText(call({content: [{type: 'content', content: {type: 'text', text: 'ok'}}]})), 'ok');
	assert.equal(toolResultText(call({content: [{type: 'diff', path: '/a', oldText: 'x', newText: 'y'}]})), 'Updated /a');
});

test('plan, commands, model and modes are read loosely', () => {
	assert.deepEqual(readPlan([{content: 'a', status: 'in_progress'}, {content: ' '}]), [{content: 'a', status: 'in_progress'}]);
	assert.deepEqual(readCommands([{name: 'memory', description: 'Manage memory'}, {name: 'bad name'}]), [{name: 'memory', description: 'Manage memory'}]);
	assert.equal(readModel({models: {currentModelId: 'gemini-2.5-pro'}}), 'gemini-2.5-pro');
	assert.equal(readModel({}), undefined);
	assert.deepEqual(readModes({modes: {availableModes: [{id: 'default'}, {id: 'plan'}, 'x']}}), ['default', 'plan']);
});
