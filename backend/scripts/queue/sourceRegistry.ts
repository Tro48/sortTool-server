import fs from 'fs';
import path from 'path';
import type { PendingTransferJob } from '../../../src/types/types';
import { readPendingJobs } from './manifest';
import { phaseOf, type TransferPhase } from './model';
import { samePath } from './paths';

interface KnownSource {
	originalPath: string;
	identity: string;
	phase: TransferPhase;
	sourceSize?: number;
	sourceMtimeMs?: number;
}

interface DeliveredVersion {
	phase?: TransferPhase;
	sourceSize?: number;
	sourceMtimeMs?: number;
}

export class SourceRegistry {
	private readonly knownSources = new Map<string, KnownSource>();

	remember(record: PendingTransferJob): void {
		if (!record.identity) return;
		this.knownSources.set(record.id, {
			originalPath: path.resolve(record.originalPath),
			identity: record.identity,
			phase: phaseOf(record),
			sourceSize: record.sourceSize,
			sourceMtimeMs: record.sourceMtimeMs,
		});
	}

	forget(id: string): void {
		this.knownSources.delete(id);
	}

	private sourceSnapshot(
		file: string,
	): { size: number; mtimeMs: number } | undefined {
		try {
			const stat = fs.lstatSync(file);
			return stat.isFile() ? { size: stat.size, mtimeMs: stat.mtimeMs } : undefined;
		} catch {
			return undefined;
		}
	}

	private sameDeliveredVersion(file: string, record: DeliveredVersion): boolean {
		if (record.phase !== 'delete' || record.sourceSize === undefined) return true;
		const current = this.sourceSnapshot(file);
		if (!current) return true;
		if (current.size !== record.sourceSize) return false;
		return (
			record.sourceMtimeMs === undefined ||
			current.mtimeMs === record.sourceMtimeMs
		);
	}

	hasChangedDeliveredVersion(file: string, identity: string): boolean {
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
			samePath(record.originalPath, file) &&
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

	isKnownSource(file: string, identity: string): boolean {
		if (!identity) return false;
		for (const info of this.knownSources.values()) {
			if (
				info.identity === identity &&
				samePath(info.originalPath, file) &&
				this.sameDeliveredVersion(file, info)
			)
				return true;
		}
		try {
			const jobs = readPendingJobs();
			for (const job of Object.values(jobs)) {
				if (
					job.identity === identity &&
					samePath(job.originalPath, file) &&
					this.sameDeliveredVersion(file, job)
				)
					return true;
			}
		} catch {
			// A blocked/corrupt manifest is handled by the normal intake path.
		}
		return false;
	}
}
