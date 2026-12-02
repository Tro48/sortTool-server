import type { PendingTransferJob } from '../../../src/types/types';
import { phaseOf } from './model';
import { destinationKey } from './paths';

export interface SchedulerDependencies {
	deliver(record: PendingTransferJob): Promise<void>;
	scheduleCleanup(record: PendingTransferJob): Promise<void>;
}

export class JobScheduler {
	private readonly chains = new Map<string, Promise<void>>();
	private readonly activeJobs = new Map<string, Promise<void>>();

	constructor(private readonly deps: SchedulerDependencies) {}

	scheduleJob(
		record: PendingTransferJob,
		readiness?: Promise<void>,
	): Promise<void> {
		if (phaseOf(record) === 'delete') return this.deps.scheduleCleanup(record);
		const active = this.activeJobs.get(record.id);
		if (active) return active;
		const key = destinationKey(record.destination);
		const previous = this.chains.get(key);
		const task = (previous ? previous.catch(() => {}) : Promise.resolve())
			.then(() => readiness)
			.then(() => this.deps.deliver(record));
		this.chains.set(key, task);
		const clearChain = () => {
			if (this.chains.get(key) === task) this.chains.delete(key);
		};
		void task.then(clearChain, clearChain);
		this.activeJobs.set(record.id, task);
		const clearJob = () => {
			if (this.activeJobs.get(record.id) === task)
				this.activeJobs.delete(record.id);
		};
		void task.then(clearJob, clearJob);
		return task;
	}

	snapshotChains(): Promise<void>[] {
		return Array.from(this.chains.values());
	}

	snapshotActiveJobs(): Promise<void>[] {
		return Array.from(this.activeJobs.values());
	}

	clear(): void {
		this.chains.clear();
		this.activeJobs.clear();
	}
}
