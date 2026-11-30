import { getErrorMessage, request, requestJson } from '@/api';
import type { ILogItem, UseLogs } from '@/types/types';
import { defineStore } from 'pinia';

const logKey = (log: ILogItem) => log.id || log.fileName;
const LOG_HISTORY_TIMEOUT_MS = 10000;

export const useLogs = defineStore('logs', {
	state: (): UseLogs => ({
		logsList: new Map(),
		logVersions: new Map(),
		logRevision: 0,
		logsClearedVersion: 0,
		isLoading: true,
		isClearingLogs: false,
		error: '',
		fetchVersion: 0,
	}),
	actions: {
		async fetchGetAllLogs(background = false) {
			const version = ++this.fetchVersion;
			const initialLogs = new Map(this.logsList);
			if (!background) this.isLoading = true;
			this.error = '';
			const controller = new AbortController();
			const timeout = window.setTimeout(
				() => controller.abort(),
				LOG_HISTORY_TIMEOUT_MS,
			);
			try {
				const history = await requestJson<Record<string, ILogItem>>('/api/logs', {
					signal: controller.signal,
				});
				if (version !== this.fetchVersion) return;
				const logs = new Map(
					Object.values(history).map((log) => [logKey(log), log] as const),
				);
				// Events received while loading are newer than the server snapshot.
				for (const [key, log] of this.logsList) {
					if (initialLogs.get(key) !== log) {
						logs.delete(key);
						logs.set(key, log);
					}
				}
				const versions = new Map<string, number>();
				for (const key of logs.keys())
					versions.set(key, this.logVersions.get(key) ?? 0);
				this.logVersions = versions;
				this.logsList = logs;
			} catch (error) {
				if (version === this.fetchVersion) this.error = getErrorMessage(error);
			} finally {
				window.clearTimeout(timeout);
				if (version === this.fetchVersion) this.isLoading = false;
			}
		},
		setLogItem(log: ILogItem) {
			const key = logKey(log);
			this.logRevision++;
			this.logVersions.set(key, this.logRevision);
			this.logsList.delete(key);
			this.logsList.set(key, log);
		},
		async clearLogs() {
			if (this.isClearingLogs) return false;
			this.isClearingLogs = true;
			this.error = '';
			const revisionAtStart = this.logRevision;
			const clearedVersionAtStart = this.logsClearedVersion;
			// Invalidate any history request that started before this clear.
			this.fetchVersion++;
			try {
				await request('/api/logs', { method: 'DELETE' });
				this.fetchVersion++;
				// A logsCleared event may already have emptied the map; a newer
				// live log must survive the HTTP response. If no event arrived,
				// remove rows that existed before this clear while keeping rows
				// added or updated by live events after it started.
				if (this.logsClearedVersion === clearedVersionAtStart) {
					const logs = new Map<string, ILogItem>();
					const versions = new Map<string, number>();
					for (const [key, log] of this.logsList) {
						const revision = this.logVersions.get(key) ?? 0;
						if (revision > revisionAtStart) {
							logs.set(key, log);
							versions.set(key, revision);
						}
					}
					this.logsList = logs;
					this.logVersions = versions;
				}
				this.isLoading = false;
				return true;
			} catch (error) {
				this.fetchVersion++;
				this.isLoading = false;
				this.error = getErrorMessage(error);
				return false;
			} finally {
				this.isClearingLogs = false;
			}
		},
		handleLogsCleared() {
			this.fetchVersion++;
			this.logsClearedVersion++;
			this.logsList = new Map();
			this.logVersions = new Map();
			this.isLoading = false;
			this.error = '';
		},
	},
	getters: {
		getLogsList: (state) => Array.from(state.logsList.values()).reverse(),
	},
});
