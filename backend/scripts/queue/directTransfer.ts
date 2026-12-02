import fs from 'fs';
import path from 'path';
import type { PendingTransferJob } from '../../../src/types/types';
import type { LogTransfer } from './contracts';
import type { CopyTracker } from './copyTracker';
import type { DeliveryCompletion } from './completion';
import type { QueueCancellation } from './cancellation';
import type { StatusReporter } from './diagnostics';
import { diagnosticsMarker, elapsedSeconds } from './diagnostics';
import {
	errorCode,
	identityOfStat,
	isMissingError,
	isTransientFsError,
	missingOrReplacedMessage,
	operationFailure,
	unlinkQuietly,
} from './model';
import type { DeliveryOutcomes } from './outcomes';
import type { ReadinessGate } from './readinessGate';
import type { PendingRecordStore } from './recordStore';

export interface DirectTransferDependencies {
	cancellation: QueueCancellation;
	status: StatusReporter;
	readiness: ReadinessGate;
	records: PendingRecordStore;
	outcomes: DeliveryOutcomes;
	completion: DeliveryCompletion;
	copies: CopyTracker;
	release(record: PendingTransferJob): void;
	switchToStaged(record: PendingTransferJob): Promise<void>;
	sendLog: LogTransfer;
}

export class DirectTransfer {
	constructor(private readonly deps: DirectTransferDependencies) {}

	async deliverDirect(record: PendingTransferJob): Promise<void> {
		const { cancellation, status, readiness } = this.deps;
		const startedAt = Date.now();
		let readinessAttempts = 0;
		let readinessStarted = false;
		let readinessConfirmed = false;
		let copyAttempts = 0;
		const reportReadinessWait = (reason: 'stability' | 'probe') => {
			readinessAttempts++;
			const elapsed = elapsedSeconds(startedAt);
			if (reason === 'stability')
				status.report(
					record,
					'readiness-stability',
					`Ожидание готовности: размер или время изменения файла ещё меняются (попытка ${readinessAttempts}, ${elapsed} с).`,
				);
			else
				status.report(
					record,
					'readiness-probe',
					`Проверка готовности: проверяю отсутствие активного писателя (попытка ${readinessAttempts}, ${elapsed} с).`,
				);
		};
		while (cancellation.isRunning) {
			let before: fs.Stats;
			try {
				if (!readinessStarted) {
					readinessStarted = true;
					status.report(
						record,
						'readiness-start',
						`Проверка готовности файла. ${diagnosticsMarker()}`,
						true,
					);
				}
				before = await readiness.waitForReadiness(
					record.originalPath,
					record.identity,
					reportReadinessWait,
				);
			} catch (error) {
				if (!cancellation.isRunning) return;
				if (
					isMissingError(error) ||
					errorCode(error) === 'EREPLACED' ||
					errorCode(error) === 'ENOTFILE'
				) {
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
						`readiness-retry:${code}`,
						`Ожидание готовности (попытка ${readinessAttempts}, ${elapsedSeconds(startedAt)} с): ${operationFailure('readiness', code, error)}.`,
					);
					await cancellation.wait();
					continue;
				}
				await this.deps.outcomes.abandonDirect(record, error);
				return;
			}
			if (!record.identity) {
				record.identity = identityOfStat(before);
				this.deps.records.update(record);
			}
			status.report(
				record,
				'readiness-ready',
				'Готовность подтверждена. Начинаю копирование.',
				!readinessConfirmed,
			);
			readinessConfirmed = true;
			if (fs.existsSync(record.destination)) {
				// Another job or an external file owns the complete target name.
				status.report(
					record,
					'destination-occupied',
					`Имя назначения занято, ожидание: ${record.destination}.`,
					true,
				);
				await this.deps.switchToStaged(record);
				return;
			}
			copyAttempts++;
			const copyStartedAt = Date.now();
			status.report(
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
			this.deps.copies.add(critical);
			const stopProgress = status.startCopyHeartbeat(record);
			try {
				await critical;
			} catch (error) {
				stopProgress();
				if (!cancellation.isRunning) return;
				if (isTransientFsError(error) && !fs.existsSync(record.destination)) {
					const code = errorCode(error) || 'unknown';
					status.report(
						record,
						`copy-retry:${code}`,
						`Повтор копирования (попытка ${copyAttempts}, ${elapsedSeconds(copyStartedAt)} с): ${operationFailure('copyFile', code, error)}. Исходный файл сохранён.`,
					);
					await cancellation.wait();
					continue;
				}
				if (fs.existsSync(record.destination) || errorCode(error) === 'EEXIST') {
					await this.deps.switchToStaged(record);
					return;
				}
				await this.deps.outcomes.abandonDirect(record, error);
				return;
			} finally {
				stopProgress();
				this.deps.copies.delete(critical);
			}
			status.report(
				record,
				'copy-resolved',
				`Копирование завершено (попытка ${copyAttempts}, ${elapsedSeconds(copyStartedAt)} с). Проверяю исходный файл после копирования.`,
				true,
			);
			await this.afterDirectCopy(record, before);
			return;
		}
	}

	private async afterDirectCopy(
		record: PendingTransferJob,
		before: fs.Stats,
	): Promise<void> {
		const { status } = this.deps;
		let after: fs.Stats;
		status.report(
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
			status.report(
				record,
				'postcopy-stat-failed',
				'Не удалось перечитать исходный файл после копирования; использую снимок до копирования.',
				true,
			);
			await this.deps.completion.complete(
				record,
				record.identity || identityOfStat(before),
				{ size: before.size, mtimeMs: before.mtimeMs },
			);
			return;
		}
		const afterIdentity = identityOfStat(after);
		status.report(
			record,
			'postcopy-stat-resolved',
			'Исходный файл проверен после копирования.',
			true,
		);
		if (record.identity && afterIdentity !== record.identity) {
			// A replacement arrived after the copy completed. Keep the delivered
			// bytes and leave the new arrival for its own watcher event.
			this.deps.release(record);
			this.deps.records.removeQuietly(record.id);
			this.deps.sendLog(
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
				await unlinkQuietly(record.destination);
			} catch (error) {
				console.error('Не удалось удалить неполный файл назначения:', error);
			}
			this.deps.release(record);
			this.deps.records.removeQuietly(record.id);
			this.deps.sendLog(
				`Ошибка отправки: ${new Error(
					'Файл изменился при копировании. Исходный файл сохранён.',
				)}. Исходный файл сохранён.`,
				'error',
				record.fileName,
				record.id,
			);
			return;
		}
		await this.deps.completion.complete(record, afterIdentity, {
			size: after.size,
			mtimeMs: after.mtimeMs,
		});
	}
}
