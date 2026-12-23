import {closeSync, constants, fstatSync, openSync, readSync} from 'node:fs';
import path from 'node:path';
import {isInside} from './policy.js';

// The user's CLAUDE.md of the md hub, the one Claude Code loads into its chats. Only this file: what it imports with @
// is not read, and neither is SOUL.md.

export const INSTRUCTIONS_MAX = 64 * 1024;

const HEAD =
	'The user\'s standing instructions (CLAUDE.md of their md hub, already loaded; do not read it again). They were written for Claude Code: follow them where they fit you and your tools. A line such as "@file" is an import of Claude Code, and that file is not loaded here.';

export function readInstructions(hubDir: string, deny: readonly string[], notice: (text: string) => void): string | undefined {
	const file = path.join(hubDir, 'CLAUDE.md');
	if (isInside(file, deny)) return undefined;
	let fd: number;
	try {
		// A link could name any other file, so it is not followed; a pipe must not hold the start.
		fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code !== 'ENOENT' && code !== 'ENOTDIR') notice(`CLAUDE.md of the md hub is not loaded: ${code === 'ELOOP' ? 'it is a link' : 'it cannot be read'}.`);
		return undefined;
	}
	try {
		if (!fstatSync(fd).isFile()) return undefined;
		const buf = Buffer.alloc(INSTRUCTIONS_MAX + 1);
		let size = 0;
		for (let n = -1; n !== 0 && size < buf.length; size += n) n = readSync(fd, buf, size, buf.length - size, null);
		if (size > INSTRUCTIONS_MAX) notice(`CLAUDE.md of the md hub is over ${INSTRUCTIONS_MAX / 1024} KB; only its beginning is loaded.`);
		const text = buf.subarray(0, Math.min(size, INSTRUCTIONS_MAX)).toString('utf8').trim();
		return text === '' ? undefined : `${HEAD}\n\n${text}`;
	} catch {
		notice('CLAUDE.md of the md hub is not loaded: it cannot be read.');
		return undefined;
	} finally {
		closeSync(fd);
	}
}
