import fs from 'fs';
import {
	ReadinessCancelledError,
	type ReadinessCancellation,
	type ReadinessProbe,
} from '../readiness';
import { QueueCancellation } from './cancellation';
import { identityOfStat } from './model';

interface ProbeToken extends ReadinessCancellation {
	cancelled: boolean;
	promise: Promise<void>;
	cancel: () => void;
}

export class ReadinessGate {
	private readonly probeTokens = new Set<ProbeToken>();

	constructor(
		private readonly probe: ReadinessProbe | undefined,
		private readonly stabilityMs: number,
		private readonly cancellation: QueueCancellation,
	) {}

	cancelAll(): void {
		for (const token of Array.from(this.probeTokens)) token.cancel();
	}

	private createProbeToken(): ProbeToken {
		let rejectCancelled!: (error: Error) => void;
		const promise = new Promise<void>((_resolve, reject) => {
			rejectCancelled = reject;
		});
		promise.catch(() => {});
		const listeners = new Set<() => void>();
		const token: ProbeToken = {
			cancelled: false,
			promise,
			onCancel(listener) {
				if (token.cancelled) {
					listener();
					return () => {};
				}
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			cancel() {
				if (token.cancelled) return;
				token.cancelled = true;
				for (const listener of Array.from(listeners)) listener();
				listeners.clear();
				rejectCancelled(new ReadinessCancelledError('Проверка отменена'));
			},
		};
		return token;
	}

	private async runProbe(file: string): Promise<void> {
		if (!this.probe) return;
		const token = this.createProbeToken();
		this.probeTokens.add(token);
		try {
			await Promise.race([this.probe(file, token), token.promise]);
		} finally {
			this.probeTokens.delete(token);
		}
	}

	async waitForReadiness(
		file: string,
		expectedIdentity?: string,
		onWait?: (reason: 'stability' | 'probe') => void,
	): Promise<fs.Stats> {
		let previous: { size: number; mtimeMs: number; at: number } | undefined;
		while (this.cancellation.isRunning) {
			const stat = await fs.promises.lstat(file);
			if (!stat.isFile())
				throw Object.assign(new Error('Исходный файл был заменён'), {
					code: 'ENOTFILE',
				});
			const identity = identityOfStat(stat);
			if (expectedIdentity && identity !== expectedIdentity)
				throw Object.assign(new Error('Исходный файл был заменён'), {
					code: 'EREPLACED',
				});
			const changed =
				!previous ||
				previous.size !== stat.size ||
				previous.mtimeMs !== stat.mtimeMs;
			if (changed) {
				previous = { size: stat.size, mtimeMs: stat.mtimeMs, at: Date.now() };
				if (this.stabilityMs > 0) {
					onWait?.('stability');
					await this.cancellation.wait();
					continue;
				}
			} else if (Date.now() - previous!.at < this.stabilityMs) {
				onWait?.('stability');
				await this.cancellation.wait();
				continue;
			}
			if (this.probe) {
				onWait?.('probe');
				await this.runProbe(file);
				if (!this.cancellation.isRunning)
					throw new ReadinessCancelledError('Проверка отменена');
				const verified = await fs.promises.lstat(file);
				if (!verified.isFile())
					throw Object.assign(new Error('Исходный файл был заменён'), {
						code: 'ENOTFILE',
					});
				if (
					expectedIdentity &&
					identityOfStat(verified) !== expectedIdentity
				)
					throw Object.assign(new Error('Исходный файл был заменён'), {
						code: 'EREPLACED',
					});
				if (
					verified.size !== stat.size ||
					verified.mtimeMs !== stat.mtimeMs
				) {
					previous = {
						size: verified.size,
						mtimeMs: verified.mtimeMs,
						at: Date.now(),
					};
					onWait?.('stability');
					await this.cancellation.wait();
					continue;
				}
				return verified;
			}
			return stat;
		}
		throw new ReadinessCancelledError('Проверка отменена');
	}
}
