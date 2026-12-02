import type { PendingTransferJob } from '../../../src/types/types';
import { readPendingJobs, writePendingJobs } from './manifest';

export interface SourceMemory {
	remember(record: PendingTransferJob): void;
	forget(id: string): void;
}

export interface StatusMemory {
	forget(id: string): void;
}

export interface RecordMemory {
	sources: SourceMemory;
	statuses: StatusMemory;
}

export class PendingRecordStore {
	constructor(private readonly memory: RecordMemory) {}

	add(record: PendingTransferJob): void {
		const jobs = readPendingJobs();
		jobs[record.id] = record;
		writePendingJobs(jobs);
		this.memory.sources.remember(record);
	}

	persist(record: PendingTransferJob): boolean {
		try {
			const jobs = readPendingJobs();
			jobs[record.id] = record;
			writePendingJobs(jobs);
			this.memory.sources.remember(record);
			return true;
		} catch (error) {
			console.error('Не удалось обновить очередь передачи:', error);
			return false;
		}
	}

	update(record: PendingTransferJob): void {
		try {
			const jobs = readPendingJobs();
			if (!jobs[record.id]) return;
			jobs[record.id] = record;
			writePendingJobs(jobs);
			this.memory.sources.remember(record);
		} catch (error) {
			console.error('Не удалось обновить очередь передачи:', error);
		}
	}

	remove(id: string): void {
		const jobs = readPendingJobs();
		delete jobs[id];
		writePendingJobs(jobs);
		this.memory.sources.forget(id);
		this.memory.statuses.forget(id);
	}

	removeQuietly(id: string): void {
		try {
			this.remove(id);
		} catch (error) {
			console.error('Не удалось обновить очередь передачи:', error);
		}
	}
}
