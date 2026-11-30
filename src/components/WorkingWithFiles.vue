<script setup lang="ts">
import ButtonUi from '@/components/ButtonUi.vue';
import { getErrorMessage } from '@/api';
import { useSettings } from '@/stores/useSettingsStore';
import { type SettingsFileData } from '@/types/types';
import { ref, toRef } from 'vue';
import { useRouter } from 'vue-router';
const router = useRouter();
const props = defineProps({
	isDownloadButton: { type: Boolean, default: false },
	customClass: { type: String, default: '' },
});
const isDownloadButton = toRef(props, 'isDownloadButton');
const customClass = toRef(props, 'customClass');
const settings = useSettings();
const inputRef = ref<HTMLInputElement | null>(null);
const loading = ref(false);
const importError = ref('');
const importMessage = ref('');
const SUCCESS_MESSAGE = 'Настройки успешно загружены';
const READ_ERROR_MESSAGE = 'Не удалось прочитать файл настроек';

function openPicker() {
	inputRef.value?.click();
}

function parseSettings(text: string): SettingsFileData {
	return JSON.parse(text.replace(/^\uFEFF/, '')) as SettingsFileData;
}

function onChange(event: Event) {
	const input = event.target as HTMLInputElement;
	const file = input.files?.[0];
	if (!file || loading.value) return;
	loading.value = true;
	importError.value = '';
	importMessage.value = 'Чтение файла настроек…';
	settings.importSuccess = '';
	const reader = new FileReader();
	const finishReading = () => {
		loading.value = false;
		input.value = '';
	};
	const failReading = (message: string) => {
		importMessage.value = '';
		importError.value = message;
		finishReading();
	};
	reader.onload = async () => {
		try {
			const data = parseSettings(String(reader.result));
			importMessage.value = 'Сохранение настроек на сервере…';
			if (!(await settings.fetchUploadSettings(data))) {
				failReading(settings.error || 'Не удалось загрузить настройки');
				return;
			}
			if (!settings.isSettingsDirState) {
				failReading('Укажите папку отслеживания и папку назначения');
				return;
			}
			importMessage.value = SUCCESS_MESSAGE;
			settings.importSuccess = SUCCESS_MESSAGE;
			if (router.currentRoute.value.name !== 'Home') {
				try {
					await router.push({ name: 'Home' });
				} catch {
					// The import is already saved; a navigation failure must not hide that result.
				}
			}
		} catch (error) {
			failReading(
				error instanceof SyntaxError
					? 'Некорректный JSON в файле настроек'
					: getErrorMessage(error),
			);
		} finally {
			finishReading();
		}
	};
	reader.onerror = () => {
		failReading(READ_ERROR_MESSAGE);
	};
	reader.onabort = () => {
		failReading('Чтение файла настроек прервано');
	};
	try {
		reader.readAsText(file);
	} catch {
		failReading(READ_ERROR_MESSAGE);
	}
}
</script>

<template>
	<div class="settings-dw-block" :class="customClass">
		<slot></slot>
		<p v-if="importMessage" role="status">{{ importMessage }}</p>
		<p v-else-if="settings.importSuccess" role="status">{{ settings.importSuccess }}</p>
		<p v-if="importError" role="alert">{{ importError }}</p>
		<input
			ref="inputRef"
			class="visually-hidden"
			type="file"
			accept=".json"
			@change="onChange"
		/>
		<ButtonUi
			tooltip="Загрузить файл с настройками"
			@click="openPicker"
			:disabled="loading"
			type="button"
			><v-icon>mdi-file-download-outline</v-icon></ButtonUi
		>
		<ButtonUi
			v-if="isDownloadButton"
			:disabled="settings.isDownloadSettings"
			type="button"
			@click="settings.fetchDownloadSettings"
			tooltip="Сохранить файл с настройками"
			><v-icon>mdi-file-upload-outline</v-icon></ButtonUi
		>
	</div>
</template>

<style>
.settings-dw-block {
	display: flex;
	justify-content: end;
	align-items: center;
	gap: var(--gap-page);
	inline-size: var(--inline-size-full);
	padding: var(--padding-page);
	background-color: var(--bg-color-section);
	border-radius: var(--br-page);
	box-shadow: var(--shadow);
}
</style>
