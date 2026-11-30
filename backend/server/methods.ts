import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { Express, Request, Response, NextFunction } from 'express';
import type { Server } from 'socket.io';
import type { SettingsFileData } from '../../src/types/types';
import {
	clearLogs,
	isRecord,
	readLogs,
	readSettings,
	validateSettings,
	ValidationError,
} from '../scripts/storage';

type ChangeSettings = (
	change: (current: SettingsFileData) => SettingsFileData,
	replace?: boolean,
) => Promise<SettingsFileData>;
const route =
	(handler: (req: Request, res: Response) => unknown) =>
	(req: Request, res: Response, next: NextFunction) => {
		Promise.resolve()
			.then(() => handler(req, res))
			.catch(next);
	};

export function validateDirectories(settings: SettingsFileData): void {
	if (!settings.foldersDir && !settings.listenDir) return;
	if (!settings.foldersDir || !settings.listenDir) throw new ValidationError('Укажите обе папки');
	for (const dir of [settings.foldersDir, settings.listenDir]) {
		try {
			if (!fs.statSync(dir).isDirectory()) throw new Error('Не папка');
		} catch {
			throw new ValidationError(`Папка недоступна: ${dir}`);
		}
	}
	const source = fs.realpathSync(settings.listenDir);
	const output = fs.realpathSync(settings.foldersDir);
	const relative = path.relative(source, output);
	if (
		!relative ||
		(!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))
	) {
		throw new ValidationError(
			'Папка назначения не должна совпадать с входящей или находиться внутри неё',
		);
	}
}

export function registerSettingsRoutes(
	app: Express,
	changeSettings: ChangeSettings,
	isRunning: () => boolean,
	io: Server,
) {
	app.get(
		'/api/settings/status',
		route((_, res) => {
			const settings = readSettings();
			let error = '';
			try {
				validateDirectories(settings);
			} catch (cause) {
				error = String(cause);
			}
			const state = Boolean(settings.foldersDir && settings.listenDir && !error);
			res.status(state ? 200 : 400).json({
				state,
				foldersDir: settings.foldersDir,
				listenDir: settings.listenDir,
				running: isRunning(),
				...(error ? { error } : {}),
			});
		}),
	);
	app.get(
		'/api/logs',
		route((_, res) => res.json(readLogs())),
	);
	app.delete(
		'/api/logs',
		route((_, res) => {
			clearLogs();
			io.emit('logsCleared');
			res.status(204).end();
		}),
	);
	app.get(
		'/api/folders',
		route((_, res) => {
			const settings = readSettings();
			if (!settings.foldersDir) throw new ValidationError('Папка назначения не задана');
			const excluded = new Set([
				'$cep_hf$',
				'error',
				'Exported',
				'Fonts',
				'indigo1',
				'indigo2',
				'JDF',
				'LabelsAndPackaging',
				'press',
				'success',
			]);
			res.json(
				fs
					.readdirSync(settings.foldersDir, { withFileTypes: true })
					.filter((dir) => dir.isDirectory() && !excluded.has(dir.name))
					.map((dir) => dir.name),
			);
		}),
	);
	for (const key of ['separators', 'ignoredChars', 'tagsDir'] as const) {
		app.get(
			`/api/${key}`,
			route((_, res) => res.json(readSettings()[key])),
		);
		app.post(
			`/api/${key}/set/`,
			route(async (req, res) => {
				if (!isRecord(req.body)) throw new ValidationError('Нет данных для добавления');
				let result: unknown;
				await changeSettings((current) => {
					if (key === 'separators') {
						if (typeof req.body.value !== 'string')
							throw new ValidationError('Неверный разделитель');
						current.separators = req.body.value;
						result = current.separators;
					} else if (key === 'ignoredChars') {
						if (typeof req.body.value !== 'string')
							throw new ValidationError('Неверный игнорируемый символ');
						const item = {
							id: crypto.randomBytes(16).toString('hex'),
							value: req.body.value,
						};
						current.ignoredChars.push(item);
						result = item;
					} else {
						const tags = validateSettings({ ...current, tagsDir: req.body }).tagsDir;
						current.tagsDir = { ...current.tagsDir, ...tags };
						result = tags;
					}
					return validateSettings(current);
				});
				res.status(201).json(result);
			}),
		);
		app.delete(
			`/api/${key}/delete/`,
			route(async (req, res) => {
				if (!isRecord(req.body) || typeof req.body.id !== 'string' || !req.body.id)
					throw new ValidationError('Нет ID для удаления');
				const id: string = req.body.id;
				let found = true;
				await changeSettings((current) => {
					if (key === 'separators') {
						if (current.separators !== id)
							throw new ValidationError(
								'Разделитель уже изменён. Обновите настройки.',
							);
						current.separators = '';
					} else if (key === 'tagsDir') {
						found = Object.prototype.hasOwnProperty.call(current.tagsDir, id);
						delete current.tagsDir[id];
					} else {
						found = current.ignoredChars.some((item) => item.id === id);
						current.ignoredChars = current.ignoredChars.filter(
							(item) => item.id !== id,
						);
					}
					if (!found) throw new ValidationError('Элемент не найден');
					return current;
				});
				res.status(204).end();
			}),
		);
	}
	app.post(
		'/api/settings/setFoldersDir',
		route(async (req, res) => {
			if (
				!isRecord(req.body) ||
				typeof req.body.foldersDir !== 'string' ||
				typeof req.body.listenDir !== 'string' ||
				!req.body.foldersDir ||
				!req.body.listenDir
			)
				throw new ValidationError('Укажите обе папки');
			const saved = await changeSettings((current) =>
				validateSettings({
					...current,
					foldersDir: req.body.foldersDir,
					listenDir: req.body.listenDir,
				}),
			);
			res.status(201).json(saved);
		}),
	);
	app.post(
		'/api/settings/upload',
		route(async (req, res) => {
			if (
				!isRecord(req.body) ||
				!['foldersDir', 'listenDir', 'separators', 'tagsDir', 'ignoredChars'].every((key) =>
					Object.prototype.hasOwnProperty.call(req.body, key),
				)
			)
				throw new ValidationError('Неполный файл настроек');
			const imported = validateSettings(req.body);
			const saved = await changeSettings(() => imported, true);
			res.status(201).json(saved);
		}),
	);
	app.get(
		'/api/settings/download',
		route((_, res) => {
			res.attachment('settings.json').json(readSettings());
		}),
	);
}
