import {fileURLToPath} from 'node:url';
import {createGemini} from './adapter.js';
import {geminiCommand} from './commands.js';
import {modelPlugin} from './deps/connector.js';

export default modelPlugin(fileURLToPath(new URL('..', import.meta.url)), env => {
	const gemini = createGemini(env);
	return {adapter: gemini.adapter, command: geminiCommand(env, gemini)};
});
