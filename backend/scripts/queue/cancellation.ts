export class QueueCancellation {
	private running = false;
	private readonly waiters = new Set<() => void>();

	constructor(private readonly pollInterval: number) {}

	get isRunning(): boolean {
		return this.running;
	}

	start(): void {
		this.running = true;
	}

	markStopped(): void {
		this.running = false;
	}

	wakeAll(): void {
		for (const wake of Array.from(this.waiters)) wake();
	}

	stop(): void {
		this.markStopped();
		this.wakeAll();
	}

	wait(): Promise<void> {
		if (!this.running) return Promise.resolve();
		return new Promise<void>((resolve) => {
			let finished = false;
			const wake = () => {
				if (finished) return;
				finished = true;
				clearTimeout(timer);
				this.waiters.delete(wake);
				resolve();
			};
			const timer = setTimeout(wake, this.pollInterval);
			this.waiters.add(wake);
			// Stop may have flipped running between the check above and waiter
			// registration. Rechecking here prevents a missed wake-up.
			if (!this.running) wake();
		});
	}
}
