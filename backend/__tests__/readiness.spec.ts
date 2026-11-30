// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'child_process';
import {
	createWindowsReadinessProbe,
	type ReadinessCancellation,
} from '../scripts/readiness';

vi.mock('child_process', () => ({ execFile: vi.fn() }));

const execFileMock = vi.mocked(execFile);

function cancellation() {
	let cancelled = false;
	const listeners = new Set<() => void>();
	const token: ReadinessCancellation & {
		cancel: () => void;
		readonly listenerCount: number;
	} = {
		get cancelled() {
			return cancelled;
		},
		get listenerCount() {
			return listeners.size;
		},
		onCancel(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		cancel() {
			cancelled = true;
			const pending = Array.from(listeners);
			listeners.clear();
			for (const listener of pending) listener();
		},
	};
	return token;
}

type Callback = (error: Error | null, stdout: string, stderr: string) => void;
type Child = {
	kill: ReturnType<typeof vi.fn>;
	stdin?: { end: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> };
};

function childStub(onEnd?: () => void): Child {
	return {
		kill: vi.fn(),
		stdin: {
			end: vi.fn(() => onEnd?.()),
			on: vi.fn(),
		},
	};
}

function respond(error: Error | null, stderr = '') {
	const child = childStub();
	execFileMock.mockImplementationOnce((_file, _args, _options, callback) => {
		(callback as unknown as Callback)(error, '', stderr);
		return child as never;
	});
	return child;
}

afterEach(() => {
	execFileMock.mockReset();
});

describe('Windows exclusive readiness probe', () => {
	it('classifies a sharing violation exit code as retryable EBUSY', async () => {
		respond(Object.assign(new Error('locked'), { code: 20 }));
		const probe = createWindowsReadinessProbe({ timeoutMs: 1000 });
		await expect(probe('C:\\jobs\\a.pdf', cancellation())).rejects.toMatchObject({
			code: 'EBUSY',
		});
	});

	it('classifies policy and missing PowerShell failures as unavailable', async () => {
		respond(Object.assign(new Error('execution policy'), { code: 1 }));
		const probe = createWindowsReadinessProbe({ timeoutMs: 1000 });
		await expect(probe('C:\\jobs\\a.pdf', cancellation())).rejects.toMatchObject({
			code: 'EREADINESS',
		});

		respond(Object.assign(new Error('not found'), { code: 'ENOENT' }));
		await expect(probe('C:\\jobs\\a.pdf', cancellation())).rejects.toMatchObject({
			code: 'EREADINESS',
		});
	});

	it('reports a timeout separately from user cancellation', async () => {
		respond(Object.assign(new Error('timed out'), { killed: true, code: null }));
		const probe = createWindowsReadinessProbe({ timeoutMs: 1000 });
		await expect(probe('C:\\jobs\\a.pdf', cancellation())).rejects.toMatchObject({
			code: 'ETIMEDOUT',
		});
	});

	it('closes the unused child stdin immediately', async () => {
		let ended = false;
		execFileMock.mockImplementationOnce((_file, _args, _options, callback) => {
			const child = childStub(() => {
				ended = true;
				(callback as unknown as Callback)(null, '', '');
			});
			return child as never;
		});
		const probe = createWindowsReadinessProbe({ timeoutMs: 1000 });
		await expect(probe('C:\\jobs\\a.pdf', cancellation())).resolves.toBeUndefined();
		const child = execFileMock.mock.results[0]!.value as Child;
		expect(child.stdin!.end).toHaveBeenCalledTimes(1);
		expect(ended).toBe(true);
	});

	it('times out without a callback, releases the semaphore and ignores a late callback', async () => {
		const pending: Array<{ callback: Callback; child: Child }> = [];
		execFileMock.mockImplementation((_file, _args, _options, callback) => {
			const child = childStub();
			pending.push({ callback: callback as unknown as Callback, child });
			return child as never;
		});
		const probe = createWindowsReadinessProbe({ concurrency: 1, timeoutMs: 200 });
		const token = cancellation();
		const first = probe('C:\\jobs\\one.pdf', token);
		await expect(first).rejects.toMatchObject({ code: 'ETIMEDOUT' });
		expect(pending[0]!.child.kill).toHaveBeenCalledTimes(1);
		expect(token.listenerCount).toBe(0);
		expect(execFileMock).toHaveBeenCalledTimes(1);

		// A killed PowerShell 2 process can invoke its callback much later, or
		// never. A late callback must not settle the probe or leak the slot.
		pending[0]!.callback(null, '', '');
		await Promise.resolve();
		const second = probe('C:\\jobs\\two.pdf', cancellation());
		await vi.waitFor(() => expect(execFileMock).toHaveBeenCalledTimes(2));
		pending[1]!.callback(null, '', '');
		await expect(second).resolves.toBeUndefined();
	});

	it('passes the filename through the environment and keeps fixed safe arguments', async () => {
		respond(null);
		const file = 'C:\\Jobs\\a "quoted" $(not-code).pdf';
		const probe = createWindowsReadinessProbe({ timeoutMs: 1000 });
		await probe(file, cancellation());
		const call = execFileMock.mock.calls[0]!;
		const command = call[0];
		const args = call[1] as string[];
		const options = call[2] as { env: Record<string, string> };
		expect(command).toBe('powershell.exe');
		expect(args).not.toContain('-ExecutionPolicy');
		expect(args).not.toContain(file);
		expect(args).toContain('-Command');
		const script = String(args[args.indexOf('-Command') + 1]);
		expect(script).toContain('GetHRForException');
		expect(script).not.toContain('$(not-code)');
		expect(options.env.SORTTOOL_READY_PATH).toBe(file);
	});

	it('opens for read with FileShare.Read so benign readers do not block, while writers still conflict', async () => {
		respond(null);
		const probe = createWindowsReadinessProbe({ timeoutMs: 1000 });
		await probe('C:\\jobs\\a.pdf', cancellation());
		const args = execFileMock.mock.calls[0]![1] as string[];
		const script = String(args[args.indexOf('-Command') + 1]);
		expect(script).toContain('[System.IO.FileAccess]::Read');
		expect(script).toContain('[System.IO.FileShare]::Read');
		expect(script).not.toContain('[System.IO.FileShare]::None');
		expect(script).not.toContain('[System.IO.FileShare]::Write');
		expect(script).not.toContain('[System.IO.FileShare]::ReadWrite');
	});

	it('caps concurrent PowerShell processes', async () => {
		const pending: Array<{ callback: Callback; child: Child }> = [];
		execFileMock.mockImplementation((_file, _args, _options, callback) => {
			const child = childStub();
			pending.push({ callback: callback as unknown as Callback, child });
			return child as never;
		});
		const probe = createWindowsReadinessProbe({ concurrency: 2, timeoutMs: 1000 });
		const first = probe('C:\\jobs\\one.pdf', cancellation());
		const second = probe('C:\\jobs\\two.pdf', cancellation());
		const third = probe('C:\\jobs\\three.pdf', cancellation());
		await Promise.resolve();
		expect(execFileMock).toHaveBeenCalledTimes(2);

		pending[0]!.callback(null, '', '');
		await first;
		await vi.waitFor(() => expect(execFileMock).toHaveBeenCalledTimes(3));
		pending[1]!.callback(null, '', '');
		pending[2]!.callback(null, '', '');
		await Promise.all([second, third]);
	});

	it('kills the running PowerShell probe when its cancellation token fires', async () => {
		const pending: Array<{ callback: Callback; child: Child }> = [];
		execFileMock.mockImplementation((_file, _args, _options, callback) => {
			const child = childStub();
			pending.push({ callback: callback as unknown as Callback, child });
			return child as never;
		});
		const probe = createWindowsReadinessProbe({ timeoutMs: 1000 });
		const token = cancellation();
		const running = probe('C:\\jobs\\one.pdf', token);
		await Promise.resolve();
		token.cancel();
		await expect(running).rejects.toMatchObject({ code: 'ECANCELLED' });
		expect(pending[0]!.child.kill).toHaveBeenCalledTimes(1);
		expect(token.listenerCount).toBe(0);
		pending[0]!.callback(Object.assign(new Error('late'), { killed: true }), '', '');
		await Promise.resolve();
	});
});
