import express from 'express';
import http from 'http';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { Server } from 'socket.io';
import type { SettingsFileData } from '../../src/types/types';
import { CheckerFiles } from '../scripts/checkerFiles';
import {
	readSettings,
	readLogs,
	writeSettings,
	defaultSettings,
	settingsDir,
	atomicWriteText,
	ValidationError,
} from '../scripts/storage';
import {
	configureTransferQueue,
	drainFileOperations,
	watchNewFolder,
} from '../scripts/utils';
import { registerSettingsRoutes, validateDirectories } from './methods';

export function createApplication(options: {
	distPath: string;
	allowedOrigins?: string[];
	allowedHosts?: string[];
	pollInterval?: number;
}) {
	const app = express();
	app.disable('x-powered-by');
	const server = http.createServer(app);
	const allowedHostList = (options.allowedHosts || []).map((host) => host.toLowerCase());
	const allowedOriginList = options.allowedOrigins || [];
	const hasHostAllowlist = allowedHostList.length > 0;
	const hasOriginAllowlist = allowedOriginList.length > 0;
	const hostnameOf = (host: string | undefined) => {
		if (!host) return '';
		try {
			return new URL(`http://${host}`).hostname.toLowerCase();
		} catch {
			return '';
		}
	};
	const allowedHost = (host: string | undefined) => {
		if (!hasHostAllowlist) return true;
		const hostname = hostnameOf(host);
		if (!hostname) return false;
		return (
			['localhost', '127.0.0.1', '::1', '[::1]'].includes(hostname) ||
			allowedHostList.includes(hostname)
		);
	};
	const allowedOrigin = (origin: string | undefined, host: string | undefined) => {
		if (!allowedHost(host)) return false;
		if (!origin || !hasOriginAllowlist) return true;
		try {
			const url = new URL(origin);
			if (!['http:', 'https:'].includes(url.protocol)) return false;
			return url.host === host || allowedOriginList.includes(url.origin);
		} catch {
			return false;
		}
	};
	const io = new Server(server, {
		allowRequest: (req, callback) =>
			callback(null, allowedOrigin(req.headers.origin, req.headers.host)),
		cors: {
			origin: hasOriginAllowlist ? allowedOriginList : true,
			methods: ['GET', 'POST'],
		},
	});
	const transferQueue = configureTransferQueue(io, { pollInterval: options.pollInterval });
	const checker = new CheckerFiles(io);
	let folderWatcher: fs.FSWatcher | undefined;
	let activeSettings: SettingsFileData | undefined;
	let queue: Promise<unknown> = Promise.resolve();
	let closed = false;

	async function apply(settings: SettingsFileData) {
		if (
			activeSettings?.listenDir === settings.listenDir &&
			activeSettings?.foldersDir === settings.foldersDir
		)
			return;
		await checker.stop();
		folderWatcher?.close();
		folderWatcher = undefined;
		activeSettings = undefined;
		await drainFileOperations();
		if (settings.listenDir && settings.foldersDir) {
			validateDirectories(settings);
			folderWatcher = watchNewFolder(settings, io);
			checker.setNewDir(settings.listenDir);
			await checker.start();
			await checker.waitUntilReady();
		}
		activeSettings = settings;
	}

	function initialize(): Promise<void> {
		const operation = queue.then(async () => {
			if (closed) return;
			readLogs();
			transferQueue.start();
			await apply(readSettings());
		});
		queue = operation.catch(() => {});
		return operation;
	}

	function changeSettings(
		change: (current: SettingsFileData) => SettingsFileData,
		replace = false,
	): Promise<SettingsFileData> {
		const operation = queue.then(async () => {
			if (closed) throw new Error('Приложение останавливается');
			let previous: SettingsFileData | undefined;
			try {
				previous = readSettings();
			} catch (error) {
				if (!replace || !(error instanceof SyntaxError || error instanceof ValidationError))
					throw error;
			}
			const next = change(
				previous
					? (JSON.parse(JSON.stringify(previous)) as SettingsFileData)
					: defaultSettings(),
			);
			validateDirectories(next);
			const previousRaw = fs.readFileSync(settingsDir, 'utf8');
			if (!previous)
				fs.copyFileSync(
					settingsDir,
					`${settingsDir}.corrupt-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
					fs.constants.COPYFILE_EXCL,
				);
			// Pause event intake before draining transfers and committing a new snapshot.
			await checker.stop();
			folderWatcher?.close();
			folderWatcher = undefined;
			activeSettings = undefined;
			await drainFileOperations();
			let committed = false;
			try {
				const saved = writeSettings(next);
				committed = true;
				await apply(saved);
				return saved;
			} catch (error) {
				if (committed) atomicWriteText(settingsDir, previousRaw);
				if (previous)
					await apply(previous).catch((cause) =>
						console.error('Не удалось восстановить наблюдатели:', cause),
					);
				throw error;
			}
		});
		queue = operation.catch(() => {});
		return operation;
	}

	app.use((req, res, next) => {
		res.setHeader('X-Content-Type-Options', 'nosniff');
		if (!allowedOrigin(req.headers.origin, req.headers.host))
			return res.status(403).json({ error: 'Источник запроса не разрешён' });
		if (
			req.headers.origin &&
			allowedOrigin(req.headers.origin, req.headers.host)
		) {
			res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
			res.setHeader('Vary', 'Origin');
			res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
			res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
		}
		if (req.method === 'OPTIONS') return res.sendStatus(204);
		if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
		next();
	});
	app.use(express.json({ limit: '1mb' }));
	registerSettingsRoutes(app, changeSettings, () => checker.isRunning, io);
	app.use('/api', (_, res) => res.status(404).json({ error: 'API не найден' }));
	app.use(express.static(options.distPath));
	app.get('*', (req, res, next) => {
		if (path.extname(req.path)) return next();
		res.sendFile(path.join(options.distPath, 'index.html'));
	});
	app.use(
		(
			error: Error & { status?: number },
			_req: express.Request,
			res: express.Response,
			_next: express.NextFunction,
		) => {
			console.error(error);
			if (res.headersSent) return;
			const status =
				error instanceof ValidationError
					? 400
					: error.status && error.status >= 400 && error.status < 500
						? error.status
						: 500;
			res.status(status).json({
				error:
					status === 500
						? 'Ошибка сервера. Подробности в консоли приложения.'
						: error.message,
			});
		},
	);
	io.on('connection', (socket) => {
		socket.emit(
			checker.isRunning ? 'scriptStart' : 'scriptStop',
			checker.isRunning ? 'Скрипт запущен' : 'Скрипт остановлен',
		);
	});

	let closing: Promise<void> | undefined;
	function close(): Promise<void> {
		if (closing) return closing;
		closed = true;
		closing = (async () => {
			await queue;
			await checker.stop();
			folderWatcher?.close();
			folderWatcher = undefined;
			await transferQueue.stop();
			await new Promise<void>((resolve) => io.close(() => resolve()));
			if (server.listening)
				await new Promise<void>((resolve, reject) =>
					server.close((err) => (err ? reject(err) : resolve())),
				);
		})();
		return closing;
	}
	return { app, server, io, initialize, close };
}
