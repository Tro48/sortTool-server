import fs from 'fs';
import path from 'path';
import type { PendingTransferJob } from '../../../src/types/types';
import type { DeliveryCompletion } from './completion';
import type { CopyTracker } from './copyTracker';
import type { QueueCancellation } from './cancellation';
import { diagnosticsMarker, elapsedSeconds, type StatusReporter } from './diagnostics';
import {
	errorCode,
	identityOfStat,
	isInfrastructureReadinessError,
	isMissingError,
	isTransientFsError,
	missingOrReplacedMessage,
	operationFailure,
	unlinkQuietly,
} from './model';
import type { DeliveryOutcomes } from './outcomes';
import type { ReadinessGate } from './readinessGate';

export interface ClaimedTransferDependencies {
	cancellation: QueueCancellation;
	status: StatusReporter;
	readiness: ReadinessGate;
	outcomes: DeliveryOutcomes;
	completion: DeliveryCompletion;
	copies: CopyTracker;
}

export class ClaimedTransfer {
	constructor(private readonly deps: ClaimedTransferDependencies) {}

	async deliverClaimed(record: PendingTransferJob): Promise<void> {
		const { cancellation, status, readiness } = this.deps;
		const claimed = record.claimedPath!;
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
					'claimed-readiness-stability',
					`Ожидание готовности временного файла: размер или время изменения ещё меняются (попытка ${readinessAttempts}, ${elapsed} с).`,
				);
			else
				status.report(
					record,
					'claimed-readiness-probe',
					`Проверка готовности временного файла: проверяю отсутствие активного писателя (попытка ${readinessAttempts}, ${elapsed} с).`,
				);
		};
		while (cancellation.isRunning) {
			let before: fs.Stats;
			try {
				if (!readinessStarted) {
					readinessStarted = true;
					status.report(
						record,
						'claimed-readiness-start',
						`Проверка готовности временного файла. ${diagnosticsMarker()}`,
						true,
					);
				}
				// Legacy jobs can be claimed while the producer still holds the
				// file open across a SortTool restart. Probe the claimed path too.
				before = await readiness.waitForReadiness(
					claimed,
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
						missingOrReplacedMessage(claimed, error, 'claimed'),
					);
					return;
				}
				if (isTransientFsError(error)) {
					readinessAttempts++;
					const code = errorCode(error) || 'unknown';
					status.report(
						record,
						`claimed-readiness-retry:${code}`,
						`Ожидание готовности временного файла (попытка ${readinessAttempts}, ${elapsedSeconds(startedAt)} с): ${operationFailure('readiness', code, error)}.`,
					);
					await cancellation.wait();
					continue;
				}
				if (isInfrastructureReadinessError(error)) {
					this.deps.outcomes.preserveUnverified(record, error);
					return;
				}
				await this.deps.outcomes.failClaimed(record, error);
				return;
			}
			status.report(
				record,
				'claimed-readiness-ready',
				'Готовность временного файла подтверждена. Начинаю копирование.',
				!readinessConfirmed,
			);
			readinessConfirmed = true;
			if (fs.existsSync(record.destination)) {
				status.report(
					record,
					'destination-occupied',
					`Имя назначения занято, ожидание: ${record.destination} (${elapsedSeconds(startedAt)} с).`,
				);
				await cancellation.wait();
				continue;
			}
			copyAttempts++;
			const copyStartedAt = Date.now();
			status.report(
				record,
				'claimed-copy-start',
				`Копирование временного файла в папку ${path.basename(path.dirname(record.destination))} начато (попытка ${copyAttempts}, ${before.size} байт).`,
				copyAttempts === 1,
			);
			const critical = fs.promises.copyFile(
				claimed,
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
				if (fs.existsSync(record.destination) || errorCode(error) === 'EEXIST') {
					status.report(
						record,
						'destination-occupied',
						`Имя назначения занято, ожидание: ${record.destination} (${elapsedSeconds(startedAt)} с).`,
					);
					await cancellation.wait();
					continue;
				}
				if (isTransientFsError(error)) {
					const code = errorCode(error) || 'unknown';
					status.report(
						record,
						`claimed-copy-retry:${code}`,
						`Повтор копирования временного файла (попытка ${copyAttempts}, ${elapsedSeconds(copyStartedAt)} с): ${operationFailure('copyFile', code, error)}. Исходный файл сохранён.`,
					);
					await cancellation.wait();
					continue;
				}
				await this.deps.outcomes.failClaimed(record, error);
				return;
			} finally {
				stopProgress();
				this.deps.copies.delete(critical);
			}
			status.report(
				record,
				'claimed-copy-resolved',
				`Копирование временного файла завершено (попытка ${copyAttempts}, ${elapsedSeconds(copyStartedAt)} с). Проверяю временный файл после копирования.`,
				true,
			);
			let after: fs.Stats;
			try {
				after = await fs.promises.stat(claimed);
			} catch {
				// The exclusive copy already succeeded. A transient post-copy
				// stat failure must not unlink the delivered output or restore
				// and copy the source again. Cleanup re-verifies the pre-copy
				// fingerprint before deleting the claimed file.
				status.report(
					record,
					'claimed-postcopy-stat-failed',
					'Не удалось перечитать временный файл после копирования; использую снимок до копирования.',
					true,
				);
				await this.deps.completion.complete(
					record,
					record.identity || identityOfStat(before),
					{ size: before.size, mtimeMs: before.mtimeMs },
				);
				return;
			}
			status.report(
				record,
				'claimed-postcopy-stat-resolved',
				'Временный файл проверен после копирования.',
				true,
			);
			if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
				try {
					await unlinkQuietly(record.destination);
				} catch (error) {
					console.error('Не удалось удалить неполный файл назначения:', error);
				}
				await this.deps.outcomes.failClaimed(
					record,
					new Error('Файл изменился при копировании. Исходный файл сохранён.'),
				);
				return;
			}
			await this.deps.completion.complete(record, identityOfStat(after), {
				size: after.size,
				mtimeMs: after.mtimeMs,
			});
			return;
		}
	}
}
