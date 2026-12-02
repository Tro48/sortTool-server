import fs from 'fs';
import type { ILogItem, PendingTransferJob } from '../../../src/types/types';
import type { LogTransfer } from './contracts';
import { withDiagnostics } from './diagnostics';
import { unlinkQuietly } from './model';

export interface OutcomeDependencies {
	release(record: PendingTransferJob): void;
	removeRecordQuietly(id: string): void;
	sendLog: LogTransfer;
}

export class DeliveryOutcomes {
	constructor(private readonly deps: OutcomeDependencies) {}

	terminate(
		record: PendingTransferJob,
		message: string,
		state: ILogItem['state'] = 'error',
	): void {
		this.deps.release(record);
		this.deps.removeRecordQuietly(record.id);
		this.deps.sendLog(
			withDiagnostics(message),
			state,
			record.fileName,
			record.id,
		);
	}

	async abandonDirect(record: PendingTransferJob, error: unknown): Promise<void> {
		this.deps.release(record);
		this.deps.removeRecordQuietly(record.id);
		this.deps.sendLog(
			`Ошибка отправки: ${error}. Исходный файл сохранён.`,
			'error',
			record.fileName,
			record.id,
		);
	}

	preserveUnverified(record: PendingTransferJob, error: unknown): void {
		// The probe could not confirm that the producer closed the claimed
		// file. Copying, renaming or deleting it now could capture or destroy
		// bytes still being written, so keep the .pending file and manifest.
		this.deps.release(record);
		const claimed = record.claimedPath;
		const recovery =
			claimed && fs.existsSync(claimed)
				? ` Файл для восстановления: ${claimed}`
				: '';
		this.deps.sendLog(
			`Проверка готовности не выполнена: ${error}. Файл оставлен в очереди.${recovery}`,
			'error',
			record.fileName,
			record.id,
		);
	}

	async failClaimed(record: PendingTransferJob, error: unknown): Promise<void> {
		const claimed = record.claimedPath!;
		let recovery = '';
		let restored = false;
		try {
			await fs.promises.copyFile(
				claimed,
				record.originalPath,
				fs.constants.COPYFILE_EXCL,
			);
			await unlinkQuietly(claimed);
			restored = true;
		} catch {
			if (fs.existsSync(claimed)) recovery = ` Файл для восстановления: ${claimed}`;
		}
		if (restored) this.deps.removeRecordQuietly(record.id);
		else if (!fs.existsSync(claimed)) this.deps.removeRecordQuietly(record.id);
		this.deps.release(record);
		this.deps.sendLog(
			`Ошибка отправки: ${error}. Исходный файл сохранён.${recovery}`,
			'error',
			record.fileName,
			record.id,
		);
	}
}
