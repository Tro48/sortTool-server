export interface SettingsFileData {
	foldersDir: string;
	ignoredChars: { id: string; value: string }[];
	separators: string;
	tagsDir: Record<string, string>;
	listenDir: string;
	ignoredNames: string[];
}

export interface ILogItem {
	id?: string;
	fileName: string;
	state: 'pending' | 'pass' | 'error';
	message: string;
	timestamp?: string;
}

export interface UseLogs {
	logsList: Map<string, ILogItem>;
	logVersions: Map<string, number>;
	logRevision: number;
	logsClearedVersion: number;
	isLoading: boolean;
	isClearingLogs: boolean;
	error: string;
	fetchVersion: number;
}

export type PendingTransferPhase = 'copy' | 'stage' | 'waiting' | 'delete';

export interface PendingTransferJob {
	id: string;
	fileName: string;
	originalPath: string;
	claimedPath?: string;
	destination: string;
	createdAt: string;
	phase?: PendingTransferPhase;
	identity?: string;
	sourceSize?: number;
	sourceMtimeMs?: number;
}
