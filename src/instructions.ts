import {editInstructions, INSTRUCTIONS, instructionsClosed, instructionsFile, readInstructions as readHub} from './deps/md.js';

// The user's instructions of the md hub, YENA.md, the ones every model of yena gets. Only this file: what it imports
// with @ is not read, and neither is SOUL.md.

// The name Gemini knows such a file by. There is no file with this name.
export const ALIAS = 'GEMINI.md';

const HEAD =
	`The user's standing instructions: ${ALIAS} of their md hub, already loaded; do not read it again. All of yena's assistants share them, and each knows them by its own name for such a file (CLAUDE.md is the same text): on disk there is one file, ${INSTRUCTIONS}, and none called ${ALIAS}, so never create one. When the user wants ${ALIAS} changed, use yena's tool edit_instructions, if you have it: your other tools cannot change it. A change holds for every assistant. Some of it may be meant for another assistant: follow it where it fits you and your tools. A line such as "@file" is an import, and that file is not loaded here.`;

export function readInstructions(hub: string, deny: readonly string[], notice: (text: string) => void): string | undefined {
	const text = readHub({hub, deny, notice});
	return text === undefined ? undefined : `${HEAD}\n\n${text}`;
}

export type InstructionsFile = {
	// The file on disk, for the user's question.
	path: string;
	// Why the edit cannot be made, or undefined; dry: nothing is written.
	edit(from: string, to: string, dry: boolean): string | undefined;
};

// The one file of the hub the chat may change, unless a rule closes it to reading or writing.
export const instructionsToEdit = (hub: string, closed: readonly string[]): InstructionsFile | undefined =>
	instructionsClosed(hub, closed) ? undefined : {path: instructionsFile(hub), edit: (from, to, dry) => editInstructions({hub, from, to, dry})};
