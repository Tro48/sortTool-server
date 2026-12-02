import path from 'path';
import type { PendingTransferJob } from '../../../src/types/types';
import type { LogTransfer } from './contracts';
import type { StatusReporter } from './diagnostics';
import type { PendingRecordStore } from './recordStore';

export interface CompletionDependencies {
	status: StatusReporter;
	records: PendingRecordStore;
	sources: { remember(record: PendingTransferJob): void };
	release(record: PendingTransferJob): void;
	sendLog: LogTransfer;
	tryDeleteOnce(record: PendingTransferJob): Promise<boolean>;
	scheduleCleanup(record: PendingTransferJob): void;
	isRunning(): boolean;
}

export class DeliveryCompletion {
	constructor(private readonly deps: CompletionDependencies) {}

	async complete(
		record: PendingTransferJob,
		identity: string | undefined,
		snapshot?: { size: number; mtimeMs: number },
	): Promise<void> {
		record.phase = 'delete';
		if (identity) record.identity = identity;
		if (snapshot) {
			record.sourceSize = snapshot.size;
			record.sourceMtimeMs = snapshot.mtimeMs;
		}
		this.deps.sources.remember(record);
		this.deps.status.report(
			record,
			'persist-start',
			'Фиксирую завершение передачи в очереди.',
			true,
		);
		const persisted = this.deps.records.persist(record);
		this.deps.status.report(
			record,
			persisted ? 'persist-end' : 'persist-failed',
			persisted
				? 'Состояние передачи зафиксировано.'
				: 'Не удалось сохранить состояние передачи; повторю очистку.',
			true,
		);
		this.deps.release(record);
		this.deps.sendLog(
			`Файл отправлен в папку ${path.basename(path.dirname(record.destination))}`,
			'pass',
			record.fileName,
			record.id,
		);
		if (!persisted) {
			if (this.deps.isRunning()) this.deps.scheduleCleanup(record);
			return;
		}
		if (await this.deps.tryDeleteOnce(record)) return;
		if (this.deps.isRunning()) this.deps.scheduleCleanup(record);
	}
}
