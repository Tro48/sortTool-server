import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { ILogItem, PendingTransferJob } from '../../src/types/types';
import {
	ReadinessCancelledError,
	ReadinessTimeoutError,
	ReadinessUnavailableError,
	createDefaultReadinessProbe,
	type ReadinessCancellation,
	type ReadinessProbe,
} from './readiness';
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
	readinessProbe?: ReadinessProbe;
	readinessStabilityMs?: number;
	statusHeartbeatMs?: number;
	copyHeartbeatIntervalMs?: number;
}

type TransferPhase = NonNullable<PendingTransferJob['phase']>;
type FileStatus = 'file' | 'missing' | 'unavailable' | 'other';

const PHASES: TransferPhase[] = ['copy', 'stage', 'waiting', 'delete'];
// Bump this marker when transport diagnostics change. It is deliberately
// included in the first pending row so a running target binary can be
// distinguished from an old executable without relying on file timestamps.
export const DIAGNOSTICS_REVISION = 'copy-diag-1';
const DEFAULT_STATUS_HEARTBEAT_MS = 30000;
const DEFAULT_COPY_HEARTBEAT_INTERVAL_MS = 1000;

function phaseOf(job: PendingTransferJob): TransferPhase {
	return job.phase || 'waiting';
}

function errorCode(error: unknown): string {
	return (error as NodeJS.ErrnoException)?.code || '';
}

function diagnosticsMarker(): string {
	return `Диагностика: ${DIAGNOSTICS_REVISION}, Node ${process.version}.`;
}

function elapsedSeconds(startedAt: number): number {
	return Math.max(0, Math.round((Date.now() - startedAt) / 1000));
}

function safeErrorDetail(error: unknown): string {
	const raw = error instanceof Error ? error.message : String(error);
	const win32 = /WIN32=(\d+)/i.exec(raw);
	const text = win32
		? `WIN32=${win32[1]}`
		: raw.replace(/powershell\.exe/gi, '').replace(/-Command/gi, '');
	const cleaned = text.replace(/\s+/g, ' ').trim();
	if (!cleaned || cleaned.includes('Command failed:')) return '';
	return cleaned.length > 160 ? `${cleaned.slice(0, 157)}...` : cleaned;
}

function operationFailure(operation: string, code: string, error?: unknown): string {
	const detail = error === undefined ? '' : safeErrorDetail(error);
	return `операция ${operation}, код ${code || 'unknown'}${
		detail ? ` (${detail})` : ''
	}`;
}

// A readiness probe that could not confirm closure is an infrastructure
// failure, not a transient filesystem error. It must be visible instead of
// being retried forever as the ETIMEDOUT file code happens to match.
function isInfrastructureReadinessError(error: unknown): boolean {
	return (
		error instanceof ReadinessTimeoutError ||
		error instanceof ReadinessUnavailableError ||
		errorCode(error) === 'EREADINESS'
	);
}

// EBUSY is reported by Windows for files still being written or shared.
// EPERM covers sharing violations; EACCES is also transient on SMB shares.
// A genuine filesystem ETIMEDOUT remains retryable, but the readiness
// probe's own timeout does not.
export function isTransientFsError(error: unknown): boolean {
	if (error instanceof ReadinessTimeoutError) return false;
	return ['EBUSY', 'EPERM', 'EACCES', 'EAGAIN', 'ETXTBSY', 'ETIMEDOUT'].includes(
		errorCode(error),
	);
}

function isMissingError(error: unknown): boolean {
	return errorCode(error) === 'ENOENT';
}

function identityOfStat(stat: fs.Stats): string {
	if (stat.dev || stat.ino) return `${stat.dev}:${stat.ino}`;
	return `${stat.birthtimeMs}:${stat.size}`;
}

function fileIdentity(file: string): string {
	try {
		return identityOfStat(fs.lstatSync(file));
	} catch {
		return '';
	}
}

