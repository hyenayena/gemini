import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {callSkill, consoleToolSpecs} from '../src/console.js';
import {createSkills, SKILL_TOOL} from '../src/skills.js';

const hub = (): string => {
	const dir = mkdtempSync(path.join(tmpdir(), 'yena-skills-'));
	mkdirSync(path.join(dir, 'skills', 'notes'), {recursive: true});
	writeFileSync(path.join(dir, 'skills', 'notes', 'SKILL.md'), '---\nname: notes\ndescription: How to take notes\n---\n\nRun mcp__yena__run_command.\n');
	return dir;
};

test('the skills are one read-only tool that lists them and reads one', () => {
	const skills = createSkills({hub: hub()});
	const spec = consoleToolSpecs(undefined, skills.list()).find(t => t.name === SKILL_TOOL)!;
	assert.equal(SKILL_TOOL, 'activate_skill');
	assert.match(spec.description, /\n- notes: How to take notes$/);
	assert.deepEqual(spec.annotations, {readOnlyHint: true});
	assert.deepEqual(callSkill(skills, {name: 'notes'}), {content: [{type: 'text', text: 'Run run_command.'}]});
	const missing = callSkill(skills, {name: '../notes'});
	assert.equal(missing.isError, true);
	assert.match(missing.content[0]!.text, /no such skill.*\n- notes/);
	assert.equal(callSkill(skills, {name: 'notes', file: '../../x'}).content[0]!.text, 'The skill has no such file.');
	assert.equal(callSkill(undefined, {name: 'notes'}).isError, true);
	assert.equal(callSkill(skills, {}).isError, true);
});

test('without skills there is no such tool', () => {
	const none = createSkills({hub: '/nowhere'});
	assert.equal(none.list(), undefined);
	assert.ok(!consoleToolSpecs('X', none.list()).some(t => t.name === SKILL_TOOL));
});
