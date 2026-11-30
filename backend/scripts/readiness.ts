import { execFile } from 'child_process';

export interface ReadinessCancellation {
	readonly cancelled: boolean;
	onCancel(listener: () => void): () => void;
}

export type ReadinessProbe = (
	file: string,
	cancellation: ReadinessCancellation,
) => Promise<void>;

export class ReadinessUnavailableError extends Error {
	readonly code = 'EREADINESS';
}

export class ReadinessCancelledError extends Error {
	readonly code = 'ECANCELLED';
}

export class ReadinessTimeoutError extends Error {
	readonly code = 'ETIMEDOUT';
}

const EXIT_READY = 0;
const EXIT_LOCKED = 20;
const EXIT_UNAVAILABLE = 30;

// Exit codes are intentionally explicit so a localized PowerShell message is
// never used to decide whether a file is merely locked or the probe is broken.
//
// FileAccess.Read + FileShare.Read is deliberately not FileShare.None: the
// share mode is two-way. Read sharing allows compatible existing readers while
// any existing write access still conflicts with our read-only share mode.
const POWERSHELL_SCRIPT = [
	"$ErrorActionPreference = 'Stop'",
	"$path = [System.Environment]::GetEnvironmentVariable('SORTTOOL_READY_PATH')",
	'if (-not $path) { exit ' + EXIT_UNAVAILABLE + ' }',
	'try {',
	'  $stream = [System.IO.File]::Open($path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)',
	'  $stream.Dispose()',
	'  exit ' + EXIT_READY,
	'} catch {',
	'  $exception = $_.Exception',
	'  while ($exception.InnerException -ne $null) { $exception = $exception.InnerException }',
	'  $hr = [System.Runtime.InteropServices.Marshal]::GetHRForException($exception)',
	'  $win32 = $hr -band 0xFFFF',
	'  if ($win32 -eq 32 -or $win32 -eq 33) { [Console]::Error.WriteLine("WIN32=" + $win32); exit ' + EXIT_LOCKED + ' }',
	'  [Console]::Error.WriteLine("WIN32=" + $win32)',
	'  exit ' + EXIT_UNAVAILABLE,
	'}',
].join('\n');

export interface WindowsReadinessOptions {
	concurrency?: number;
	timeoutMs?: number;
}

export function createWindowsReadinessProbe(
	options: WindowsReadinessOptions = {},
): ReadinessProbe {
	const concurrency = Math.max(1, options.concurrency || 2);
	const timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 15000;
	let active = 0;
	const waiting: Array<() => void> = [];

	const acquire = () =>
		new Promise<void>((resolve) => {
			if (active < concurrency) {
				active++;
				resolve();
				return;
			}
			waiting.push(() => {
				active++;
				resolve();
			});
		});

	const release = () => {
		active = Math.max(0, active - 1);
		const next = waiting.shift();
		if (next) next();
	};

	return async (file, cancellation) => {
		await acquire();
		try {
			if (cancellation.cancelled) throw new ReadinessCancelledError('Проверка отменена');
			await new Promise<void>((resolve, reject) => {
				let settled = false;
				let offCancel: (() => void) | undefined;
				let deadline: NodeJS.Timeout | undefined;
				const finish = (error?: Error) => {
					if (settled) return;
					settled = true;
					if (deadline) {
						clearTimeout(deadline);
						deadline = undefined;
					}
					if (offCancel) {
						offCancel();
						offCancel = undefined;
					}
					if (error) reject(error);
					else resolve();
				};
				const child = execFile(
					'powershell.exe',
					[
						'-NoLogo',
						'-NoProfile',
						'-NonInteractive',
						'-Command',
						POWERSHELL_SCRIPT,
					],
					{
						env: { ...process.env, SORTTOOL_READY_PATH: file },
						timeout: timeoutMs,
						windowsHide: true,
					},
					(error, _stdout, stderr) => {
						if (settled) return;
						if (!error) {
							finish();
							return;
						}
						const detail = String(stderr || error.message || '').trim();
						if (cancellation.cancelled) {
							finish(new ReadinessCancelledError('Проверка отменена'));
							return;
						}
						if (error.killed) {
							finish(
								new ReadinessTimeoutError(
									`Проверка готовности файла не завершилась за ${timeoutMs} мс: ${detail}`,
								),
							);
							return;
						}
						const code = Number(error.code);
						if (code === EXIT_LOCKED) {
							finish(
								Object.assign(
									new Error(
										`Файл ещё записывается или заблокирован: ${detail || error.message}`,
									),
									{ code: 'EBUSY' },
								),
							);
							return;
						}
						finish(
							new ReadinessUnavailableError(
								`Не удалось проверить готовность файла через PowerShell: ${detail || error.message}`,
							),
						);
					},
				);
				// The script arrives through -Command and the filename through
				// the environment, so stdin is unused. PowerShell 2 on Windows 7
				// waits for this pipe to close and otherwise never exits
				// (nodejs/node#25645). Close it before waiting for the child.
				if (child.stdin) {
					try {
						child.stdin.on('error', () => {});
						child.stdin.end();
					} catch {
						// Closing unused stdin must not change readiness semantics.
					}
				}
				if (settled) return;
				// Do not rely only on execFile's timeout: after killing
				// PowerShell 2 its callback may never fire (nodejs/node#25645).
				deadline = setTimeout(() => {
					if (settled) return;
					child.kill();
					finish(
						new ReadinessTimeoutError(
							`Проверка готовности файла не завершилась за ${timeoutMs} мс`,
						),
					);
				}, timeoutMs);
				if (settled) return;
				const stop = cancellation.onCancel(() => {
					if (settled) return;
					child.kill();
					finish(new ReadinessCancelledError('Проверка отменена'));
				});
				if (!settled) offCancel = stop;
			});
		} finally {
			release();
		}
	};
}

export function createDefaultReadinessProbe(): ReadinessProbe | undefined {
	if (process.platform !== 'win32') return undefined;
	return createWindowsReadinessProbe();
}
