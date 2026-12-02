import type { ILogItem, PendingTransferJob } from '../../../src/types/types';
import type { LogTransfer } from './contracts';
import { withDiagnostics } from './diagnostics';
import { loadPendingJobs, writePendingJobs } from './manifest';
import { fileIdentity, phaseOf, type FileStatus } from './model';

export interface RecoveryDependencies {
	statusOf(file: string): FileStatus;
	reserve(record: PendingTransferJob): void;
	remember(record: PendingTransferJob): void;
	stage(record: PendingTransferJob): Promise<void>;
	scheduleJob(
		record: PendingTransferJob,
		readiness?: Promise<void>,
	): Promise<void>;
	forgetStatus(id: string): void;
	sendLog: LogTransfer;
}

export class QueueRecovery {
	constructor(private readonly deps: RecoveryDependencies) {}

	run(): void {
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
				const claimed = job.claimedPath ? this.deps.statusOf(job.claimedPath) : 'missing';
				if (claimed === 'file') {
					job.phase = 'waiting';
					changed = true;
					if (!job.identity) {
						job.identity = fileIdentity(job.claimedPath!);
						changed = true;
					}
				} else {
					const original = this.deps.statusOf(job.originalPath);
					if (original === 'missing') {
						remove = true;
						removalMessage = `Файл ${job.originalPath} не найден при восстановлении задания. Задание снято; новые файлы не изменены.`;
					} else if (original !== 'file')
						console.error(
							`Задание ${id} временно недоступно, запись сохранена: ${job.originalPath}`,
						);
				}
			} else if (phase === 'waiting') {
				const status = job.claimedPath ? this.deps.statusOf(job.claimedPath) : 'missing';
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
				const status = this.deps.statusOf(job.originalPath);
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
				const status = this.deps.statusOf(target);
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
				this.deps.forgetStatus(id);
				removals.push({
					fileName: job.fileName,
					id,
					message: removalMessage,
					state: phase === 'delete' ? 'pass' : 'error',
				});
				continue;
			}
			this.deps.reserve(job);
			this.deps.remember(job);
			const staging = phaseOf(job) === 'stage' ? this.deps.stage(job) : undefined;
			this.deps.scheduleJob(job, staging);
		}
		if (changed) {
			try {
				writePendingJobs(jobs);
			} catch (error) {
				console.error('Не удалось сохранить очищенную очередь передачи:', error);
			}
		}
		for (const removal of removals) {
			this.deps.sendLog(
				withDiagnostics(removal.message),
				removal.state,
				removal.fileName,
				removal.id,
			);
		}
	}
}
