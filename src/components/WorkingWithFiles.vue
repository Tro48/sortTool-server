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

function openPicker() {
	inputRef.value?.click();
}

function onChange(event: Event) {
	const input = event.target as HTMLInputElement;
	const file = input.files?.[0];
	if (!file || loading.value) return;
	loading.value = true;
	importError.value = '';
	const reader = new FileReader();
	const finishReading = () => {
		loading.value = false;
		input.value = '';
	};
	reader.onload = async () => {
		try {
			const data: SettingsFileData = JSON.parse(String(reader.result));
			if (!(await settings.fetchUploadSettings(data))) {
				importError.value = settings.error;
				return;
			}
			if (!(await settings.fetchSettingsDirState()) || !settings.isSettingsDirState) {
				importError.value =
					settings.error || 'Укажите папку отслеживания и папку назначения';
				return;
			}
			await router.push({ name: 'Home' });
		} catch (error) {
			importError.value =
				error instanceof SyntaxError
					? 'Некорректный JSON в файле настроек'
					: getErrorMessage(error);
		} finally {
			finishReading();
		}
	};
	reader.onerror = () => {
		importError.value = 'Не удалось прочитать файл настроек';
		finishReading();
	};
	reader.readAsText(file);
}
</script>

<template>
	<div class="settings-dw-block" :class="customClass">
		<slot></slot>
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
