import type { PendingTransferJob } from '../../src/types/types';
import { createDefaultReadinessProbe } from './readiness';
import { QueueCancellation } from './queue/cancellation';
import { DeliveredCleanup } from './queue/cleanup';
import { DeliveryCompletion } from './queue/completion';
import { CopyTracker } from './queue/copyTracker';
import {
	DEFAULT_COPY_HEARTBEAT_INTERVAL_MS,
	DEFAULT_STATUS_HEARTBEAT_MS,
	StatusReporter,
} from './queue/diagnostics';
import type { TransferQueueOptions } from './queue/contracts';
import { DirectTransfer } from './queue/directTransfer';
import { ClaimedTransfer } from './queue/claimedTransfer';
import { TransferIntake } from './queue/intake';
import { phaseOf, statusOf } from './queue/model';
import { DeliveryOutcomes } from './queue/outcomes';
import { ReadinessGate } from './queue/readinessGate';
import { PendingRecordStore } from './queue/recordStore';
import { QueueRecovery } from './queue/recovery';
import { DestinationReservations } from './queue/reservations';
import { JobScheduler } from './queue/scheduler';
import { SourceRegistry } from './queue/sourceRegistry';
import { StagedTransfer } from './queue/stagedTransfer';

export type {
	LogTransfer,
	PrepareTransfer,
	PreparedTransfer,
	TransferQueueOptions,
} from './queue/contracts';
export { DIAGNOSTICS_REVISION } from './queue/diagnostics';
export { readPendingJobs } from './queue/manifest';
export { isTransientFsError } from './queue/model';

export class TransferQueue {
	private readonly cancellation: QueueCancellation;
	private readonly status: StatusReporter;
	private readonly readiness: ReadinessGate;
	private readonly reservations: DestinationReservations;
	private readonly sources: SourceRegistry;
	private readonly records: PendingRecordStore;
	private readonly copies: CopyTracker;
	private readonly cleanup: DeliveredCleanup;
	private readonly outcomes: DeliveryOutcomes;
	private readonly completion: DeliveryCompletion;
	private readonly claimed: ClaimedTransfer;
	private readonly staged: StagedTransfer;
	private readonly direct: DirectTransfer;
	private readonly scheduler: JobScheduler;
	private readonly intake: TransferIntake;
	private readonly recovery: QueueRecovery;

