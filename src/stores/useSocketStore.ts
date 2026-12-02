import { BASE_URL, getErrorMessage } from '@/api';
import type { ILogItem } from '@/types/types';
import { defineStore } from 'pinia';
import { markRaw } from 'vue';
import { io } from 'socket.io-client';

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