function validatePendingJob(value: unknown): value is PendingTransferJob {
	if (!isRecord(value)) return false;
	for (const key of ['id', 'fileName', 'originalPath', 'destination', 'createdAt'])
		if (typeof value[key] !== 'string' || !value[key]) return false;
	const job = value as unknown as PendingTransferJob;
	const phase = job.phase;
	if (
		!path.isAbsolute(job.originalPath) ||
		!path.isAbsolute(job.destination) ||
		(phase !== undefined && !PHASES.includes(phase))
	)
		return false;
	if (job.claimedPath !== undefined) {
		if (typeof job.claimedPath !== 'string' || !path.isAbsolute(job.claimedPath)) return false;
		if (
			!path.basename(job.claimedPath).startsWith('.sorttool-') ||
			!path.basename(job.claimedPath).endsWith('.pending')
		)
			return false;
	}
	if (job.identity !== undefined && typeof job.identity !== 'string') return false;
	if (job.sourceSize !== undefined && typeof job.sourceSize !== 'number') return false;
	if (job.sourceMtimeMs !== undefined && typeof job.sourceMtimeMs !== 'number')
		return false;
	// Legacy records had no phase and always owned a claimed file. New
	// staged/waiting jobs must also have one; direct-copy jobs must not.
	if ((phase === undefined || phase === 'waiting' || phase === 'stage') && !job.claimedPath)
		return false;
	return true;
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

interface ProbeToken extends ReadinessCancellation {
	cancelled: boolean;
	promise: Promise<void>;
	cancel: () => void;
}

export class TransferQueue {
	private readonly sendLog: LogTransfer;
	private readonly prepare: PrepareTransfer;
	private readonly pollInterval: number;
	private readonly readinessProbe: ReadinessProbe | undefined;
	private readonly readinessStabilityMs: number;
	private readonly statusHeartbeatMs: number;
	private readonly copyHeartbeatIntervalMs: number;
	private readonly statusStates = new Map<string, Map<string, number>>();
	private readonly progressTimers = new Set<NodeJS.Timeout>();
	private readonly probeTokens = new Set<ProbeToken>();
	private running = false;
	private readonly intakes = new Map<string, Intake>();
	private readonly chains = new Map<string, Promise<void>>();
	private readonly activeCopies = new Set<Promise<void>>();
	private readonly waiters = new Set<() => void>();
	private readonly reservations = new Map<string, Set<string>>();
	private readonly activeJobs = new Map<string, Promise<void>>();
	private readonly cleanupJobs = new Map<string, Promise<void>>();
	private readonly knownSources = new Map<
		string,
		{
			originalPath: string;
			identity: string;
			phase: TransferPhase;
			sourceSize?: number;
			sourceMtimeMs?: number;
		}
	>();

	constructor(options: TransferQueueOptions) {
		this.sendLog = options.sendLog;
		this.prepare = options.prepare;
		this.pollInterval = options.pollInterval && options.pollInterval > 0 ? options.pollInterval : 500;
		this.readinessProbe =
			options.readinessProbe === undefined
				? createDefaultReadinessProbe()
				: options.readinessProbe;
		const defaultStability =
			this.readinessProbe && process.platform === 'win32' ? 1000 : 0;
		this.readinessStabilityMs =
			options.readinessStabilityMs !== undefined && options.readinessStabilityMs >= 0
				? options.readinessStabilityMs
				: defaultStability;
		this.statusHeartbeatMs =
			options.statusHeartbeatMs && options.statusHeartbeatMs > 0
				? options.statusHeartbeatMs
				: DEFAULT_STATUS_HEARTBEAT_MS;
		this.copyHeartbeatIntervalMs =
			options.copyHeartbeatIntervalMs && options.copyHeartbeatIntervalMs > 0
				? options.copyHeartbeatIntervalMs
				: DEFAULT_COPY_HEARTBEAT_INTERVAL_MS;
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
		const removals: Array<{
			fileName: string;
			id: string;
			message: string;
			state: ILogItem['state'];
		}> = [];
		for (const [id, job] of Object.entries(jobs)) {
			const phase = phaseOf(job);
			let remove = false;
			let removalMessage = '';
			if (phase === 'stage') {
				// A crash can happen after rename but before the phase update.
				// In that case the claimed file is authoritative for the old job.
				const claimed = job.claimedPath ? this.statusOf(job.claimedPath) : 'missing';
				if (claimed === 'file') {
					job.phase = 'waiting';
					changed = true;
					if (!job.identity) {
						job.identity = fileIdentity(job.claimedPath!);
						changed = true;
					}
				} else {
					const original = this.statusOf(job.originalPath);
					if (original === 'missing') {
						remove = true;
						removalMessage = `Файл ${job.originalPath} не найден при восстановлении задания. Задание снято; новые файлы не изменены.`;
					} else if (original !== 'file')
						console.error(
							`Задание ${id} временно недоступно, запись сохранена: ${job.originalPath}`,
						);
				}
			} else if (phase === 'waiting') {
				const status = job.claimedPath ? this.statusOf(job.claimedPath) : 'missing';
				if (status === 'missing') {
					remove = true;
					removalMessage = `Временный файл ${job.claimedPath} не найден при восстановлении задания. Задание снято; новые файлы не изменены.`;
				} else if (status !== 'file')
					console.error(
						`Задание ${id} временно недоступно, запись сохранена: ${job.claimedPath}`,
					);
				if (!remove && !job.identity) {
					job.identity = fileIdentity(job.claimedPath!);
					changed = true;
				}
			} else if (phase === 'copy') {
				const status = this.statusOf(job.originalPath);
				if (status === 'missing') {
					remove = true;
					removalMessage = `Исходный файл ${job.originalPath} не найден при восстановлении задания. Задание снято; новые файлы не изменены.`;
				} else if (status !== 'file')
					console.error(
						`Задание ${id} временно недоступно, запись сохранена: ${job.originalPath}`,
					);
				if (!remove && !job.identity) {
					job.identity = fileIdentity(job.originalPath);
					changed = true;
				}
			} else {
				const target = job.claimedPath || job.originalPath;
				const status = this.statusOf(target);
				if (status === 'missing') {
					remove = true;
					removalMessage = `Файл уже отсутствует при завершении отправки; запись очереди очищена: ${target}.`;
				} else if (status !== 'file')
					console.error(`Задание ${id} временно недоступно, запись сохранена: ${target}`);
				if (!remove && !job.identity) {
					job.identity = fileIdentity(target);
					changed = true;
				}
			}
			if (remove) {
				delete jobs[id];
				changed = true;
				this.statusStates.delete(id);
				removals.push({
					fileName: job.fileName,
					id,
					message: removalMessage,
					state: phase === 'delete' ? 'pass' : 'error',
				});
				continue;
			}
			this.reserve(job);
			this.remember(job);
			const staging =
				phaseOf(job) === 'stage' ? this.stage(job) : undefined;
			this.scheduleJob(job, staging);
		}
		if (changed) {
			try {
				writePendingJobs(jobs);
			} catch (error) {
				console.error('Не удалось сохранить очищенную очередь передачи:', error);
			}
		}
		for (const removal of removals) {
			const text = removal.message.includes(DIAGNOSTICS_REVISION)
				? removal.message
				: `${removal.message} ${diagnosticsMarker()}`;
			this.sendLog(text, removal.state, removal.fileName, removal.id);
		}
	}

	async stop(): Promise<void> {
		this.running = false;
		for (const timer of Array.from(this.progressTimers)) clearInterval(timer);
		this.progressTimers.clear();
		for (const token of Array.from(this.probeTokens)) token.cancel();
		for (const wake of Array.from(this.waiters)) wake();
		const tasks = Array.from(this.chains.values());
		const copies = Array.from(this.activeCopies);
		const intakes = Array.from(this.intakes.values()).map((intake) => intake.promise);
		const jobs = Array.from(this.activeJobs.values());
		const cleanups = Array.from(this.cleanupJobs.values());
		await Promise.all(tasks.map((task) => task.catch(() => {})));
		await Promise.all(copies.map((copy) => copy.catch(() => {})));
		await Promise.all(intakes.map((intake) => intake.catch(() => {})));
		await Promise.all(jobs.map((job) => job.catch(() => {})));
		await Promise.all(cleanups.map((job) => job.catch(() => {})));
		this.chains.clear();
		this.intakes.clear();
		this.activeJobs.clear();
		this.cleanupJobs.clear();
		this.reservations.clear();
		this.statusStates.clear();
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
		const changedDelivered = this.hasChangedDeliveredVersion(file, identity);
		if (
			existing &&
			!changedDelivered &&
			(!identity || !existing.identity || identity === existing.identity)
		)
			return existing.promise;
		if (existing) existing.superseded = true;
		if (!this.running) this.start();
		if (!this.running) return Promise.resolve();
		// A delayed watcher event or the initial directory scan after restart
		// can report a source whose job has already been delivered and is only
		// waiting for source cleanup. Never turn that into a second print job.
		if (this.isKnownSource(file, identity)) return Promise.resolve();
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
		try {
			let prepared: PreparedTransfer | null = null;
			while (this.running) {
				try {
					prepared = await this.prepare(file);
					break;
				} catch (error) {
					if (!this.running) return;
					if (!isTransientFsError(error)) throw error;
					await this.wait();
				}
			}
			if (!prepared || !this.running) return;
			if (intake.superseded) return;
			const currentIdentity = fileIdentity(file);
			if (intake.identity && currentIdentity && currentIdentity !== intake.identity) {
				this.restartIntake(key, file, intake);
				return;
			}
			const id = crypto.randomBytes(8).toString('hex');
			const destinationKey = this.destinationKey(prepared.destination);
			const collision =
				this.hasReservation(destinationKey) || fs.existsSync(prepared.destination);
			const record: PendingTransferJob = {
				id,
				fileName: prepared.fileName,
				originalPath: file,
				destination: prepared.destination,
				createdAt: new Date().toISOString(),
				phase: collision ? 'stage' : 'copy',
				...(currentIdentity ? { identity: currentIdentity } : {}),
				...(collision
					? {
							claimedPath: path.join(
								path.dirname(file),
								`.sorttool-${id}.pending`,
							),
						}
					: {}),
			};
			try {
				this.addRecord(record);
			} catch (error) {
				this.reportIntakeError(prepared.fileName, error);
				return;
			}
			try {
				const message = collision
					? `Передача файла. Имя назначения занято, ожидание: ${prepared.destination}. ${diagnosticsMarker()}`
					: `Передача файла. ${diagnosticsMarker()}`;
				if (!this.sendLog(message, 'pending', prepared.fileName, id))
					throw new Error('Не удалось сохранить журнал перед передачей файла');
			} catch (error) {
				this.removeRecordQuietly(id);
				this.reportIntakeError(prepared.fileName, error);
				return;
			}
			// Reserve before any await so two intakes cannot both decide that
			// the same complete destination name is free. Staging starts
			// immediately; only delivery is serialized per complete name.
			this.reserve(record);
			const staging = collision ? this.stage(record) : undefined;
			await this.scheduleJob(record, staging);
		} catch (error) {
			this.reportIntakeError(path.basename(file), error);
		} finally {
			if (this.intakes.get(key) === intake) this.intakes.delete(key);
			pending.resolve();
		}
	}

	private destinationKey(destination: string): string {
		const normalized = path.resolve(destination);
		return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
	}

	private samePath(left: string, right: string): boolean {
		const a = path.resolve(left);
		const b = path.resolve(right);
		return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
	}

	private remember(record: PendingTransferJob): void {
		if (!record.identity) return;
		this.knownSources.set(record.id, {
			originalPath: path.resolve(record.originalPath),
			identity: record.identity,
			phase: phaseOf(record),
			sourceSize: record.sourceSize,
			sourceMtimeMs: record.sourceMtimeMs,
		});
	}

	private sourceSnapshot(file: string): { size: number; mtimeMs: number } | undefined {
		try {
			const stat = fs.lstatSync(file);
			return stat.isFile() ? { size: stat.size, mtimeMs: stat.mtimeMs } : undefined;
		} catch {
			return undefined;
		}
	}

	private sameDeliveredVersion(
		file: string,
		record: {
			phase?: TransferPhase;
			sourceSize?: number;
			sourceMtimeMs?: number;
		},
	): boolean {
		if (record.phase !== 'delete' || record.sourceSize === undefined) return true;
		const current = this.sourceSnapshot(file);
		if (!current) return true;
		if (current.size !== record.sourceSize) return false;
		return (
			record.sourceMtimeMs === undefined ||
			current.mtimeMs === record.sourceMtimeMs
		);
	}

	private hasChangedDeliveredVersion(file: string, identity: string): boolean {
		if (!identity) return false;
		const current = this.sourceSnapshot(file);
		if (!current) return false;
		const changed = (record: {
			originalPath: string;
			identity?: string;
			phase?: TransferPhase;
			sourceSize?: number;
			sourceMtimeMs?: number;
		}) =>
			record.phase === 'delete' &&
			record.identity === identity &&
			record.sourceSize !== undefined &&
			this.samePath(record.originalPath, file) &&
			(current.size !== record.sourceSize ||
				(record.sourceMtimeMs !== undefined &&
					current.mtimeMs !== record.sourceMtimeMs));
		for (const info of this.knownSources.values()) if (changed(info)) return true;
		try {
			for (const job of Object.values(readPendingJobs())) if (changed(job)) return true;
		} catch {
			// The normal intake path reports a blocked manifest.
		}
		return false;
	}

	private isKnownSource(file: string, identity: string): boolean {
		if (!identity) return false;
		for (const info of this.knownSources.values()) {
			if (
				info.identity === identity &&
				this.samePath(info.originalPath, file) &&
				this.sameDeliveredVersion(file, info)
			)
				return true;
		}
		try {
			const jobs = readPendingJobs();
			for (const job of Object.values(jobs)) {
				if (
					job.identity === identity &&
					this.samePath(job.originalPath, file) &&
					this.sameDeliveredVersion(file, job)
				)
					return true;
			}
		} catch {
			// A blocked/corrupt manifest is handled by the normal intake path.
		}
		return false;
	}

	private hasReservation(destinationKey: string): boolean {
		return (this.reservations.get(destinationKey)?.size || 0) > 0;
	}

	private reserve(record: PendingTransferJob): void {
		if (phaseOf(record) === 'delete') return;
		const key = this.destinationKey(record.destination);
		let ids = this.reservations.get(key);
		if (!ids) {
			ids = new Set();
			this.reservations.set(key, ids);
		}
		ids.add(record.id);
	}

	private release(record: PendingTransferJob): void {
		const key = this.destinationKey(record.destination);
		const ids = this.reservations.get(key);
		if (!ids) return;
		ids.delete(record.id);
		if (ids.size === 0) this.reservations.delete(key);
	}

	private scheduleJob(
		record: PendingTransferJob,
		readiness?: Promise<void>,
	): Promise<void> {
		if (phaseOf(record) === 'delete') return this.scheduleCleanup(record);
		const active = this.activeJobs.get(record.id);
		if (active) return active;
		const key = this.destinationKey(record.destination);
		const previous = this.chains.get(key);
		const task = (previous ? previous.catch(() => {}) : Promise.resolve())
			.then(() => readiness)
			.then(() => this.deliver(record));
		this.chains.set(key, task);
		const clearChain = () => {
			if (this.chains.get(key) === task) this.chains.delete(key);
		};
		void task.then(clearChain, clearChain);
		this.activeJobs.set(record.id, task);
		const clearJob = () => {
			if (this.activeJobs.get(record.id) === task) this.activeJobs.delete(record.id);
		};
		void task.then(clearJob, clearJob);
		return task;
	}

	private scheduleCleanup(record: PendingTransferJob): Promise<void> {
		const active = this.cleanupJobs.get(record.id);
		if (active) return active;
		const task = (async () => {
			while (this.running) {
				// Never delete based on a delete-only phase that is not durable:
				// a restart could otherwise replay the old copy phase.
				if (!this.persistRecord(record)) {
					if (!this.running) return;
					await this.wait();
					continue;
				}
				if (await this.tryDeleteOnce(record)) return;
				if (!this.running) return;
				await this.wait();
			}
		})();
		this.cleanupJobs.set(record.id, task);
		const clear = () => {
			if (this.cleanupJobs.get(record.id) === task) this.cleanupJobs.delete(record.id);
		};
		void task.then(clear, clear);
		return task;
	}

	private reportStatus(
		record: PendingTransferJob,
		key: string,
		message: string,
		force = false,
	): void {
		if (!this.running) return;
		const now = Date.now();
		let keys = this.statusStates.get(record.id);
		if (!keys) {
			keys = new Map();
			this.statusStates.set(record.id, keys);
		}
		// Throttle per key, not only against the previous key. Readiness checks
		// and EBUSY retries alternate; remembering only the last key would log
		// on every poll.
		const last = keys.get(key) || 0;
		if (!force && now - last < this.statusHeartbeatMs) return;
		keys.set(key, now);
		const text = message.includes(DIAGNOSTICS_REVISION)
			? message
			: `${message} ${diagnosticsMarker()}`;
		this.sendLog(text, 'pending', record.fileName, record.id);
	}

	private terminate(
		record: PendingTransferJob,
		message: string,
		state: ILogItem['state'] = 'error',
	): void {
		this.release(record);
		this.removeRecordQuietly(record.id);
		const text = message.includes(DIAGNOSTICS_REVISION)
			? message
			: `${message} ${diagnosticsMarker()}`;
		this.sendLog(text, state, record.fileName, record.id);
	}

	private missingOrReplacedMessage(
		target: string,
		error: unknown,
		what: 'source' | 'claimed',
	): string {
		const code = errorCode(error);
		if (code === 'EREPLACED')
			return what === 'claimed'
				? `Временный файл ${target} заменён новым файлом до отправки. Новый файл не изменён, задание снято.`
				: `Исходный файл ${target} заменён новым файлом до копирования. Новый файл не изменён, задание снято.`;
		if (code === 'ENOTFILE')
			return `Путь ${target} больше не является обычным файлом. Новый объект не изменён, задание снято.`;
		return `Файл ${target} больше не найден. Задание снято; новые файлы не изменены.`;
	}

	private startCopyHeartbeat(record: PendingTransferJob): () => void {
		const startedAt = Date.now();
		let stopped = false;
		const timer = setInterval(() => {
			if (stopped || !this.running) return;
			// Elapsed-only heartbeat: no extra stat of the destination. Native
			// CopyFile may preallocate the full size before content is complete,
			// and queued SMB probes can saturate libuv while the copy is stuck.
			this.reportStatus(
				record,
				'copy-progress',
				`Копирование выполняется: ${elapsedSeconds(startedAt)} с.`,
			);
		}, this.copyHeartbeatIntervalMs);
		if (typeof timer.unref === 'function') timer.unref();
		this.progressTimers.add(timer);
		return () => {
			if (stopped) return;
			stopped = true;
			clearInterval(timer);
			this.progressTimers.delete(timer);
		};
	}

	private async deliver(record: PendingTransferJob): Promise<void> {
		const phase = phaseOf(record);
		if (phase === 'stage') {
			await this.stage(record);
			if (phaseOf(record) === 'waiting' && this.running)
				await this.deliverClaimed(record);
		} else if (phase === 'waiting') {
			await this.deliverClaimed(record);
		} else if (phase === 'copy') {
			await this.deliverDirect(record);
		}
	}

	private async stage(record: PendingTransferJob): Promise<void> {
		if (!record.claimedPath) {
			await this.abandonDirect(record, new Error('Не задан временный путь передачи'));
			return;
		}
		const claimed = record.claimedPath;
		const startedAt = Date.now();
		let readinessAttempts = 0;
		let readinessStarted = false;
		let renameAttempts = 0;
		const reportReadinessWait = (reason: 'stability' | 'probe') => {
			readinessAttempts++;
			const elapsed = elapsedSeconds(startedAt);
			if (reason === 'stability')
				this.reportStatus(
					record,
					'stage-readiness-stability',
					`Ожидание готовности перед временным переименованием: размер или время изменения ещё меняются (попытка ${readinessAttempts}, ${elapsed} с).`,
				);
			else
				this.reportStatus(
					record,
					'stage-readiness-probe',
					`Проверка готовности перед временным переименованием: проверяю отсутствие активного писателя (попытка ${readinessAttempts}, ${elapsed} с).`,
				);
		};
		while (this.running) {
			const original = this.statusOf(record.originalPath);
			const claimedStatus = this.statusOf(claimed);
			if (claimedStatus === 'file') {
				record.phase = 'waiting';
				if (!record.identity) record.identity = fileIdentity(claimed);
				this.updateRecordQuietly(record);
				return;
			}
			if (original === 'missing') {
				this.terminate(
					record,
					`Файл ${record.originalPath} больше не найден до временного переименования. Задание снято; новые файлы не изменены.`,
				);
				return;
			}
			try {
				if (!readinessStarted) {
					readinessStarted = true;
					this.reportStatus(
						record,
						'stage-readiness-start',
						`Проверка готовности перед временным переименованием. ${diagnosticsMarker()}`,
						true,
					);
				}
				const ready = await this.waitForReadiness(
					record.originalPath,
					record.identity,
					reportReadinessWait,
				);
				if (!record.identity) record.identity = identityOfStat(ready);
			} catch (error) {
				if (!this.running) return;
				if (isMissingError(error) || errorCode(error) === 'EREPLACED') {
					this.terminate(
						record,
						this.missingOrReplacedMessage(record.originalPath, error, 'source'),
					);
					return;
				}
				if (isTransientFsError(error)) {
					readinessAttempts++;
					const code = errorCode(error) || 'unknown';
					this.reportStatus(
						record,
						`stage-readiness-retry:${code}`,
						`Ожидание готовности перед переименованием (попытка ${readinessAttempts}, ${elapsedSeconds(startedAt)} с): ${operationFailure('readiness', code, error)}.`,
					);
					await this.wait();
					continue;
				}
				await this.abandonDirect(record, error);
				return;
			}
			try {
				renameAttempts++;
				this.reportStatus(
					record,
					'stage-rename-start',
					`Переименовываю исходный файл во временный ${claimed} (попытка ${renameAttempts}).`,
					renameAttempts === 1,
				);
				await fs.promises.rename(record.originalPath, claimed);
				record.phase = 'waiting';
				record.identity = fileIdentity(claimed) || record.identity;
				this.updateRecordQuietly(record);
				return;
			} catch (error) {
				if (!this.running) return;
				if (isTransientFsError(error)) {
					const code = errorCode(error) || 'unknown';
					this.reportStatus(
						record,
						`stage-rename-retry:${code}`,
						`Повтор временного переименования (попытка ${renameAttempts}, ${elapsedSeconds(startedAt)} с): ${operationFailure('rename', code, error)}. Исходный файл сохранён.`,
					);
					await this.wait();
					continue;
				}
				if (isMissingError(error)) {
					this.terminate(
						record,
						`Файл ${record.originalPath} исчез во время временного переименования. Задание снято; новые файлы не изменены.`,
					);
					return;
				}
				await this.abandonDirect(record, error);
				return;
			}
		}
	}

	private async deliverDirect(record: PendingTransferJob): Promise<void> {
		const startedAt = Date.now();
		let readinessAttempts = 0;
		let readinessStarted = false;
		let readinessConfirmed = false;
		let copyAttempts = 0;
		const reportReadinessWait = (reason: 'stability' | 'probe') => {
			readinessAttempts++;
			const elapsed = elapsedSeconds(startedAt);
			if (reason === 'stability')
				this.reportStatus(
					record,
					'readiness-stability',
					`Ожидание готовности: размер или время изменения файла ещё меняются (попытка ${readinessAttempts}, ${elapsed} с).`,
				);
			else
				this.reportStatus(
					record,
					'readiness-probe',
					`Проверка готовности: проверяю отсутствие активного писателя (попытка ${readinessAttempts}, ${elapsed} с).`,
				);
		};
		while (this.running) {
			let before: fs.Stats;
			try {
				if (!readinessStarted) {
					readinessStarted = true;
					this.reportStatus(
						record,
						'readiness-start',
						`Проверка готовности файла. ${diagnosticsMarker()}`,
						true,
					);
				}
				before = await this.waitForReadiness(
					record.originalPath,
					record.identity,
					reportReadinessWait,
				);
			} catch (error) {
				if (!this.running) return;
				if (
					isMissingError(error) ||
					errorCode(error) === 'EREPLACED' ||
					errorCode(error) === 'ENOTFILE'
				) {
					this.terminate(
						record,
						this.missingOrReplacedMessage(record.originalPath, error, 'source'),
					);
					return;
				}
				if (isTransientFsError(error)) {
					readinessAttempts++;
					const code = errorCode(error) || 'unknown';
					this.reportStatus(
						record,
						`readiness-retry:${code}`,
						`Ожидание готовности (попытка ${readinessAttempts}, ${elapsedSeconds(startedAt)} с): ${operationFailure('readiness', code, error)}.`,
					);
					await this.wait();
					continue;
				}
				await this.abandonDirect(record, error);
				return;
			}
			if (!record.identity) {
				record.identity = identityOfStat(before);
				this.updateRecordQuietly(record);
			}
			this.reportStatus(
				record,
				'readiness-ready',
				'Готовность подтверждена. Начинаю копирование.',
				!readinessConfirmed,
			);
			readinessConfirmed = true;
			if (fs.existsSync(record.destination)) {
				// Another job or an external file owns the complete target name.
				this.reportStatus(
					record,
					'destination-occupied',
					`Имя назначения занято, ожидание: ${record.destination}.`,
					true,
				);
				await this.switchToStaged(record);
				return;
			}
			copyAttempts++;
			const copyStartedAt = Date.now();
			this.reportStatus(
				record,
				'copy-start',
				`Копирование в папку ${path.basename(path.dirname(record.destination))} начато (попытка ${copyAttempts}, ${before.size} байт).`,
				copyAttempts === 1,
			);
			const critical = fs.promises.copyFile(
				record.originalPath,
				record.destination,
				fs.constants.COPYFILE_EXCL,
			);
			this.activeCopies.add(critical);
			const stopProgress = this.startCopyHeartbeat(record);
			try {
				await critical;
			} catch (error) {
				stopProgress();
				if (!this.running) return;
				if (isTransientFsError(error) && !fs.existsSync(record.destination)) {
					const code = errorCode(error) || 'unknown';
					this.reportStatus(
						record,
						`copy-retry:${code}`,
						`Повтор копирования (попытка ${copyAttempts}, ${elapsedSeconds(copyStartedAt)} с): ${operationFailure('copyFile', code, error)}. Исходный файл сохранён.`,
					);
					await this.wait();
					continue;
				}
				if (fs.existsSync(record.destination) || errorCode(error) === 'EEXIST') {
					await this.switchToStaged(record);
					return;
				}
				await this.abandonDirect(record, error);
				return;
			} finally {
				stopProgress();
				this.activeCopies.delete(critical);
			}
			this.reportStatus(
				record,
				'copy-resolved',
				`Копирование завершено (попытка ${copyAttempts}, ${elapsedSeconds(copyStartedAt)} с). Проверяю исходный файл после копирования.`,
				true,
			);
			await this.afterDirectCopy(record, before);
			return;
		}
	}

	private async afterDirectCopy(record: PendingTransferJob, before: fs.Stats): Promise<void> {
		let after: fs.Stats;
		this.reportStatus(
			record,
			'postcopy-stat-start',
			'Копирование завершено. Читаю метаданные исходного файла после копирования.',
			true,
		);
		try {
			after = await fs.promises.stat(record.originalPath);
		} catch {
			// Copy already succeeded. A transient stat failure must not cause a
			// second copy; persist delivered state from the pre-copy snapshot
			// and verify the fingerprint again during cleanup.
			this.reportStatus(
				record,
				'postcopy-stat-failed',
				'Не удалось перечитать исходный файл после копирования; использую снимок до копирования.',
				true,
			);
			await this.completeDelivery(
				record,
				record.identity || identityOfStat(before),
				{ size: before.size, mtimeMs: before.mtimeMs },
			);
			return;
		}
		const afterIdentity = identityOfStat(after);
		this.reportStatus(record, 'postcopy-stat-resolved', 'Исходный файл проверен после копирования.', true);
		if (record.identity && afterIdentity !== record.identity) {
			// A replacement arrived after the copy completed. Keep the delivered
			// bytes and leave the new arrival for its own watcher event.
			this.release(record);
			this.removeRecordQuietly(record.id);
			this.sendLog(
				`Файл отправлен в папку ${path.basename(path.dirname(record.destination))}`,
				'pass',
				record.fileName,
				record.id,
			);
			return;
		}
		if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
			// The same file changed while being copied. Remove only the output
			// this operation created and leave the source for a fresh event.
			try {
				await this.unlinkQuietly(record.destination);
			} catch (error) {
				console.error('Не удалось удалить неполный файл назначения:', error);
			}
			this.release(record);
			this.removeRecordQuietly(record.id);
			this.sendLog(
				`Ошибка отправки: ${new Error(
					'Файл изменился при копировании. Исходный файл сохранён.',
				)}. Исходный файл сохранён.`,
				'error',
				record.fileName,
				record.id,
			);
			return;
		}
		await this.completeDelivery(record, afterIdentity, {
			size: after.size,
			mtimeMs: after.mtimeMs,
		});
	}

	private async deliverClaimed(record: PendingTransferJob): Promise<void> {
		const claimed = record.claimedPath!;
		const startedAt = Date.now();
		let readinessAttempts = 0;
		let readinessStarted = false;
		let readinessConfirmed = false;
		let copyAttempts = 0;
		const reportReadinessWait = (reason: 'stability' | 'probe') => {
			readinessAttempts++;
			const elapsed = elapsedSeconds(startedAt);
			if (reason === 'stability')
				this.reportStatus(
					record,
					'claimed-readiness-stability',
					`Ожидание готовности временного файла: размер или время изменения ещё меняются (попытка ${readinessAttempts}, ${elapsed} с).`,
				);
			else
				this.reportStatus(
					record,
					'claimed-readiness-probe',
					`Проверка готовности временного файла: проверяю отсутствие активного писателя (попытка ${readinessAttempts}, ${elapsed} с).`,
				);
		};
		while (this.running) {
			let before: fs.Stats;
			try {
				if (!readinessStarted) {
					readinessStarted = true;
					this.reportStatus(
						record,
						'claimed-readiness-start',
						`Проверка готовности временного файла. ${diagnosticsMarker()}`,
						true,
					);
				}
				// Legacy jobs can be claimed while the producer still holds the
				// file open across a SortTool restart. Probe the claimed path too.
				before = await this.waitForReadiness(
					claimed,
					record.identity,
					reportReadinessWait,
				);
			} catch (error) {
				if (!this.running) return;
				if (
					isMissingError(error) ||
					errorCode(error) === 'EREPLACED' ||
					errorCode(error) === 'ENOTFILE'
				) {
					this.terminate(
						record,
						this.missingOrReplacedMessage(claimed, error, 'claimed'),
					);
					return;
				}
				if (isTransientFsError(error)) {
					readinessAttempts++;
					const code = errorCode(error) || 'unknown';
					this.reportStatus(
						record,
						`claimed-readiness-retry:${code}`,
						`Ожидание готовности временного файла (попытка ${readinessAttempts}, ${elapsedSeconds(startedAt)} с): ${operationFailure('readiness', code, error)}.`,
					);
					await this.wait();
					continue;
				}
				if (isInfrastructureReadinessError(error)) {
					this.preserveUnverified(record, error);
					return;
				}
				await this.failClaimed(record, error);
				return;
			}
			this.reportStatus(
				record,
				'claimed-readiness-ready',
				'Готовность временного файла подтверждена. Начинаю копирование.',
				!readinessConfirmed,
			);
			readinessConfirmed = true;
			if (fs.existsSync(record.destination)) {
				this.reportStatus(
					record,
					'destination-occupied',
					`Имя назначения занято, ожидание: ${record.destination} (${elapsedSeconds(startedAt)} с).`,
				);
				await this.wait();
				continue;
			}
			copyAttempts++;
			const copyStartedAt = Date.now();
			this.reportStatus(
				record,
				'claimed-copy-start',
				`Копирование временного файла в папку ${path.basename(path.dirname(record.destination))} начато (попытка ${copyAttempts}, ${before.size} байт).`,
				copyAttempts === 1,
			);
			const critical = fs.promises.copyFile(
				claimed,
				record.destination,
				fs.constants.COPYFILE_EXCL,
			);
			this.activeCopies.add(critical);
			const stopProgress = this.startCopyHeartbeat(record);
			try {
				await critical;
			} catch (error) {
				stopProgress();
				if (!this.running) return;
				if (fs.existsSync(record.destination) || errorCode(error) === 'EEXIST') {
					this.reportStatus(
						record,
						'destination-occupied',
						`Имя назначения занято, ожидание: ${record.destination} (${elapsedSeconds(startedAt)} с).`,
					);
					await this.wait();
					continue;
				}
				if (isTransientFsError(error)) {
					const code = errorCode(error) || 'unknown';
					this.reportStatus(
						record,
						`claimed-copy-retry:${code}`,
						`Повтор копирования временного файла (попытка ${copyAttempts}, ${elapsedSeconds(copyStartedAt)} с): ${operationFailure('copyFile', code, error)}. Исходный файл сохранён.`,
					);
					await this.wait();
					continue;
				}
				await this.failClaimed(record, error);
				return;
			} finally {
				stopProgress();
				this.activeCopies.delete(critical);
			}
			this.reportStatus(
				record,
				'claimed-copy-resolved',
				`Копирование временного файла завершено (попытка ${copyAttempts}, ${elapsedSeconds(copyStartedAt)} с). Проверяю временный файл после копирования.`,
				true,
			);
			let after: fs.Stats;
			try {
				after = await fs.promises.stat(claimed);
			} catch {
				// The exclusive copy already succeeded. A transient post-copy
				// stat failure must not unlink the delivered output or restore
				// and copy the source again. Cleanup re-verifies the pre-copy
				// fingerprint before deleting the claimed file.
				this.reportStatus(
					record,
					'claimed-postcopy-stat-failed',
					'Не удалось перечитать временный файл после копирования; использую снимок до копирования.',
					true,
				);
				await this.completeDelivery(
					record,
					record.identity || identityOfStat(before),
					{ size: before.size, mtimeMs: before.mtimeMs },
				);
				return;
			}
			this.reportStatus(
				record,
				'claimed-postcopy-stat-resolved',
				'Временный файл проверен после копирования.',
				true,
			);
			if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
				try {
					await this.unlinkQuietly(record.destination);
				} catch (error) {
					console.error('Не удалось удалить неполный файл назначения:', error);
				}
				await this.failClaimed(
					record,
					new Error('Файл изменился при копировании. Исходный файл сохранён.'),
				);
				return;
			}
			await this.completeDelivery(record, identityOfStat(after), {
				size: after.size,
				mtimeMs: after.mtimeMs,
			});
			return;
		}
	}

	private async switchToStaged(record: PendingTransferJob): Promise<void> {
		if (!record.claimedPath) {
			record.claimedPath = path.join(
				path.dirname(record.originalPath),
				`.sorttool-${record.id}.pending`,
			);
		}
		record.phase = 'stage';
		this.updateRecordQuietly(record);
		await this.stage(record);
		if (phaseOf(record) === 'waiting' && this.running) await this.deliverClaimed(record);
	}

	private async completeDelivery(
		record: PendingTransferJob,
		identity: string | undefined,
		snapshot?: { size: number; mtimeMs: number },
	): Promise<void> {
		record.phase = 'delete';
		if (identity) record.identity = identity;
		if (snapshot) {
			record.sourceSize = snapshot.size;
			record.sourceMtimeMs = snapshot.mtimeMs;
		}
		this.remember(record);
		this.reportStatus(
			record,
			'persist-start',
			'Фиксирую завершение передачи в очереди.',
			true,
		);
		const persisted = this.persistRecord(record);
		this.reportStatus(
			record,
			persisted ? 'persist-end' : 'persist-failed',
			persisted
				? 'Состояние передачи зафиксировано.'
				: 'Не удалось сохранить состояние передачи; повторю очистку.',
			true,
		);
		this.release(record);
		this.sendLog(
			`Файл отправлен в папку ${path.basename(path.dirname(record.destination))}`,
			'pass',
			record.fileName,
			record.id,
		);
		if (!persisted) {
			if (this.running) this.scheduleCleanup(record);
			return;
		}
		if (await this.tryDeleteOnce(record)) return;
		if (this.running) this.scheduleCleanup(record);
	}

	private async tryDeleteOnce(record: PendingTransferJob): Promise<boolean> {
		const target = record.claimedPath || record.originalPath;
		let stat: fs.Stats;
		try {
			stat = await fs.promises.lstat(target);
		} catch (error) {
			if (isMissingError(error)) {
				this.removeRecordQuietly(record.id);
				return true;
			}
			return false;
		}
		if (record.identity && identityOfStat(stat) !== record.identity) {
			// A replacement/new arrival now owns this path. Never delete it.
			this.removeRecordQuietly(record.id);
			return true;
		}
		if (
			record.sourceSize !== undefined &&
			(stat.size !== record.sourceSize ||
				(record.sourceMtimeMs !== undefined && stat.mtimeMs !== record.sourceMtimeMs))
		) {
			// The same inode was rewritten in place after delivery. Leave the
			// new contents for a fresh transfer instead of deleting them.
			this.removeRecordQuietly(record.id);
			return true;
		}
		try {
			await fs.promises.unlink(target);
			this.removeRecordQuietly(record.id);
			return true;
		} catch (error) {
			if (isMissingError(error)) {
				this.removeRecordQuietly(record.id);
				return true;
			}
			return false;
		}
	}

	private async abandonDirect(record: PendingTransferJob, error: unknown): Promise<void> {
		this.release(record);
		this.removeRecordQuietly(record.id);
		this.sendLog(
			`Ошибка отправки: ${error}. Исходный файл сохранён.`,
			'error',
			record.fileName,
			record.id,
		);
	}

	private preserveUnverified(record: PendingTransferJob, error: unknown): void {
		// The probe could not confirm that the producer closed the claimed
		// file. Copying, renaming or deleting it now could capture or destroy
		// bytes still being written, so keep the .pending file and manifest.
		this.release(record);
		const claimed = record.claimedPath;
		const recovery =
			claimed && fs.existsSync(claimed) ? ` Файл для восстановления: ${claimed}` : '';
		this.sendLog(
			`Проверка готовности не выполнена: ${error}. Файл оставлен в очереди.${recovery}`,
			'error',
			record.fileName,
			record.id,
		);
	}

	private async failClaimed(record: PendingTransferJob, error: unknown): Promise<void> {
		const claimed = record.claimedPath!;
		let recovery = '';
		let restored = false;
		try {
			await fs.promises.copyFile(
				claimed,
				record.originalPath,
				fs.constants.COPYFILE_EXCL,
			);
			await this.unlinkQuietly(claimed);
			restored = true;
		} catch {
			if (fs.existsSync(claimed)) recovery = ` Файл для восстановления: ${claimed}`;
		}
		if (restored) this.removeRecordQuietly(record.id);
		else if (!fs.existsSync(claimed)) this.removeRecordQuietly(record.id);
		this.release(record);
		this.sendLog(
			`Ошибка отправки: ${error}. Исходный файл сохранён.${recovery}`,
			'error',
			record.fileName,
			record.id,
		);
	}

	private statusOf(file: string): FileStatus {
		try {
			return fs.lstatSync(file).isFile() ? 'file' : 'other';
		} catch (error) {
			return isMissingError(error) ? 'missing' : 'unavailable';
		}
	}

	private createProbeToken(): ProbeToken {
		let rejectCancelled!: (error: Error) => void;
		const promise = new Promise<void>((_resolve, reject) => {
			rejectCancelled = reject;
		});
		promise.catch(() => {});
		const listeners = new Set<() => void>();
		const token: ProbeToken = {
			cancelled: false,
			promise,
			onCancel(listener) {
				if (token.cancelled) {
					listener();
					return () => {};
				}
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			cancel() {
				if (token.cancelled) return;
				token.cancelled = true;
				for (const listener of Array.from(listeners)) listener();
				listeners.clear();
				rejectCancelled(new ReadinessCancelledError('Проверка отменена'));
			},
		};
		return token;
	}

	private async runProbe(file: string): Promise<void> {
		if (!this.readinessProbe) return;
		const token = this.createProbeToken();
		this.probeTokens.add(token);
		try {
			await Promise.race([this.readinessProbe(file, token), token.promise]);
		} finally {
			this.probeTokens.delete(token);
		}
	}

	private async waitForReadiness(
		file: string,
		expectedIdentity?: string,
		onWait?: (reason: 'stability' | 'probe') => void,
	): Promise<fs.Stats> {
		let previous: { size: number; mtimeMs: number; at: number } | undefined;
		while (this.running) {
			const stat = await fs.promises.lstat(file);
			if (!stat.isFile())
				throw Object.assign(new Error('Исходный файл был заменён'), {
					code: 'ENOTFILE',
				});
			const identity = identityOfStat(stat);
			if (expectedIdentity && identity !== expectedIdentity)
				throw Object.assign(new Error('Исходный файл был заменён'), {
					code: 'EREPLACED',
				});
			const changed =
				!previous ||
				previous.size !== stat.size ||
				previous.mtimeMs !== stat.mtimeMs;
			if (changed) {
				previous = { size: stat.size, mtimeMs: stat.mtimeMs, at: Date.now() };
				if (this.readinessStabilityMs > 0) {
					onWait?.('stability');
					await this.wait();
					continue;
				}
			} else if (Date.now() - previous!.at < this.readinessStabilityMs) {
				onWait?.('stability');
				await this.wait();
				continue;
			}
			if (this.readinessProbe) {
				onWait?.('probe');
				await this.runProbe(file);
				if (!this.running)
					throw new ReadinessCancelledError('Проверка отменена');
				const verified = await fs.promises.lstat(file);
				if (!verified.isFile())
					throw Object.assign(new Error('Исходный файл был заменён'), {
						code: 'ENOTFILE',
					});
				if (
					expectedIdentity &&
					identityOfStat(verified) !== expectedIdentity
				)
					throw Object.assign(new Error('Исходный файл был заменён'), {
						code: 'EREPLACED',
					});
				if (
					verified.size !== stat.size ||
					verified.mtimeMs !== stat.mtimeMs
				) {
					previous = {
						size: verified.size,
						mtimeMs: verified.mtimeMs,
						at: Date.now(),
					};
					onWait?.('stability');
					await this.wait();
					continue;
				}
				return verified;
			}
			return stat;
		}
		throw new ReadinessCancelledError('Проверка отменена');
	}

	private wait(): Promise<void> {
		if (!this.running) return Promise.resolve();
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
			// Stop may have flipped running between the check above and waiter
			// registration. Rechecking here prevents a missed wake-up.
			if (!this.running) wake();
		});
	}

	private addRecord(record: PendingTransferJob): void {
		const jobs = readPendingJobs();
		jobs[record.id] = record;
		writePendingJobs(jobs);
		this.remember(record);
	}

	private persistRecord(record: PendingTransferJob): boolean {
		try {
			const jobs = readPendingJobs();
			jobs[record.id] = record;
			writePendingJobs(jobs);
			this.remember(record);
			return true;
		} catch (error) {
			console.error('Не удалось обновить очередь передачи:', error);
			return false;
		}
	}

	private updateRecordQuietly(record: PendingTransferJob): void {
		try {
			const jobs = readPendingJobs();
			if (!jobs[record.id]) return;
			jobs[record.id] = record;
			writePendingJobs(jobs);
			this.remember(record);
		} catch (error) {
			console.error('Не удалось обновить очередь передачи:', error);
		}
	}

	private removeRecord(id: string): void {
		const jobs = readPendingJobs();
		delete jobs[id];
		writePendingJobs(jobs);
		this.knownSources.delete(id);
		this.statusStates.delete(id);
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
			if (!isMissingError(error)) throw error;
		}
	}
}
