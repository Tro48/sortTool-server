import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { ILogItem, PendingTransferJob } from '../../src/types/types';
import { atomicWriteJson, isRecord, jobsDir } from './storage';

export interface PreparedTransfer {
	fileName: string;
	destination: string;
}

export type PrepareTransfer = (file: string) => Promise<PreparedTransfer | null>;
export type LogTransfer = (
	message: string,
	state: ILogItem['state'],
	fileName: string,
	id?: string,
) => boolean;

export interface TransferQueueOptions {
	prepare: PrepareTransfer;
	sendLog: LogTransfer;
	pollInterval?: number;
}

function validatePendingJob(value: unknown): value is PendingTransferJob {
	if (!isRecord(value)) return false;
	for (const key of ['id', 'fileName', 'originalPath', 'claimedPath', 'destination', 'createdAt'])
		if (typeof value[key] !== 'string' || !value[key]) return false;
	const job = value as unknown as PendingTransferJob;
	return (
		path.isAbsolute(job.originalPath) &&
		path.isAbsolute(job.claimedPath) &&
		path.isAbsolute(job.destination) &&
		path.basename(job.claimedPath).startsWith('.sorttool-') &&
		path.basename(job.claimedPath).endsWith('.pending')
	);
}

function loadPendingJobs(): {
	jobs: Record<string, PendingTransferJob>;
	changed: boolean;
	blocked: boolean;
} {
	if (!fs.existsSync(jobsDir)) return { jobs: {}, changed: false, blocked: false };
	let data: unknown;
	let changed = false;
	try {
		data = JSON.parse(fs.readFileSync(jobsDir, 'utf8'));
		if (!isRecord(data)) throw new Error('Неверный формат очереди передачи');
	} catch (error) {
		const backup = `${jobsDir}.corrupt-${Date.now()}-${crypto
			.randomBytes(4)
			.toString('hex')}`;
		try {
			fs.copyFileSync(jobsDir, backup, fs.constants.COPYFILE_EXCL);
		} catch (backupError) {
			// Without a recovery copy the original corrupt manifest must stay
			// untouched so recovery metadata is not lost.
			console.error(
				'Не удалось сохранить резервную копию повреждённой очереди передачи. Файл оставлен без изменений.',
				backupError,
				error,
			);
			return { jobs: {}, changed: false, blocked: true };
		}
		console.error(`Повреждённая очередь передачи сохранена: ${backup}`, error);
		return { jobs: {}, changed: true, blocked: false };
	}
	const jobs: Record<string, PendingTransferJob> = {};
	for (const [key, value] of Object.entries(data)) {
		if (!validatePendingJob(value) || key !== value.id) {
			changed = true;
			continue;
		}
		jobs[key] = value;
	}
	return { jobs, changed, blocked: false };
}

export function readPendingJobs(): Record<string, PendingTransferJob> {
	const loaded = loadPendingJobs();
	if (loaded.blocked)
		throw new Error(
			'Повреждённый файл очереди передачи не изменён: не удалось сохранить резервную копию',
		);
	return loaded.jobs;
}

