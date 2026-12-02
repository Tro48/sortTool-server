import fs from 'fs';
import type { PendingTransferJob } from '../../../src/types/types';
import { QueueCancellation } from './cancellation';
import { identityOfStat, isMissingError } from './model';
import { PendingRecordStore } from './recordStore';

export class DeliveredCleanup {
	private readonly cleanupJobs = new Map<string, Promise<void>>();

	constructor(
		private readonly cancellation: QueueCancellation,
		private readonly records: PendingRecordStore,
	) {}

	schedule(record: PendingTransferJob): Promise<void> {
		const active = this.cleanupJobs.get(record.id);
		if (active) return active;
		const task = (async () => {
			while (this.cancellation.isRunning) {
				// Never delete based on a delete-only phase that is not durable:
				// a restart could otherwise replay the old copy phase.
				if (!this.records.persist(record)) {
					if (!this.cancellation.isRunning) return;
					await this.cancellation.wait();
					continue;
				}
				if (await this.tryDeleteOnce(record)) return;
				if (!this.cancellation.isRunning) return;
				await this.cancellation.wait();
			}
		})();
		this.cleanupJobs.set(record.id, task);
		const clear = () => {
			if (this.cleanupJobs.get(record.id) === task)
				this.cleanupJobs.delete(record.id);
		};
		void task.then(clear, clear);
		return task;
	}

	async tryDeleteOnce(record: PendingTransferJob): Promise<boolean> {
		const target = record.claimedPath || record.originalPath;
		let stat: fs.Stats;
		try {
			stat = await fs.promises.lstat(target);
		} catch (error) {
			if (isMissingError(error)) {
				this.records.removeQuietly(record.id);
				return true;
			}
			return false;
		}
		if (record.identity && identityOfStat(stat) !== record.identity) {
			// A replacement/new arrival now owns this path. Never delete it.
			this.records.removeQuietly(record.id);
			return true;
		}
		if (
			record.sourceSize !== undefined &&
			(stat.size !== record.sourceSize ||
				(record.sourceMtimeMs !== undefined && stat.mtimeMs !== record.sourceMtimeMs))
		) {
			// The same inode was rewritten in place after delivery. Leave the
			// new contents for a fresh transfer instead of deleting them.
			this.records.removeQuietly(record.id);
			return true;
		}
		try {
			await fs.promises.unlink(target);
			this.records.removeQuietly(record.id);
			return true;
		} catch (error) {
			if (isMissingError(error)) {
				this.records.removeQuietly(record.id);
				return true;
			}
			return false;
		}
	}

	snapshot(): Promise<void>[] {
		return Array.from(this.cleanupJobs.values());
	}

	clear(): void {
		this.cleanupJobs.clear();
	}
}
