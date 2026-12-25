import {listSkills, readSkill, type SkillSources} from './deps/md.js';

// The skills every model of yena shares: of the installed modules and of the md hub. Gemini reads them through a tool of
// yena's console, under the name its own ecosystem has for that.
export const SKILL_TOOL = 'activate_skill';

export type Skills = {
	// One line for each skill, or undefined when there is none.
	list(): string | undefined;
	read(name: string, file?: string): string | undefined;
};

export const createSkills = (sources: SkillSources): Skills => ({
	list: () => {
		const lines = listSkills(sources).map(s => `- ${s.name}${s.description === '' ? '' : `: ${s.description}`}`);
		return lines.length === 0 ? undefined : lines.join('\n');
	},
	read: (name, file) => readSkill(sources, name, file),
});
