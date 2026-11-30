<script setup lang="ts">
import { useSettings } from '@/stores/useSettingsStore';
import { storeToRefs } from 'pinia';
import { computed, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import ButtonUi from './ButtonUi.vue';
import Input from './Input.vue';
import SettingsPanelContainerUi from './SettingsPanelContainerUi.vue';
import WorkingWithFiles from './WorkingWithFiles.vue';

const settings = useSettings();
const router = useRouter();
const { error, pendingFoldersDir } = storeToRefs(settings);
const inputDataRootFolderDir = ref(settings.foldersDir);
const inputDataListenFolderDir = ref(settings.listenDir);
const absolutePath = /^([a-zA-Z]:[/\\]|[/\\])/;
const validate = (value: string) => absolutePath.test(value) && !value.includes('\0');
const validateState = computed(
	() => !validate(inputDataRootFolderDir.value) || !validate(inputDataListenFolderDir.value),
);
watch(
	() => [settings.foldersDir, settings.listenDir] as const,
	([foldersDir, listenDir]) => {
		inputDataRootFolderDir.value = foldersDir;
		inputDataListenFolderDir.value = listenDir;
	},
);

const handler = async () => {
	if (validateState.value || pendingFoldersDir.value) return;
	const saved = await settings.fetchAddFoldersDir({
		foldersDir: inputDataRootFolderDir.value,
		listenDir: inputDataListenFolderDir.value,
	});
	if (saved) await router.push({ name: 'Home' });
};
</script>
<template>
	<section class="add-settings-dir-section">
		<SettingsPanelContainerUi type="default">
			<h1 class="title">
				Для работы программы необходимо загрузить настройки или указать директории папок
			</h1>
		</SettingsPanelContainerUi>
		<SettingsPanelContainerUi type="default">
			<WorkingWithFiles :customClass="'download-settings'">
				<h3 class="download-settings-title">Загрузить настройки:</h3>
			</WorkingWithFiles>
			<p v-if="error" role="alert">{{ error }}</p>
			<form @submit.prevent="handler" class="input-block">
				<div class="input-group">
					<label for="folderListen">Папка отслеживания новых файлов:</label>
					<Input
						v-model="inputDataListenFolderDir"
						type="text"
						id="folderListen"
						placeholder="Введите адрес папки"
						:regex="validate"
						errorMessage="Укажите абсолютный путь к папке"
					/>
				</div>
				<div class="input-group">
					<label for="folderRoot">Папка назначения:</label>
					<Input
						v-model="inputDataRootFolderDir"
						type="text"
						id="folderRoot"
						placeholder="Введите адрес папки"
						:regex="validate"
						errorMessage="Укажите абсолютный путь к папке"
					/>
				</div>
				<ButtonUi
					:disabled="validateState || pendingFoldersDir"
					customClass="button"
					type="submit"
					>Сохранить</ButtonUi
				>
			</form>
		</SettingsPanelContainerUi>
	</section>
</template>
<style scoped>
.add-settings-dir-section {
	display: flex;
	flex-direction: column;
	justify-content: center;
	align-items: center;
	gap: var(--gap-page);
	padding: var(--padding-settings-dir-page);
	inline-size: var(--inline-size-full);
	block-size: 90vh;
}

.title {
	font-size: var(--font-size-big);
	color: var(--text-color);
	text-align: center;
}

.download-settings {
	display: flex;
	justify-content: space-between;
	box-shadow: none;
	border: 1px solid var(--bg-color);
}

.download-settings-title {
	font-size: var(--font-size-medium);
	color: var(--text-color);
}

.input-block {
	display: flex;
	flex-direction: column;
	justify-content: center;
	align-items: center;
	gap: calc(var(--gap-page) * 2);
	border: 1px solid var(--bg-color);
	border-radius: var(--br-page);
	padding: var(--padding-page);
}

.input-group {
	display: flex;
	inline-size: var(--inline-size-full);
	flex-direction: column;
	gap: var(--gap-page);
}

.input-group > label {
	font-size: var(--font-size-normal);
	color: var(--text-color);
}

.input-group :deep(.input-error-message) {
	position: static;
	block-size: auto;
	margin-block-start: 2px;
	line-height: 1.3;
	overflow-wrap: anywhere;
}

.button {
	inline-size: fit-content;
	background-color: var(--active);
	color: var(--bg-color-section);
	font-size: var(--font-size-normal);
	padding: var(--padding-page);
	border-radius: var(--br-page);
}

.button:hover {
	background-color: var(--hover-menu-button);
}
</style>
