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
	const token: ReadinessCancellation & { cancel: () => void } = {
		get cancelled() {
			return cancelled;
		},
		onCancel(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		cancel() {
			cancelled = true;
			for (const listener of Array.from(listeners)) listener();
		},
	};
	return token;
}

type Callback = (error: Error | null, stdout: string, stderr: string) => void;
type Child = { kill: ReturnType<typeof vi.fn> };

function respond(error: Error | null, stderr = '') {
	const child: Child = { kill: vi.fn() };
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

	it('caps concurrent PowerShell processes', async () => {
		const pending: Array<{ callback: Callback; child: Child }> = [];
		execFileMock.mockImplementation((_file, _args, _options, callback) => {
			const child: Child = { kill: vi.fn() };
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
			const child: Child = { kill: vi.fn() };
			pending.push({ callback: callback as unknown as Callback, child });
			return child as never;
		});
		const probe = createWindowsReadinessProbe({ timeoutMs: 1000 });
		const token = cancellation();
		const running = probe('C:\\jobs\\one.pdf', token);
		await Promise.resolve();
		token.cancel();
		await expect(running).rejects.toMatchObject({ code: 'ECANCELLED' });
		expect(pending[0]!.child.kill).toHaveBeenCalled();
	});
});
