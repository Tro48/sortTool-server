import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { PendingTransferJob } from '../../../src/types/types';
import type { QueueCancellation } from './cancellation';
import type { LogTransfer, PrepareTransfer, PreparedTransfer } from './contracts';
import { diagnosticsMarker } from './diagnostics';
import { fileIdentity, isTransientFsError } from './model';
import { destinationKey } from './paths';
import type { DestinationReservations } from './reservations';
import type { PendingRecordStore } from './recordStore';
import type { JobScheduler } from './scheduler';
import type { SourceRegistry } from './sourceRegistry';

interface Intake {
	promise: Promise<void>;
	identity: string;
	superseded: boolean;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

export interface IntakeDependencies {
	cancellation: QueueCancellation;
	prepare: PrepareTransfer;
	sendLog: LogTransfer;
	sources: SourceRegistry;
	reservations: DestinationReservations;
	records: PendingRecordStore;
	scheduler: JobScheduler;
	stage(record: PendingTransferJob): Promise<void>;
	start(): void;
}

export class TransferIntake {
	private readonly intakes = new Map<string, Intake>();

	constructor(private readonly deps: IntakeDependencies) {}

	enqueue(file: string): Promise<void> {
		const { cancellation, sources } = this.deps;
		const key = path.resolve(file);
		const identity = fileIdentity(file);
		const existing = this.intakes.get(key);
		const changedDelivered = sources.hasChangedDeliveredVersion(file, identity);
		if (
			existing &&
			!changedDelivered &&
			(!identity || !existing.identity || identity === existing.identity)
		)
			return existing.promise;
		if (existing) existing.superseded = true;
		if (!cancellation.isRunning) this.deps.start();
		if (!cancellation.isRunning) return Promise.resolve();
		// A delayed watcher event or the initial directory scan after restart
		// can report a source whose job has already been delivered and is only
		// waiting for source cleanup. Never turn that into a second print job.
		if (sources.isKnownSource(file, identity)) return Promise.resolve();
		const pending = deferred();
		const intake: Intake = {
			promise: pending.promise,
			identity,
			superseded: false,
		};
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
		const { cancellation, reservations, records, scheduler } = this.deps;
		try {
			let prepared: PreparedTransfer | null = null;
			while (cancellation.isRunning) {
				try {
					prepared = await this.deps.prepare(file);
					break;
				} catch (error) {
					if (!cancellation.isRunning) return;
					if (!isTransientFsError(error)) throw error;
					await cancellation.wait();
				}
			}
			if (!prepared || !cancellation.isRunning) return;
			if (intake.superseded) return;
			const currentIdentity = fileIdentity(file);
			if (intake.identity && currentIdentity && currentIdentity !== intake.identity) {
				this.restartIntake(key, file, intake);
				return;
			}
			const id = crypto.randomBytes(8).toString('hex');
			const destinationKeyForRecord = destinationKey(prepared.destination);
			const collision =
				reservations.has(destinationKeyForRecord) ||
				fs.existsSync(prepared.destination);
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
				records.add(record);
			} catch (error) {
				this.reportIntakeError(prepared.fileName, error);
				return;
			}
			try {
				const message = collision
					? `Передача файла. Имя назначения занято, ожидание: ${prepared.destination}. ${diagnosticsMarker()}`
					: `Передача файла. ${diagnosticsMarker()}`;
				if (!this.deps.sendLog(message, 'pending', prepared.fileName, id))
					throw new Error('Не удалось сохранить журнал перед передачей файла');
			} catch (error) {
				records.removeQuietly(id);
				this.reportIntakeError(prepared.fileName, error);
				return;
			}
			// Reserve before any await so two intakes cannot both decide that
			// the same complete destination name is free. Staging starts
			// immediately; only delivery is serialized per complete name.
			reservations.reserve(record);
			const staging = collision ? this.deps.stage(record) : undefined;
			await scheduler.scheduleJob(record, staging);
		} catch (error) {
			this.reportIntakeError(path.basename(file), error);
		} finally {
			if (this.intakes.get(key) === intake) this.intakes.delete(key);
			pending.resolve();
		}
	}

	private reportIntakeError(fileName: string, error: unknown): void {
		this.deps.sendLog(
			`Ошибка отправки: ${error}. Исходный файл сохранён.`,
			'error',
			fileName,
		);
	}

	clear(): void {
		this.intakes.clear();
	}

	snapshot(): Promise<void>[] {
		return Array.from(this.intakes.values()).map((intake) => intake.promise);
	}
}
