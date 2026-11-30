import chokidar, { FSWatcher } from 'chokidar';
import path from 'path';
import type { DefaultEventsMap, Server } from 'socket.io';
import { copyFile } from './utils';

export class CheckerFiles {
	dir: string = '';
	checkerFolder: FSWatcher | undefined;
	io: Server<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, unknown>;
	messageStore: Map<string, { fileName: string; state: string; message: string }> = new Map();
	private watchedDir = '';
	private lifecycleVersion = 0;
	private closing: Promise<void> | undefined;
	private readiness: { promise: Promise<void>; reject: (error: unknown) => void } | undefined;

	constructor(io: Server<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, unknown>) {
		this.io = io;
	}
	get isRunning(): boolean {
		return this.checkerFolder !== undefined;
	}
	waitUntilReady(): Promise<void> {
		return this.readiness?.promise || Promise.reject(new Error('Наблюдатель не запущен'));
	}
	setNewDir(dir: string) {
		if (this.dir !== dir) {
			this.dir = dir;
			this.lifecycleVersion++;
		}
	}
	async start(): Promise<void> {
		if (!this.dir) {
			this.io.emit('errorFolderDir', 'Не выбрана папка для наблюдения');
			return;
		}
		if (this.checkerFolder && this.watchedDir === this.dir) return;
		const dir = this.dir;
		const version = ++this.lifecycleVersion;
		await this.closeWatcher();
		if (version !== this.lifecycleVersion) return;
		const watcher = chokidar.watch(dir, {
			depth: 0,
			followSymlinks: false,
			disableGlobbing: true,
			awaitWriteFinish: { stabilityThreshold: 2000, pollInterval: 100 },
		});
		this.checkerFolder = watcher;
		this.watchedDir = dir;
		let resolveReady!: () => void;
		let rejectReady!: (error: unknown) => void;
		const ready = new Promise<void>((resolve, reject) => {
			resolveReady = resolve;
			rejectReady = reject;
		});
		void ready.catch(() => {});
		this.readiness = { promise: ready, reject: rejectReady };
		const onFile = (filePath: string) => {
			if (this.checkerFolder !== watcher) return;
			void copyFile(filePath, this.io).catch(error => {
				if (this.checkerFolder === watcher) this.reportError(error);
			});
		};
		const onWatcherError = (error: unknown) => {
			if (this.checkerFolder !== watcher) return;
			rejectReady(error);
			this.reportError(error);
			void this.stop().catch(cause => this.reportError(cause));
		};
		watcher
			.on('add', onFile)
			.on('change', onFile)
			.on('error', onWatcherError)
			.on('unlinkDir', (filePath: string) => {
				if (path.resolve(filePath) === path.resolve(dir)) {
					onWatcherError(new Error(`Папка для наблюдения удалена или недоступна: ${dir}`));
				}
			})
			.once('ready', () => {
				if (this.checkerFolder !== watcher) return;
				resolveReady();
				this.io.emit('scriptStart', 'Скрипт запущен');
			});
	}
	async stop(): Promise<void> {
		const wasRunning = this.isRunning;
		this.lifecycleVersion++;
		await this.closeWatcher();
		if (wasRunning) this.io.emit('scriptStop', 'Скрипт остановлен');
	}
	private closeWatcher(): Promise<void> {
		const watcher = this.checkerFolder;
		if (!watcher) return this.closing || Promise.resolve();
		this.checkerFolder = undefined;
		this.watchedDir = '';
		this.readiness?.reject(new Error('Наблюдатель остановлен до завершения запуска'));
		this.readiness = undefined;
		const closing = watcher.close().finally(() => {
			if (this.closing === closing) this.closing = undefined;
		});
		this.closing = closing;
		return closing;
	}
	private reportError(error: unknown) {
		this.io.emit('errorFolderDir', error instanceof Error ? error.message : String(error));
	}
}
