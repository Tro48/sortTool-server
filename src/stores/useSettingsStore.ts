import { BASE_URL, getErrorMessage, jsonOptions, request, requestJson, requireOk } from '@/api';
import type { ILogItem, SettingsFileData } from '@/types/types';
import { defineStore } from 'pinia';
import { markRaw } from 'vue';
import { io } from 'socket.io-client';
export { BASE_URL } from '@/api';

interface ISettingsState {
	ignoredChars: { id: string; value: string }[];
	pendingChars: boolean;
	separators: { id: string; value: string }[];
	pendingSep: boolean;
	tagsDir: Map<string, string>;
	pendingTagsDir: boolean;
	folders: string[];
	pendingFolders: boolean;
	isUploadSettings: boolean;
	isDownloadSettings: boolean;
	foldersDir: string;
	listenDir: string;
	isSettingsDirState: boolean;
	pendingFoldersDir: boolean;
	importSuccess: string;
	error: string;
}

export const useSettings = defineStore('settingsStore', {
	state: (): ISettingsState => ({
		ignoredChars: [],
		pendingChars: false,
		separators: [],
		pendingSep: false,
		tagsDir: new Map(),
		pendingTagsDir: false,
		folders: [],
		pendingFolders: false,
		isUploadSettings: false,
		isDownloadSettings: false,
		foldersDir: '',
		listenDir: '',
		isSettingsDirState: false,
		pendingFoldersDir: false,
		importSuccess: '',
		error: '',
	}),
	actions: {
		async fetchIgnoredChars() {
			this.pendingChars = true;
			try {
				this.ignoredChars = await requestJson('/api/ignoredChars');
				return true;
			} catch (error) {
				this.error = getErrorMessage(error);
				return false;
			} finally {
				this.pendingChars = false;
			}
		},
		async fetchSeparators() {
			this.pendingSep = true;
			try {
				const separator = await requestJson<string>('/api/separators');
				this.separators = separator ? [{ id: separator, value: separator }] : [];
				return true;
			} catch (error) {
				this.error = getErrorMessage(error);
				return false;
			} finally {
				this.pendingSep = false;
			}
		},
		async fetchSetSeparator(value: string) {
			this.pendingSep = true;
			this.error = '';
			try {
				const separator = await requestJson<string>(
					'/api/separators/set/',
					jsonOptions('POST', { value }),
				);
				this.separators = separator ? [{ id: separator, value: separator }] : [];
				return true;
			} catch (error) {
				this.error = getErrorMessage(error);
				return false;
			} finally {
				this.pendingSep = false;
			}
		},
		async fetchSetIgnoredChars(value: string) {
			this.pendingChars = true;
			this.error = '';
			try {
				const character = await requestJson<{ id: string; value: string }>(
					'/api/ignoredChars/set/',
					jsonOptions('POST', { value }),
				);
				this.ignoredChars.push(character);
				return true;
			} catch (error) {
				this.error = getErrorMessage(error);
				return false;
			} finally {
				this.pendingChars = false;
			}
		},
		async fetchAllTagsDir() {
			this.pendingTagsDir = true;
			try {
				const tags = await requestJson<Record<string, string>>('/api/tagsDir');
				this.tagsDir = new Map(Object.entries(tags));
				return true;
			} catch (error) {
				this.error = getErrorMessage(error);
				return false;
			} finally {
				this.pendingTagsDir = false;
			}
		},
		async fetchAllFolders() {
			this.pendingFolders = true;
			try {
				this.folders = await requestJson('/api/folders');
				return true;
			} catch (error) {
				this.error = getErrorMessage(error);
				return false;
			} finally {
				this.pendingFolders = false;
			}
		},
		async fetchSetTagsDir(tagsDirData: Map<string, string>) {
			this.pendingTagsDir = true;
			this.error = '';
			try {
				const tags = await requestJson<Record<string, string>>(
					'/api/tagsDir/set/',
					jsonOptions('POST', Object.fromEntries(tagsDirData)),
				);
				for (const [tag, folder] of Object.entries(tags)) this.tagsDir.set(tag, folder);
				return true;
			} catch (error) {
				this.error = getErrorMessage(error);
				return false;
			} finally {
				this.pendingTagsDir = false;
			}
		},
		async removeTagItem(id: string) {
			this.pendingTagsDir = true;
			this.error = '';
			try {
				await request('/api/tagsDir/delete/', jsonOptions('DELETE', { id }));
				this.tagsDir.delete(id);
				await this.fetchAllTagsDir();
				return true;
			} catch (error) {
				this.error = getErrorMessage(error);
				return false;
			} finally {
				this.pendingTagsDir = false;
			}
		},
		async removeIgnoredItem(id: string) {
			this.pendingChars = true;
			this.error = '';
			try {
				await request('/api/ignoredChars/delete/', jsonOptions('DELETE', { id }));
				this.ignoredChars = this.ignoredChars.filter((item) => item.id !== id);
				await this.fetchIgnoredChars();
				return true;
			} catch (error) {
				this.error = getErrorMessage(error);
				return false;
			} finally {
				this.pendingChars = false;
			}
		},
		async removeSeparatorItem(id: string) {
			this.pendingSep = true;
			this.error = '';
			try {
				await request('/api/separators/delete/', jsonOptions('DELETE', { id }));
				this.separators = [];
				await this.fetchSeparators();
				return true;
			} catch (error) {
				this.error = getErrorMessage(error);
				return false;
			} finally {
				this.pendingSep = false;
			}
		},
		async fetchUploadSettings(data: SettingsFileData) {
			this.isUploadSettings = true;
			this.error = '';
			try {
				const settings = await requestJson<SettingsFileData>(
					'/api/settings/upload',
					jsonOptions('POST', data),
				);
				this.foldersDir = settings.foldersDir;
				this.listenDir = settings.listenDir;
				this.ignoredChars = settings.ignoredChars;
				this.separators = settings.separators
					? [{ id: settings.separators, value: settings.separators }]
					: [];
				this.tagsDir = new Map(Object.entries(settings.tagsDir));
				this.isSettingsDirState = Boolean(settings.foldersDir && settings.listenDir);
				this.folders = [];
				return true;
			} catch (error) {
				this.error = getErrorMessage(error);
				return false;
			} finally {
				this.isUploadSettings = false;
			}
		},
		async fetchDownloadSettings() {
			this.isDownloadSettings = true;
			this.error = '';
			try {
				const response = await request('/api/settings/download');
				const url = window.URL.createObjectURL(await response.blob());
				const anchor = document.createElement('a');
				anchor.href = url;
				anchor.download = 'settings.json';
				document.body.appendChild(anchor);
				try {
					anchor.click();
				} finally {
					anchor.remove();
					window.URL.revokeObjectURL(url);
				}
			} catch (error) {
				this.error = getErrorMessage(error);
			} finally {
				this.isDownloadSettings = false;
			}
		},
		async fetchSettingsDirState() {
			try {
				const response = await fetch(BASE_URL + '/api/settings/status');
				if (response.status !== 400) await requireOk(response);
				const status: {
					state: boolean;
					foldersDir: string;
					listenDir: string;
					error?: string;
				} = await response.json();
				this.foldersDir = status.foldersDir;
				this.listenDir = status.listenDir;
				this.isSettingsDirState = response.ok && status.state;
				if (status.error) this.error = status.error;
				return true;
			} catch (error) {
				this.isSettingsDirState = false;
				this.error = getErrorMessage(error);
				return false;
			}
		},
		async fetchAddFoldersDir(paths: { foldersDir: string; listenDir: string }) {
			this.pendingFoldersDir = true;
			this.error = '';
			try {
				await request('/api/settings/setFoldersDir', jsonOptions('POST', paths));
				return (await this.fetchSettingsDirState()) && this.isSettingsDirState;
			} catch (error) {
				this.error = getErrorMessage(error);
				return false;
			} finally {
				this.pendingFoldersDir = false;
			}
		},
	},
	getters: {
		getFolders: (state) => state.folders.map((folder) => ({ label: folder, value: folder })),
	},
});

