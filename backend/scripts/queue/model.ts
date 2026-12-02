import fs from 'fs';
import type { Stats } from 'fs';
import type { PendingTransferJob } from '../../../src/types/types';
import {
	ReadinessTimeoutError,
	ReadinessUnavailableError,
} from '../readiness';

export type TransferPhase = NonNullable<PendingTransferJob['phase']>;
export type FileStatus = 'file' | 'missing' | 'unavailable' | 'other';

export const PHASES: TransferPhase[] = ['copy', 'stage', 'waiting', 'delete'];

export function phaseOf(job: PendingTransferJob): TransferPhase {
	return job.phase || 'waiting';
}

export function errorCode(error: unknown): string {
	return (error as NodeJS.ErrnoException)?.code || '';
}

// EBUSY is reported by Windows for files still being written or shared.
// EPERM covers sharing violations; EACCES is also transient on SMB shares.
// A genuine filesystem ETIMEDOUT remains retryable, but the readiness
// probe's own timeout does not.
export function isTransientFsError(error: unknown): boolean {
	if (error instanceof ReadinessTimeoutError) return false;
	return ['EBUSY', 'EPERM', 'EACCES', 'EAGAIN', 'ETXTBSY', 'ETIMEDOUT'].includes(
		errorCode(error),
	);
}

export function isMissingError(error: unknown): boolean {
	return errorCode(error) === 'ENOENT';
}

// A readiness probe that could not confirm closure is an infrastructure
// failure, not a transient filesystem error. It must be visible instead of
// being retried forever as the ETIMEDOUT file code happens to match.
export function isInfrastructureReadinessError(error: unknown): boolean {
	return (
		error instanceof ReadinessTimeoutError ||
		error instanceof ReadinessUnavailableError ||
		errorCode(error) === 'EREADINESS'
	);
}

export function identityOfStat(stat: Stats): string {
	if (stat.dev || stat.ino) return `${stat.dev}:${stat.ino}`;
	return `${stat.birthtimeMs}:${stat.size}`;
}

export function fileIdentity(file: string): string {
	try {
		return identityOfStat(fs.lstatSync(file));
	} catch {
		return '';
	}
}

export function safeErrorDetail(error: unknown): string {
	const raw = error instanceof Error ? error.message : String(error);
	const win32 = /WIN32=(\d+)/i.exec(raw);
	const text = win32
		? `WIN32=${win32[1]}`
		: raw.replace(/powershell\.exe/gi, '').replace(/-Command/gi, '');
	const cleaned = text.replace(/\s+/g, ' ').trim();
	if (!cleaned || cleaned.includes('Command failed:')) return '';
	return cleaned.length > 160 ? `${cleaned.slice(0, 157)}...` : cleaned;
}

export function operationFailure(
	operation: string,
	code: string,
	error?: unknown,
): string {
	const detail = error === undefined ? '' : safeErrorDetail(error);
	return `операция ${operation}, код ${code || 'unknown'}${
		detail ? ` (${detail})` : ''
	}`;
}

export function missingOrReplacedMessage(
	target: string,
	error: unknown,
	what: 'source' | 'claimed',
): string {
	const code = errorCode(error);
	if (code === 'EREPLACED')
		return what === 'claimed'
			? `Временный файл ${target} заменён новым файлом до отправки. Новый файл не изменён, задание снято.`
			: `Исходный файл ${target} заменён новым файлом до копирования. Новый файл не изменён, задание снято.`;
	if (code === 'ENOTFILE')
		return `Путь ${target} больше не является обычным файлом. Новый объект не изменён, задание снято.`;
	return `Файл ${target} больше не найден. Задание снято; новые файлы не изменены.`;
}

export function statusOf(file: string): FileStatus {
	try {
		return fs.lstatSync(file).isFile() ? 'file' : 'other';
	} catch (error) {
		return isMissingError(error) ? 'missing' : 'unavailable';
	}
}

export async function unlinkQuietly(file: string): Promise<void> {
	try {
		await fs.promises.unlink(file);
	} catch (error) {
		if (!isMissingError(error)) throw error;
	}
}