function writePendingJobs(jobs: Record<string, PendingTransferJob>): void {
	atomicWriteJson(jobsDir, jobs);
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

interface Intake {
	promise: Promise<void>;
	identity: string;
	superseded: boolean;
}

function fileIdentity(file: string): string {
	try {
		const stat = fs.lstatSync(file);
		if (stat.dev || stat.ino) return `${stat.dev}:${stat.ino}`;
		return `${stat.birthtimeMs}:${stat.size}`;
	} catch {
		return '';
	}
}

export class TransferQueue {
	private readonly sendLog: LogTransfer;
	private readonly prepare: PrepareTransfer;
	private readonly pollInterval: number;
	private running = false;
	private readonly intakes = new Map<string, Intake>();
	private readonly chains = new Map<string, Promise<void>>();
	private readonly activeCopies = new Set<Promise<void>>();
	private readonly waiters = new Set<() => void>();

	constructor(options: TransferQueueOptions) {
		this.sendLog = options.sendLog;
		this.prepare = options.prepare;
		this.pollInterval = options.pollInterval && options.pollInterval > 0 ? options.pollInterval : 500;
	}

	get isRunning(): boolean {
		return this.running;
	}

	start(): void {
		if (this.running) return;
		this.running = true;
		const loaded = loadPendingJobs();
		if (loaded.blocked) return;
		const jobs = loaded.jobs;
		let changed = loaded.changed;
		for (const [id, job] of Object.entries(jobs)) {
			let owned = false;
			let missing = false;
			try {
				owned = fs.lstatSync(job.claimedPath).isFile();
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') missing = true;
				else {
					console.error(
						`Задание ${id} временно недоступно, запись сохранена: ${job.claimedPath}`,
						error,
					);
					continue;
				}
			}
			if (!owned) {
				if (missing) {
					delete jobs[id];
					changed = true;
				} else {
					console.error(
						`Задание ${id} не является файлом, запись сохранена: ${job.claimedPath}`,
					);
				}
				continue;
			}
			this.schedule(job);
		}
		if (changed) {
			try {
				writePendingJobs(jobs);
			} catch (error) {
				console.error('Не удалось сохранить очищенную очередь передачи:', error);
			}
		}
	}

	async stop(): Promise<void> {
		this.running = false;
		for (const wake of Array.from(this.waiters)) wake();
		const tasks = Array.from(this.chains.values());
		const copies = Array.from(this.activeCopies);
		const intakes = Array.from(this.intakes.values()).map((intake) => intake.promise);
		await Promise.all(tasks.map((task) => task.catch(() => {})));
		await Promise.all(copies.map((copy) => copy.catch(() => {})));
		await Promise.all(intakes.map((intake) => intake.catch(() => {})));
		this.chains.clear();
		this.intakes.clear();
	}

	async drainActiveCopies(): Promise<void> {
		while (this.activeCopies.size > 0) {
			await Promise.all(
				Array.from(this.activeCopies).map((copy) => copy.catch(() => {})),
			);
		}
	}

	enqueue(file: string): Promise<void> {
		const key = path.resolve(file);
		const identity = fileIdentity(file);
		const existing = this.intakes.get(key);
		if (
			existing &&
			(!identity || !existing.identity || identity === existing.identity)
		)
			return existing.promise;
		if (existing) existing.superseded = true;
		if (!this.running) this.start();
		if (!this.running) return Promise.resolve();
		const pending = deferred();
		const intake: Intake = { promise: pending.promise, identity, superseded: false };
		this.intakes.set(key, intake);
		void this.intake(key, file, pending, intake);
		return pending.promise;
	}

	private restartIntake(key: string, file: string, intake: Intake): void {
		intake.superseded = true;
		if (this.intakes.get(key) === intake) this.intakes.delete(key);
		this.enqueue(file);
	}

	private async intake(
		key: string,
		file: string,
		pending: { promise: Promise<void>; resolve: () => void },
		intake: Intake,
	): Promise<void> {
		let claimed = false;
		try {
			const prepared = await this.prepare(file);
			if (!prepared || !this.running) return;
			if (intake.superseded) return;
			const currentIdentity = fileIdentity(file);
			if (intake.identity && currentIdentity && currentIdentity !== intake.identity) {
				this.restartIntake(key, file, intake);
				return;
			}
			const id = crypto.randomBytes(8).toString('hex');
			const record: PendingTransferJob = {
				id,
				fileName: prepared.fileName,
				originalPath: file,
				claimedPath: path.join(path.dirname(file), `.sorttool-${id}.pending`),
				destination: prepared.destination,
				createdAt: new Date().toISOString(),
			};
			try {
				this.addRecord(record);
			} catch (error) {
				this.reportIntakeError(prepared.fileName, error);
				return;
			}
			try {
				if (
					!this.sendLog(
						`Передача файла. Временный путь: ${record.claimedPath}`,
						'pending',
						prepared.fileName,
						id,
					)
				)
					throw new Error('Не удалось сохранить журнал перед передачей файла');
				const beforeClaim = fileIdentity(file);
				if (
					intake.superseded ||
					(intake.identity && beforeClaim && beforeClaim !== intake.identity)
				) {
					this.removeRecordQuietly(id);
					this.sendLog(
						'Исходный файл заменён новым поступлением. Задание перезапущено.',
						'error',
						prepared.fileName,
						id,
					);
					if (!intake.superseded) this.restartIntake(key, file, intake);
					return;
				}
				await fs.promises.rename(file, record.claimedPath);
				claimed = true;
			} catch (error) {
				this.removeRecordQuietly(id);
				if (fs.existsSync(record.claimedPath) && !fs.existsSync(file)) {
					try {
						await fs.promises.rename(record.claimedPath, file);
					} catch {
						// Keeping the claimed file is safer than overwriting a new arrival.
					}
				}
				this.sendLog(
					`Ошибка отправки: ${error}. Исходный файл сохранён.`,
					'error',
					prepared.fileName,
					id,
				);
				return;
			}
			if (claimed && this.intakes.get(key) === intake) this.intakes.delete(key);
			await this.scheduleAndWait(record);
		} catch (error) {
			this.reportIntakeError(path.basename(file), error);
		} finally {
			if (this.intakes.get(key) === intake) this.intakes.delete(key);
			pending.resolve();
		}
	}

	private schedule(record: PendingTransferJob): void {
		const previous = this.chains.get(record.destination);
		const task = (previous ? previous.catch(() => {}) : Promise.resolve()).then(() =>
			this.deliver(record),
		);
		this.chains.set(record.destination, task);
		const clear = () => {
			if (this.chains.get(record.destination) === task)
				this.chains.delete(record.destination);
		};
		void task.then(clear, clear);
	}

	private scheduleAndWait(record: PendingTransferJob): Promise<void> {
		const previous = this.chains.get(record.destination);
		const task = (previous ? previous.catch(() => {}) : Promise.resolve()).then(() =>
			this.deliver(record),
		);
		this.chains.set(record.destination, task);
		const clear = () => {
			if (this.chains.get(record.destination) === task)
				this.chains.delete(record.destination);
		};
		void task.then(clear, clear);
		return task;
	}

	private async deliver(record: PendingTransferJob): Promise<void> {
		while (this.running) {
			if (fs.existsSync(record.destination)) {
				await this.wait();
				continue;
			}
			const critical = this.copyAndFinalize(record);
			this.activeCopies.add(critical);
			try {
				await critical;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code === 'EEXIST') continue;
				await this.fail(record, error);
			} finally {
				this.activeCopies.delete(critical);
			}
			return;
		}
	}

	private wait(): Promise<void> {
		return new Promise<void>((resolve) => {
			const state: { timer?: NodeJS.Timeout } = {};
			let finished = false;
			const wake = () => {
				if (finished) return;
				finished = true;
				if (state.timer) clearTimeout(state.timer);
				this.waiters.delete(wake);
				resolve();
			};
			state.timer = setTimeout(wake, this.pollInterval);
			this.waiters.add(wake);
		});
	}

	private async copyAndFinalize(record: PendingTransferJob): Promise<void> {
		const before = await fs.promises.lstat(record.claimedPath);
		if (!before.isFile()) throw new Error('Исходный файл был заменён');
		let copied = false;
		try {
			await fs.promises.copyFile(
				record.claimedPath,
				record.destination,
				fs.constants.COPYFILE_EXCL,
			);
			copied = true;
			const after = await fs.promises.stat(record.claimedPath);
			if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
				throw new Error('Файл изменился при копировании. Исходный файл сохранён.');
			}
		} catch (error) {
			// Only remove a destination this operation successfully created.
			// A failed exclusive copy may have been blocked by another process's
			// output at the same path, which must never be deleted here.
			if (copied) await this.unlinkQuietly(record.destination);
			throw error;
		}
		try {
			await fs.promises.unlink(record.claimedPath);
		} catch (error) {
			console.error('Не удалось удалить временный файл передачи:', error);
		}
		try {
			this.removeRecord(record.id);
		} catch (error) {
			console.error('Не удалось очистить запись очереди передачи:', error);
		}
		this.sendLog(
			`Файл отправлен в папку ${path.basename(path.dirname(record.destination))}`,
			'pass',
			record.fileName,
			record.id,
		);
	}

	private async fail(record: PendingTransferJob, error: unknown): Promise<void> {
		let recovery = '';
		let restored = false;
		try {
			await fs.promises.copyFile(
				record.claimedPath,
				record.originalPath,
				fs.constants.COPYFILE_EXCL,
			);
			await this.unlinkQuietly(record.claimedPath);
			restored = true;
		} catch {
			if (fs.existsSync(record.claimedPath))
				recovery = ` Файл для восстановления: ${record.claimedPath}`;
		}
		if (restored) this.removeRecordQuietly(record.id);
		else if (!fs.existsSync(record.claimedPath)) this.removeRecordQuietly(record.id);
		this.sendLog(
			`Ошибка отправки: ${error}. Исходный файл сохранён.${recovery}`,
			'error',
			record.fileName,
			record.id,
		);
	}

	private addRecord(record: PendingTransferJob): void {
		const jobs = readPendingJobs();
		jobs[record.id] = record;
		writePendingJobs(jobs);
	}

	private removeRecord(id: string): void {
		const jobs = readPendingJobs();
		delete jobs[id];
		writePendingJobs(jobs);
	}

	private removeRecordQuietly(id: string): void {
		try {
			this.removeRecord(id);
		} catch (error) {
			console.error('Не удалось обновить очередь передачи:', error);
		}
	}

	private reportIntakeError(fileName: string, error: unknown): void {
		this.sendLog(`Ошибка отправки: ${error}. Исходный файл сохранён.`, 'error', fileName);
	}

	private async unlinkQuietly(file: string): Promise<void> {
		try {
			await fs.promises.unlink(file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		}
	}
}
