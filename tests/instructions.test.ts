import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {INSTRUCTIONS_MAX, readInstructions} from '../src/instructions.js';

const hub = (text?: string): string => {
	const dir = mkdtempSync(path.join(tmpdir(), 'yena-hub-'));
	if (text !== undefined) writeFileSync(path.join(dir, 'CLAUDE.md'), text);
	return dir;
};

test('CLAUDE.md is read as it is; what it imports is not', () => {
	const dir = hub('Answer in Ukrainian.\n@SOUL.md\n');
	writeFileSync(path.join(dir, 'SOUL.md'), 'PERSONA');
	const notices: string[] = [];
	const text = readInstructions(dir, [], t => notices.push(t))!;
	assert.ok(text.endsWith('\n\nAnswer in Ukrainian.\n@SOUL.md'));
	assert.ok(!text.includes('PERSONA'));
	assert.equal(readInstructions(hub(), [], t => notices.push(t)), undefined);
	assert.equal(readInstructions(hub(' \n'), [], t => notices.push(t)), undefined);
	assert.deepEqual(notices, []);
});

test('a denied file, a link and a folder are not read; a long file is cut', () => {
	const notices: string[] = [];
	const add = (t: string): void => void notices.push(t);
	const dir = hub('x');
	assert.equal(readInstructions(dir, [path.join(dir, 'CLAUDE.md')], add), undefined);
	assert.equal(readInstructions(dir, [dir], add), undefined);
	const linked = hub();
	writeFileSync(path.join(linked, 'other'), 'SECRET');
	symlinkSync(path.join(linked, 'other'), path.join(linked, 'CLAUDE.md'));
	assert.equal(readInstructions(linked, [], add), undefined);
	assert.match(notices[0]!, /it is a link/);
	const folder = hub();
	mkdirSync(path.join(folder, 'CLAUDE.md'));
	assert.equal(readInstructions(folder, [], add), undefined);
	const long = readInstructions(hub('y'.repeat(INSTRUCTIONS_MAX + 100)), [], add)!;
	assert.equal(/y+$/.exec(long)![0].length, INSTRUCTIONS_MAX);
	assert.match(notices.at(-1)!, /over 64 KB/);
});
