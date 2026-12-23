import assert from 'node:assert/strict';
import {mkdtempSync, readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {instructionsToEdit, readInstructions} from '../src/instructions.js';

const hub = (files: Record<string, string>): string => {
	const dir = mkdtempSync(path.join(tmpdir(), 'yena-hub-'));
	for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
	return dir;
};
const none = (): void => assert.fail('no notice');

test('YENA.md reaches the model as GEMINI.md; what it imports does not, and no file is made', () => {
	const dir = hub({'YENA.md': 'Answer in Ukrainian.\n@SOUL.md\n', 'SOUL.md': 'PERSONA'});
	const text = readInstructions(dir, [], none)!;
	assert.match(text, /^The user's standing instructions: GEMINI\.md /);
	assert.ok(text.endsWith('\n\nAnswer in Ukrainian.\n@SOUL.md'));
	assert.ok(!text.includes('PERSONA'));
	assert.deepEqual(readdirSync(dir).sort(), ['SOUL.md', 'YENA.md']);
	assert.equal(readInstructions(hub({}), [], none), undefined);
});

test('a closed file stays closed, under the old name too', () => {
	const dir = hub({'YENA.md': 'x'});
	for (const deny of [dir, path.join(dir, 'YENA.md'), path.join(dir, 'CLAUDE.md')]) assert.equal(readInstructions(dir, [deny], none), undefined);
});

test('the file of an older yena counts until it is renamed', () => {
	assert.match(readInstructions(hub({'CLAUDE.md': 'mine'}), [], none)!, /\n\nmine$/);
});

test('the hub file can be changed unless a rule closes it', () => {
	const dir = hub({'YENA.md': 'old rule'});
	const file = instructionsToEdit(dir, [path.join(dir, 'SOUL.md')])!;
	assert.equal(file.path, path.join(dir, 'YENA.md'));
	assert.equal(file.edit('old', 'new', false), undefined);
	assert.equal(readFileSync(file.path, 'utf8'), 'new rule');
	for (const closed of [dir, path.join(dir, 'YENA.md'), path.join(dir, 'CLAUDE.md')]) assert.equal(instructionsToEdit(dir, [closed]), undefined);
});
