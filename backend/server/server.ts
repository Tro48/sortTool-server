import fs from 'fs';
import path from 'path';
import { createApplication } from './app';
import { configPath } from '../scripts/storage';
import { resolveConfig, runtimeAllowedHosts } from './config';

async function main() {
	const raw: unknown = fs.existsSync(configPath)
		? JSON.parse(fs.readFileSync(configPath, 'utf8'))
		: {};
	const config = resolveConfig(raw);
	const distPath = process.pkg
		? path.resolve(__dirname, '../dist_bundled')
		: path.resolve(process.cwd(), 'dist');
	if (!fs.existsSync(path.join(distPath, 'index.html')))
		throw new Error(
			'Интерфейс не найден. Выполните npm run build:frontend перед запуском сервера.',
		);
	const application = createApplication({
		distPath,
		allowedOrigins: config.ALLOWED_ORIGINS,
		allowedHosts: runtimeAllowedHosts(config),
	});
	let stopping = false;
	const shutdown = async (reason: string, exitCode = 0) => {
		if (stopping) return;
		stopping = true;
		console.log(`Остановка: ${reason}`);
		const timeout = setTimeout(() => process.exit(1), 10000);
		timeout.unref();
		try {
			await application.close();
			clearTimeout(timeout);
			process.exitCode = exitCode;
		} catch (error) {
			console.error(error);
			process.exitCode = 1;
		}
	};
	process.on('SIGINT', () => void shutdown('SIGINT'));
	process.on('SIGTERM', () => void shutdown('SIGTERM'));
	process.on('uncaughtException', (error) => {
		console.error(error);
		void shutdown('uncaughtException', 1);
	});
	process.on('unhandledRejection', (error) => {
		console.error(error);
		void shutdown('unhandledRejection', 1);
	});
	try {
		await new Promise<void>((resolve, reject) => {
			application.server.once('error', reject);
			application.server.listen(config.PORT, config.HOST, resolve);
		});
		try {
			await application.initialize();
		} catch (error) {
			console.error('Наблюдение не запущено. Исправьте настройки через интерфейс:', error);
		}
		console.log(`Сервер запущен: ${config.API_URL}:${config.PORT}`);
		console.log('Для остановки нажмите CTRL+C');
	} catch (error) {
		console.error('Не удалось запустить сервер:', error);
		await shutdown('listen error', 1);
	}
}

main().catch((error) => {
	console.error('Ошибка запуска:', error);
	process.exitCode = 1;
});
