import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import type { ILogItem, SettingsFileData } from '../../src/types/types';

const rootDir = process.pkg ? path.dirname(process.execPath) : path.join(process.cwd(), 'backend');
export const settingsDir = path.join(rootDir, 'settings.json');
export const logsDir = path.join(rootDir, 'logs.json');
export const configPath = path.join(rootDir, 'config.json');
export const jobsDir = path.join(rootDir, 'jobs.json');
const MAX_LOGS = 10000;

export class ValidationError extends Error {}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function defaultSettings(): SettingsFileData {
	return {
		foldersDir: '',
		listenDir: '',
		separators: '',
		ignoredChars: [],
		tagsDir: {},
		ignoredNames: [],
	};
}

export function validateSettings(value: unknown): SettingsFileData {
	if (!isRecord(value)) throw new ValidationError('Настройки должны быть объектом JSON');
	const data = { ...defaultSettings(), ...value };
	for (const key of Object.keys(value)) {
		if (!Object.prototype.hasOwnProperty.call(defaultSettings(), key))
			throw new ValidationError(`Неизвестный параметр: ${key}`);
	}
	for (const key of ['foldersDir', 'listenDir'] as const) {
		if (
			typeof data[key] !== 'string' ||
			data[key].includes('\0') ||
			(data[key] !== '' && !path.isAbsolute(data[key]))
		)
			throw new ValidationError(`Параметр ${key}: требуется абсолютный путь`);
	}
	if (
		typeof data.separators !== 'string' ||
		data.separators.length > 1 ||
		/[a-zа-яё0-9\s<>:"/\\|?*]/i.test(data.separators) ||
		data.separators.includes('\0')
	)
		throw new ValidationError('Разделитель должен быть одним допустимым символом имени файла');
	if (
		!Array.isArray(data.ignoredChars) ||
		!data.ignoredChars.every(
			(item) =>
				isRecord(item) &&
				typeof item.id === 'string' &&
				item.id.length > 0 &&
				typeof item.value === 'string' &&
				item.value.length === 1,
		)
	)
		throw new ValidationError('Неверный список игнорируемых символов');
	if (new Set(data.ignoredChars.map((item) => item.id)).size !== data.ignoredChars.length)
		throw new ValidationError('Повторяющиеся ID игнорируемых символов');
	if (
		!Array.isArray(data.ignoredNames) ||
		!data.ignoredNames.every((item) => typeof item === 'string')
	)
		throw new ValidationError('Неверный список игнорируемых имён');
	if (!isRecord(data.tagsDir)) throw new ValidationError('Неверный список цветовых схем');
	const tags: Record<string, string> = {};
	for (const [key, folder] of Object.entries(data.tagsDir)) {
		const tag = key.trim().toUpperCase();
		if (
			!tag ||
			['__PROTO__', 'CONSTRUCTOR', 'PROTOTYPE'].includes(tag) ||
			/[/\\]/.test(tag) ||
			tag.includes('\0') ||
			typeof folder !== 'string' ||
			!folder.trim() ||
			folder === '.' ||
			folder === '..' ||
			/[/\\:]/.test(folder) ||
			folder.includes('\0')
		)
			throw new ValidationError(`Недопустимая схема или папка: ${key}`);
		if (Object.prototype.hasOwnProperty.call(tags, tag))
			throw new ValidationError(`Повторяющаяся схема: ${tag}`);
		tags[tag] = folder;
	}
	return { ...data, tagsDir: tags } as SettingsFileData;
}

// Synchronous read/modify/rename serializes mutations in this single process.
export function atomicWriteJson(file: string, data: unknown): void {
	atomicWriteText(file, JSON.stringify(data, null, 2));
}

export function atomicWriteText(file: string, data: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temporary = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
	let fd: number | undefined;
	try {
		fd = fs.openSync(temporary, 'wx', 0o600);
		fs.writeFileSync(fd, data, 'utf8');
		fs.fsyncSync(fd);
		fs.closeSync(fd);
		fd = undefined;
		fs.renameSync(temporary, file);
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
		if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
	}
}

export function readSettings(): SettingsFileData {
	if (!fs.existsSync(settingsDir)) atomicWriteJson(settingsDir, defaultSettings());
	return validateSettings(JSON.parse(fs.readFileSync(settingsDir, 'utf8')));
}

export function writeSettings(data: unknown): SettingsFileData {
	const settings = validateSettings(data);
	atomicWriteJson(settingsDir, settings);
	return settings;
}

export function updateSettings(update: (settings: SettingsFileData) => void): SettingsFileData {
	const settings = readSettings();
	update(settings);
	return writeSettings(settings);
}

export function readLogs(): Record<string, ILogItem> {
	if (!fs.existsSync(logsDir)) atomicWriteJson(logsDir, {});
	const raw = fs.readFileSync(logsDir, 'utf8');
	let data: unknown;
	try {
		data = JSON.parse(raw);
		if (!isRecord(data)) throw new Error('Неверный формат журнала');
	} catch (error) {
		const backup = `${logsDir}.corrupt-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
		fs.copyFileSync(logsDir, backup, fs.constants.COPYFILE_EXCL);
		console.error(`Повреждённый журнал сохранён: ${backup}`, error);
		atomicWriteJson(logsDir, {});
		return {};
	}
	const entries = Object.entries(data).filter(
		([, item]) =>
			isRecord(item) &&
			typeof item.fileName === 'string' &&
			typeof item.message === 'string' &&
			['pending', 'pass', 'error'].includes(String(item.state)),
	);
	return Object.fromEntries(entries.slice(-MAX_LOGS)) as Record<string, ILogItem>;
}

export function writeLog(log: ILogItem): void {
	const logs = readLogs();
	const key = log.id || log.fileName;
	delete logs[key];
	Object.defineProperty(logs, key, {
		value: log,
		enumerable: true,
		configurable: true,
		writable: true,
	});
	atomicWriteJson(logsDir, Object.fromEntries(Object.entries(logs).slice(-MAX_LOGS)));
}

export function clearLogs(): void {
	atomicWriteJson(logsDir, {});
}
