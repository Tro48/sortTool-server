import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { PendingTransferJob } from '../../../src/types/types';
import { atomicWriteJson, isRecord, jobsDir } from '../storage';
import { PHASES } from './model';

export interface LoadedManifest {
	jobs: Record<string, PendingTransferJob>;
	changed: boolean;
	blocked: boolean;
}

export function validatePendingJob(value: unknown): value is PendingTransferJob {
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

export function loadPendingJobs(): LoadedManifest {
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

export function writePendingJobs(jobs: Record<string, PendingTransferJob>): void {
	atomicWriteJson(jobsDir, jobs);
}
