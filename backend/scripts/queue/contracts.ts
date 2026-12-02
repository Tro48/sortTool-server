import type { ILogItem } from '../../../src/types/types';
import type { ReadinessProbe } from '../readiness';

export interface PreparedTransfer {
	fileName: string;
	destination: string;
}

export type PrepareTransfer = (file: string) => Promise<PreparedTransfer | null>;

export type LogTransfer = (
	message: string,
	state: ILogItem['state'],
	fileName: string,
	id?: string,
) => boolean;

export interface TransferQueueOptions {
	prepare: PrepareTransfer;
	sendLog: LogTransfer;
	pollInterval?: number;
	readinessProbe?: ReadinessProbe;
	readinessStabilityMs?: number;
	statusHeartbeatMs?: number;
	copyHeartbeatIntervalMs?: number;
}
