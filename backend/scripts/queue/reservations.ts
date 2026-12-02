import type { PendingTransferJob } from '../../../src/types/types';
import { phaseOf } from './model';
import { destinationKey } from './paths';

export class DestinationReservations {
	private readonly reservations = new Map<string, Set<string>>();

	has(key: string): boolean {
		return (this.reservations.get(key)?.size || 0) > 0;
	}

	reserve(record: PendingTransferJob): void {
		if (phaseOf(record) === 'delete') return;
		const key = destinationKey(record.destination);
		let ids = this.reservations.get(key);
		if (!ids) {
			ids = new Set();
			this.reservations.set(key, ids);
		}
		ids.add(record.id);
	}

	release(record: PendingTransferJob): void {
		const key = destinationKey(record.destination);
		const ids = this.reservations.get(key);
		if (!ids) return;
		ids.delete(record.id);
		if (ids.size === 0) this.reservations.delete(key);
	}

	clear(): void {
		this.reservations.clear();
	}
}
