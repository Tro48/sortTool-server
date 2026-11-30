import fs from 'fs';
import path from 'path';
import type { Server } from 'socket.io';
import type { ILogItem, SettingsFileData } from '../../src/types/types';
import { readLogs, readSettings, writeLog } from './storage';
import type { ReadinessProbe } from './readiness';
import {
	TransferQueue,
	isTransientFsError,
	type PreparedTransfer,
	type TransferQueueOptions,
} from './transferQueue';
export {
	configPath,
	jobsDir,
	logsDir,
	settingsDir,
	clearLogs,
} from './storage';
export { TransferQueue } from './transferQueue';

let defaultQueue: TransferQueue | undefined;

export function sendLog(
	message: string,
	state: ILogItem['state'],
	fileName: string,
	io: Server,
	id?: string,
): boolean {
	const date = new Date();
	const log: ILogItem = {
		...(id ? { id } : {}),
		fileName,
		state,
		timestamp: date.toISOString(),
		message: `${date.toLocaleString('ru-RU', { hour12: false })} ${message}`,
	};
	let persisted = false;
	try {
		writeLog(log);
		persisted = true;
	} catch (error) {
		console.error('Ошибка сохранения журнала:', error);
		io.emit('error', 'Не удалось сохранить журнал на диск');
	}
	io.emit('log', log);
	return persisted;
}

export function watchNewFolder(settings: SettingsFileData, io: Server): fs.FSWatcher {
	const watcher = fs.watch(settings.foldersDir, () =>
		io.emit('newFolderAadd', { newFolder: true }),
	);
	watcher.on('error', (error) => {
		console.error('Ошибка наблюдения за папками:', error);
		io.emit('errorFolderDir', 'Папка назначения недоступна');
	});
	return watcher;
}

export const getFileName = (file: string) => path.basename(file);
export const getDb = () => ({ settingsData: readSettings(), logsData: readLogs() });

export function calculateNewDir(file: string, settings = readSettings()): string {
	if (!settings.foldersDir) return '';
	const fileName = path.basename(file);
	const stem = path.basename(file, path.extname(file)).toUpperCase();
	const separator = settings.separators;
	let normalized = stem.replace(/[- ]/g, separator || ' ');
	for (const { value } of settings.ignoredChars)
		normalized = normalized.split(value.toUpperCase()).join(separator || ' ');
	const parts = normalized.split(separator || /\s+/).filter(Boolean);
	const tagParts = new Set(
		Object.keys(settings.tagsDir).flatMap((tag) => tag.split(separator || /\s+/)),
	);
	const matched = parts.filter((part) => tagParts.has(part));
	const direct = matched.join(separator);
	const reverse = [...matched].reverse().join(separator);
	const folder = settings.tagsDir[direct] || settings.tagsDir[reverse];
	if (!folder) return '';
	const root = path.resolve(settings.foldersDir);
	const destination = path.resolve(root, folder);
	if (path.dirname(destination) !== root) return '';
	try {
		const realRoot = fs.realpathSync(root);
		const realDestination = fs.realpathSync(destination);
		if (path.dirname(realDestination) !== realRoot) return '';
	} catch {
		return '';
	}
	return path.join(destination, fileName.replace(/ /g, separator || ' '));
}

async function prepareTransfer(file: string, io: Server): Promise<PreparedTransfer | null> {
	const fileName = path.basename(file);
	if (path.extname(fileName).toLowerCase() !== '.pdf') return null;
	let settings: SettingsFileData;
	try {
		settings = readSettings();
	} catch (error) {
		sendLog(
			`Ошибка чтения настроек: ${error}. Исходный файл сохранён.`,
			'error',
			fileName,
			io,
		);
		return null;
	}
	if (settings.ignoredNames.includes(fileName)) return null;
	try {
		if (!(await fs.promises.lstat(file)).isFile()) return null;
	} catch (error) {
		// A metadata lock on SMB is transient; let the queue keep retrying
		// without waiting for another watcher event. Missing paths, directories
		// and unsupported entries are still ignored.
		if (isTransientFsError(error)) throw error;
		return null;
	}
	let destination: string;
	try {
		destination = calculateNewDir(file, settings);
	} catch (error) {
		sendLog(
			`Ошибка отправки: ${error}. Исходный файл сохранён.`,
			'error',
			fileName,
			io,
		);
		return null;
	}
	if (!destination) {
		sendLog(
			'Не найдена цветовая схема или папка назначения. Исходный файл сохранён.',
			'error',
			fileName,
			io,
		);
		return null;
	}
	return { fileName, destination };
}

export interface QueueConfiguration {
	pollInterval?: number;
	readinessProbe?: ReadinessProbe;
	readinessStabilityMs?: number;
	statusHeartbeatMs?: number;
	copyHeartbeatIntervalMs?: number;
}

export function configureTransferQueue(
	io: Server,
	options: QueueConfiguration = {},
): TransferQueue {
	defaultQueue = new TransferQueue({
		prepare: (file) => prepareTransfer(file, io),
		sendLog: (message, state, fileName, id) =>
			sendLog(message, state, fileName, io, id),
		pollInterval: options.pollInterval,
		readinessProbe: options.readinessProbe,
		readinessStabilityMs: options.readinessStabilityMs,
		statusHeartbeatMs: options.statusHeartbeatMs,
		copyHeartbeatIntervalMs: options.copyHeartbeatIntervalMs,
	} satisfies TransferQueueOptions);
	return defaultQueue;
}

export function getTransferQueue(
	io: Server,
	options: QueueConfiguration = {},
): TransferQueue {
	if (!defaultQueue) return configureTransferQueue(io, options);
	return defaultQueue;
}

export async function resetTransferQueue(): Promise<void> {
	const queue = defaultQueue;
	defaultQueue = undefined;
	if (queue) await queue.stop();
}

export function copyFile(file: string, io: Server): Promise<void> {
	return getTransferQueue(io).enqueue(file);
}

export async function drainFileOperations(): Promise<void> {
	if (defaultQueue) await defaultQueue.drainActiveCopies();
}