export const useSocket = defineStore('socket', {
	state: () => ({
		// Socket.IO keeps private maps and object identity internally. Wrapping
		// the transport in Vue's deep reactive proxy can break listeners after a
		// reconnect, so keep the actual transport raw.
		socket: markRaw(io(BASE_URL, { autoConnect: true })),
		scriptState: '',
	}),
	actions: {
		onConnect(listener: () => void) {
			this.socket.on('connect', listener);
			return () => {
				this.socket.off('connect', listener);
			};
		},
		onLog(listener: (log: ILogItem) => void) {
			this.socket.on('log', listener);
			return () => {
				this.socket.off('log', listener);
			};
		},
		onLogsCleared(listener: () => void) {
			this.socket.on('logsCleared', listener);
			return () => {
				this.socket.off('logsCleared', listener);
			};
		},
		onNewFolder(listener: () => void) {
			this.socket.on('newFolderAadd', listener);
			return () => {
				this.socket.off('newFolderAadd', listener);
			};
		},
		onServerError(listener: (message: string) => void) {
			const onError = (error: unknown) =>
				listener(typeof error === 'string' ? error : getErrorMessage(error));
			const events = ['error', 'globalError', 'errorFolderDir', 'connect_error'];
			for (const event of events) this.socket.on(event, onError);
			return () => {
				for (const event of events) this.socket.off(event, onError);
			};
		},
		onScriptListenerState() {
			const updateState = (state: string) => {
				this.scriptState = state;
			};
			this.socket.on('scriptStart', updateState);
			this.socket.on('scriptStop', updateState);
			return () => {
				this.socket.off('scriptStart', updateState);
				this.socket.off('scriptStop', updateState);
			};
		},
	},
});
