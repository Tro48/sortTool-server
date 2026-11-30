import { isRecord } from '../scripts/storage';

export interface AppConfig {
	PORT: number;
	HOST: string;
	API_URL: string;
	ALLOWED_ORIGINS: string[];
	ALLOWED_HOSTS: string[];
}

export const defaultConfig: AppConfig = {
	PORT: 5050,
	HOST: '0.0.0.0',
	API_URL: 'http://localhost',
	ALLOWED_ORIGINS: [],
	ALLOWED_HOSTS: [],
};

export function resolveConfig(raw: unknown): AppConfig {
	if (!isRecord(raw)) throw new Error('config.json должен содержать объект');
	const config = { ...defaultConfig, ...raw };
	if (
		!Number.isInteger(config.PORT) ||
		config.PORT < 1 ||
		config.PORT > 65535 ||
		typeof config.HOST !== 'string' ||
		!config.HOST ||
		typeof config.API_URL !== 'string' ||
		!Array.isArray(config.ALLOWED_ORIGINS) ||
		!config.ALLOWED_ORIGINS.every(
			(origin) => typeof origin === 'string' && /^https?:\/\//.test(origin),
		) ||
		!Array.isArray(config.ALLOWED_HOSTS) ||
		!config.ALLOWED_HOSTS.every((host) => typeof host === 'string' && host.length > 0)
	)
		throw new Error('Неверные параметры config.json');
	return config as AppConfig;
}

export function runtimeAllowedHosts(config: AppConfig): string[] {
	if (config.ALLOWED_HOSTS.length === 0) return [];
	const hosts = [...config.ALLOWED_HOSTS];
	if (config.HOST !== '0.0.0.0' && config.HOST !== '::' && !hosts.includes(config.HOST))
		hosts.push(config.HOST);
	return hosts;
}
