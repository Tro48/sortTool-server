export class CopyTracker {
	private readonly activeCopies = new Set<Promise<void>>();

	add(copy: Promise<void>): void {
		this.activeCopies.add(copy);
	}

	delete(copy: Promise<void>): void {
		this.activeCopies.delete(copy);
	}

	snapshot(): Promise<void>[] {
		return Array.from(this.activeCopies);
	}

	async drain(): Promise<void> {
		while (this.activeCopies.size > 0) {
			await Promise.all(
				Array.from(this.activeCopies).map((copy) => copy.catch(() => {})),
			);
		}
	}
}
