import fs from 'fs';
import path from 'path';
import type { PendingTransferJob } from '../../../src/types/types';
import type { QueueCancellation } from './cancellation';
import { diagnosticsMarker, elapsedSeconds, type StatusReporter } from './diagnostics';
import {
	errorCode,
	fileIdentity,
	identityOfStat,
	isMissingError,
	isTransientFsError,
	missingOrReplacedMessage,
	operationFailure,
	phaseOf,
	statusOf,
} from './model';
import type { DeliveryOutcomes } from './outcomes';
import type { ReadinessGate } from './readinessGate';
import type { PendingRecordStore } from './recordStore';

export interface StagedTransferDependencies {
	cancellation: QueueCancellation;
	status: StatusReporter;
	readiness: ReadinessGate;
	records: PendingRecordStore;
	outcomes: DeliveryOutcomes;
	deliverClaimed(record: PendingTransferJob): Promise<void>;
}

export class StagedTransfer {
	constructor(private readonly deps: StagedTransferDependencies) {}

	async stage(record: PendingTransferJob): Promise<void> {
		const { cancellation, status } = this.deps;
		if (!record.claimedPath) {
			await this.deps.outcomes.abandonDirect(
				record,
				new Error('Не задан временный путь передачи'),
			);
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
				status.report(
					record,
					'stage-readiness-stability',
					`Ожидание готовности перед временным переименованием: размер или время изменения ещё меняются (попытка ${readinessAttempts}, ${elapsed} с).`,
				);
			else
				status.report(
					record,
					'stage-readiness-probe',
					`Проверка готовности перед временным переименованием: проверяю отсутствие активного писателя (попытка ${readinessAttempts}, ${elapsed} с).`,
				);
		};
		while (cancellation.isRunning) {
			const original = statusOf(record.originalPath);
			const claimedStatus = statusOf(claimed);
			if (claimedStatus === 'file') {
				record.phase = 'waiting';
				if (!record.identity) record.identity = fileIdentity(claimed);
				this.deps.records.update(record);
				return;
			}
			if (original === 'missing') {
				this.deps.outcomes.terminate(
					record,
					`Файл ${record.originalPath} больше не найден до временного переименования. Задание снято; новые файлы не изменены.`,
				);
				return;
			}
			try {
				if (!readinessStarted) {
					readinessStarted = true;
					status.report(
						record,
						'stage-readiness-start',
						`Проверка готовности перед временным переименованием. ${diagnosticsMarker()}`,
						true,
					);
				}
				const ready = await this.deps.readiness.waitForReadiness(
					record.originalPath,
					record.identity,
					reportReadinessWait,
				);
				if (!record.identity) record.identity = identityOfStat(ready);
			} catch (error) {
				if (!cancellation.isRunning) return;
				if (isMissingError(error) || errorCode(error) === 'EREPLACED') {
					this.deps.outcomes.terminate(
						record,
						missingOrReplacedMessage(record.originalPath, error, 'source'),
					);
					return;
				}
				if (isTransientFsError(error)) {
					readinessAttempts++;
					const code = errorCode(error) || 'unknown';
					status.report(
						record,
						`stage-readiness-retry:${code}`,
						`Ожидание готовности перед переименованием (попытка ${readinessAttempts}, ${elapsedSeconds(startedAt)} с): ${operationFailure('readiness', code, error)}.`,
					);
					await cancellation.wait();
					continue;
				}
				await this.deps.outcomes.abandonDirect(record, error);
				return;
			}
			try {
				renameAttempts++;
				status.report(
					record,
					'stage-rename-start',
					`Переименовываю исходный файл во временный ${claimed} (попытка ${renameAttempts}).`,
					renameAttempts === 1,
				);
				await fs.promises.rename(record.originalPath, claimed);
				record.phase = 'waiting';
				record.identity = fileIdentity(claimed) || record.identity;
				this.deps.records.update(record);
				return;
			} catch (error) {
				if (!cancellation.isRunning) return;
				if (isTransientFsError(error)) {
					const code = errorCode(error) || 'unknown';
					status.report(
						record,
						`stage-rename-retry:${code}`,
						`Повтор временного переименования (попытка ${renameAttempts}, ${elapsedSeconds(startedAt)} с): ${operationFailure('rename', code, error)}. Исходный файл сохранён.`,
					);
					await cancellation.wait();
					continue;
				}
				if (isMissingError(error)) {
					this.deps.outcomes.terminate(
						record,
						`Файл ${record.originalPath} исчез во время временного переименования. Задание снято; новые файлы не изменены.`,
					);
					return;
				}
				await this.deps.outcomes.abandonDirect(record, error);
				return;
			}
		}
	}

	async switchToStaged(record: PendingTransferJob): Promise<void> {
		if (!record.claimedPath) {
			record.claimedPath = path.join(
				path.dirname(record.originalPath),
				`.sorttool-${record.id}.pending`,
			);
		}
		record.phase = 'stage';
		this.deps.records.update(record);
		await this.stage(record);
		if (phaseOf(record) === 'waiting' && this.deps.cancellation.isRunning)
			await this.deps.deliverClaimed(record);
	}
}
