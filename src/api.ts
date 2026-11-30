const configuredUrl = import.meta.env.VITE_API_URL?.trim();
const configuredPort = import.meta.env.VITE_PORT?.trim();

function getBaseUrl() {
	if (!configuredUrl) return '';
	const url = new URL(configuredUrl, window.location.origin);
	if (configuredPort && !url.port) url.port = configuredPort;
	return url.toString().replace(/\/+$/, '');
}

export const BASE_URL = getBaseUrl();

export function getErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : 'Не удалось выполнить запрос';
}

export async function requireOk(response: Response): Promise<Response> {
	if (response.ok) return response;
	const body = await response.text();
	let message = body || `Ошибка сервера: ${response.status}`;
	try {
		const data = JSON.parse(body);
		if (typeof data.error === 'string') message = data.error;
	} catch {
		// Some server failures return plain text instead of JSON.
	}
	throw new Error(message);
}

export async function request(path: string, options?: RequestInit): Promise<Response> {
	return requireOk(await fetch(BASE_URL + path, options));
}

export async function requestJson<T>(path: string, options?: RequestInit): Promise<T> {
	return (await request(path, options)).json();
}

export function jsonOptions(method: 'POST' | 'DELETE', body: unknown): RequestInit {
	return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}
