import type { PendingTransferJob } from '../../../src/types/types';
import type { LogTransfer } from './contracts';

// Bump this marker when transport diagnostics change. It is deliberately
// included in the first pending row so a running target binary can be
// distinguished from an old executable without relying on file timestamps.
export const DIAGNOSTICS_REVISION = 'copy-diag-1';
export const DEFAULT_STATUS_HEARTBEAT_MS = 30000;
export const DEFAULT_COPY_HEARTBEAT_INTERVAL_MS = 1000;

export function diagnosticsMarker(): string {
	return `Диагностика: ${DIAGNOSTICS_REVISION}, Node ${process.version}.`;
}

export function withDiagnostics(message: string): string {
	return message.includes(DIAGNOSTICS_REVISION)
		? message
		: `${message} ${diagnosticsMarker()}`;
}

export function elapsedSeconds(startedAt: number): number {
	return Math.max(0, Math.round((Date.now() - startedAt) / 1000));
}

export class StatusReporter {
	private readonly statusStates = new Map<string, Map<string, number>>();
	private readonly progressTimers = new Set<NodeJS.Timeout>();

	constructor(
		private readonly sendLog: LogTransfer,
		private readonly isRunning: () => boolean,
		private readonly statusHeartbeatMs: number,
		private readonly copyHeartbeatIntervalMs: number,
	) {}

	report(
		record: PendingTransferJob,
		key: string,
		message: string,
		force = false,
	): void {
		if (!this.isRunning()) return;
		const now = Date.now();
		let keys = this.statusStates.get(record.id);
		if (!keys) {
			keys = new Map();
			this.statusStates.set(record.id, keys);
		}
		// Throttle per key, not only against the previous key. Readiness checks
		// and EBUSY retries alternate; remembering only the last key would log
		// on every poll.
		const last = keys.get(key) || 0;
		if (!force && now - last < this.statusHeartbeatMs) return;
		keys.set(key, now);
		this.sendLog(
			withDiagnostics(message),
			'pending',
			record.fileName,
			record.id,
		);
	}

	startCopyHeartbeat(record: PendingTransferJob): () => void {
		const startedAt = Date.now();
		let stopped = false;
		const timer = setInterval(() => {
			if (stopped || !this.isRunning()) return;
			// Elapsed-only heartbeat: no extra stat of the destination. Native
			// CopyFile may preallocate the full size before content is complete,
			// and queued SMB probes can saturate libuv while the copy is stuck.
			this.report(
				record,
				'copy-progress',
				`Копирование выполняется: ${elapsedSeconds(startedAt)} с.`,
			);
		}, this.copyHeartbeatIntervalMs);
		if (typeof timer.unref === 'function') timer.unref();
		this.progressTimers.add(timer);
		return () => {
			if (stopped) return;
			stopped = true;
			clearInterval(timer);
			this.progressTimers.delete(timer);
		};
	}

	stopTimers(): void {
		for (const timer of Array.from(this.progressTimers)) clearInterval(timer);
		this.progressTimers.clear();
	}

	forget(id: string): void {
		this.statusStates.delete(id);
	}

	clear(): void {
		this.statusStates.clear();
	}
}
