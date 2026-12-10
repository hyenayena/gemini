import type {ModulePlugin} from '../../../src/api.js';
import {createGeminiCommand} from './commands.js';
import {registerChatProvider} from './deps/chat.js';
import {createGeminiProvider, type Hub} from './provider.js';
import {resolvePaths} from './runtime.js';
import {Store} from './store.js';

const plugin: ModulePlugin = host => {
	const log = host.log;
	const paths = resolvePaths(host.dataDir);
	const store = new Store(paths.stateFile, paths.historyDir);
	const hub: Hub = {open: undefined, asking: undefined};
	const base = {paths, store, log, env: process.env, ...(host.credentials && {credentials: host.credentials})};
	const provider = createGeminiProvider(base, hub);
	if (!registerChatProvider(provider)) log.warn('chat provider not registered');
	process.once('exit', () => hub.open?.session.close());
	return [createGeminiCommand({...base, hub})];
};

export default plugin;