	constructor(options: TransferQueueOptions) {
		const pollInterval =
			options.pollInterval && options.pollInterval > 0 ? options.pollInterval : 500;
		const readinessProbe =
			options.readinessProbe === undefined
				? createDefaultReadinessProbe()
				: options.readinessProbe;
		const defaultStability =
			readinessProbe && process.platform === 'win32' ? 1000 : 0;
		const readinessStabilityMs =
			options.readinessStabilityMs !== undefined && options.readinessStabilityMs >= 0
				? options.readinessStabilityMs
				: defaultStability;
		const statusHeartbeatMs =
			options.statusHeartbeatMs && options.statusHeartbeatMs > 0
				? options.statusHeartbeatMs
				: DEFAULT_STATUS_HEARTBEAT_MS;
		const copyHeartbeatIntervalMs =
			options.copyHeartbeatIntervalMs && options.copyHeartbeatIntervalMs > 0
				? options.copyHeartbeatIntervalMs
				: DEFAULT_COPY_HEARTBEAT_INTERVAL_MS;

		this.cancellation = new QueueCancellation(pollInterval);
		this.status = new StatusReporter(
			options.sendLog,
			() => this.cancellation.isRunning,
			statusHeartbeatMs,
			copyHeartbeatIntervalMs,
		);
		this.readiness = new ReadinessGate(
			readinessProbe,
			readinessStabilityMs,
			this.cancellation,
		);
		this.reservations = new DestinationReservations();
		this.sources = new SourceRegistry();
		this.records = new PendingRecordStore({
			sources: this.sources,
			statuses: this.status,
		});
		this.copies = new CopyTracker();
		this.cleanup = new DeliveredCleanup(this.cancellation, this.records);
		this.outcomes = new DeliveryOutcomes({
			release: (record) => this.reservations.release(record),
			removeRecordQuietly: (id) => this.records.removeQuietly(id),
			sendLog: options.sendLog,
		});
		this.completion = new DeliveryCompletion({
			status: this.status,
			records: this.records,
			sources: this.sources,
			release: (record) => this.reservations.release(record),
			sendLog: options.sendLog,
			tryDeleteOnce: (record) => this.cleanup.tryDeleteOnce(record),
			scheduleCleanup: (record) => {
				void this.cleanup.schedule(record);
			},
			isRunning: () => this.cancellation.isRunning,
		});
		this.claimed = new ClaimedTransfer({
			cancellation: this.cancellation,
			status: this.status,
			readiness: this.readiness,
			outcomes: this.outcomes,
			completion: this.completion,
			copies: this.copies,
		});
		this.staged = new StagedTransfer({
			cancellation: this.cancellation,
			status: this.status,
			readiness: this.readiness,
			records: this.records,
			outcomes: this.outcomes,
			deliverClaimed: (record) => this.claimed.deliverClaimed(record),
		});
		this.direct = new DirectTransfer({
			cancellation: this.cancellation,
			status: this.status,
			readiness: this.readiness,
			records: this.records,
			outcomes: this.outcomes,
			completion: this.completion,
			copies: this.copies,
			release: (record) => this.reservations.release(record),
			switchToStaged: (record) => this.staged.switchToStaged(record),
			sendLog: options.sendLog,
		});
		this.scheduler = new JobScheduler({
			deliver: (record) => this.deliver(record),
			scheduleCleanup: (record) => this.cleanup.schedule(record),
		});
		this.intake = new TransferIntake({
			cancellation: this.cancellation,
			prepare: options.prepare,
			sendLog: options.sendLog,
			sources: this.sources,
			reservations: this.reservations,
			records: this.records,
			scheduler: this.scheduler,
			stage: (record) => this.staged.stage(record),
			start: () => this.start(),
		});
		this.recovery = new QueueRecovery({
			statusOf: (file) => statusOf(file),
			reserve: (record) => this.reservations.reserve(record),
			remember: (record) => this.sources.remember(record),
			stage: (record) => this.staged.stage(record),
			scheduleJob: (record, readiness) =>
				this.scheduler.scheduleJob(record, readiness),
			forgetStatus: (id) => this.status.forget(id),
			sendLog: options.sendLog,
		});
	}

	get isRunning(): boolean {
		return this.cancellation.isRunning;
	}

	start(): void {
		if (this.cancellation.isRunning) return;
		this.cancellation.start();
		this.recovery.run();
	}

	async stop(): Promise<void> {
		this.cancellation.markStopped();
		this.status.stopTimers();
		this.readiness.cancelAll();
		this.cancellation.wakeAll();
		const tasks = this.scheduler.snapshotChains();
		const copies = this.copies.snapshot();
		const intakes = this.intake.snapshot();
		const jobs = this.scheduler.snapshotActiveJobs();
		const cleanups = this.cleanup.snapshot();
		await Promise.all(tasks.map((task) => task.catch(() => {})));
		await Promise.all(copies.map((copy) => copy.catch(() => {})));
		await Promise.all(intakes.map((intake) => intake.catch(() => {})));
		await Promise.all(jobs.map((job) => job.catch(() => {})));
		await Promise.all(cleanups.map((job) => job.catch(() => {})));
		this.scheduler.clear();
		this.intake.clear();
		this.cleanup.clear();
		this.reservations.clear();
		this.status.clear();
	}

	async drainActiveCopies(): Promise<void> {
		await this.copies.drain();
	}

	enqueue(file: string): Promise<void> {
		return this.intake.enqueue(file);
	}

	private async deliver(record: PendingTransferJob): Promise<void> {
		const phase = phaseOf(record);
		if (phase === 'stage') {
			await this.staged.stage(record);
			if (phaseOf(record) === 'waiting' && this.cancellation.isRunning)
				await this.claimed.deliverClaimed(record);
		} else if (phase === 'waiting') {
			await this.claimed.deliverClaimed(record);
		} else if (phase === 'copy') {
			await this.direct.deliverDirect(record);
		}
	}
}
