import path from 'path';

export function destinationKey(destination: string): string {
	const normalized = path.resolve(destination);
	return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function samePath(left: string, right: string): boolean {
	const a = path.resolve(left);
	const b = path.resolve(right);
	return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}
