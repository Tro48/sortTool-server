<script setup lang="ts">
const props = defineProps<{
	typeInput: 'separator' | 'ignoredChars' | 'tagsInput';
}>();
import { useSettings } from '@/stores/useSettingsStore';
import { storeToRefs } from 'pinia';
import { computed, onMounted, ref, watchEffect } from 'vue';
import ButtonUi from './ButtonUi.vue';
import FormUi from './FormUi.vue';
import Input from './Input.vue';
import InputFolders from './InputFolders.vue';
import SettingsElementsListUi from './SettingsElementsListUi.vue';
import SettingsPanelContainerUi from './SettingsPanelContainerUi.vue';

const settings = useSettings();
const { ignoredChars, pendingChars, separators, pendingSep, tagsDir, pendingTagsDir, error } =
	storeToRefs(settings);

const { typeInput } = props;

const items = typeInput === 'separator' ? separators : ignoredChars;
const isPending =
	typeInput === 'tagsInput'
		? pendingTagsDir
		: typeInput === 'separator'
			? pendingSep
			: pendingChars;
const fetchSetter =
	typeInput === 'separator' ? settings.fetchSetSeparator : settings.fetchSetIgnoredChars;
const fetchRemover =
	typeInput === 'separator' ? settings.removeSeparatorItem : settings.removeIgnoredItem;
const placeholder =
	typeInput === 'separator' ? 'Введите разделитель' : 'Введите игнорируемый символ';

const forbiddenRegex = /^[^a-zA-Zа-яА-ЯёЁ0-9\s*\-\\]+$/;
const dataInput = ref('');
const errorData = ref('');
const folderInputData = ref('');
const dataInputTagErrorMessage = ref('');

const normalizeTags = (value: string) => value.toUpperCase().replace(/\s+/g, '').split(',');
const validateTagInput = (value: string): boolean => {
	const tags = normalizeTags(value);
	return (
		tags.every((tag) => tag && !tagsDir.value.has(tag)) && new Set(tags).size === tags.length
	);
};
const canSubmit = computed(
	() =>
		Boolean(dataInput.value) &&
		!isPending.value &&
		(typeInput === 'tagsInput'
			? validateTagInput(dataInput.value) && Boolean(folderInputData.value)
			: forbiddenRegex.test(dataInput.value)),
);

const handler = async () => {
	if (!canSubmit.value) return;
	if (typeInput === 'tagsInput') {
		const tags = new Map(
			normalizeTags(dataInput.value).map((tag) => [tag, folderInputData.value]),
		);
		if (await settings.fetchSetTagsDir(tags)) {
			dataInput.value = '';
			folderInputData.value = '';
		}
	} else if (await fetchSetter(dataInput.value)) {
		dataInput.value = '';
	}
};

onMounted(() => {
	if (typeInput === 'separator') {
		settings.fetchSeparators();
	} else if (typeInput === 'ignoredChars') {
		settings.fetchIgnoredChars();
	} else if (typeInput === 'tagsInput') {
		settings.fetchAllTagsDir();
	}
});

watchEffect(() => {
	if (!forbiddenRegex.test(dataInput.value) && dataInput.value !== '') {
		errorData.value = 'Разрешены только символы, кроме букв, цифр и знаков - * \\';
	} else {
		errorData.value = '';
	}
	if (dataInput.value && !validateTagInput(dataInput.value)) {
		dataInputTagErrorMessage.value = 'Укажите уникальные цветовые схемы через запятую';
	} else {
		dataInputTagErrorMessage.value = '';
	}
});
</script>

<template>
	<SettingsPanelContainerUi :type="typeInput">
		<FormUi :typeForm="typeInput" :handler="handler">
			<template v-if="typeInput === 'tagsInput'">
				<div class="input-group input-group-tag">
					<label class="input-header" for="tag-name">Цветовая схема:</label>
					<Input
						v-model="dataInput"
						id="tag-name"
						type="text"
						placeholder="CMYK, BL2..."
						:regex="validateTagInput"
						:errorMessage="dataInputTagErrorMessage"
					/>
				</div>
				<div class="input-group input-group-tag">
					<label class="input-header" for="tag-folder">Выбрать папку:</label>
					<div class="input-group-tag-button-block">
						<InputFolders v-model="folderInputData" placeholder="Выберите папку" />
						<ButtonUi :disabled="!canSubmit" type="submit"
							><v-icon>mdi-tag-plus-outline</v-icon></ButtonUi
						>
					</div>
				</div>
			</template>
			<template v-else>
				<h3 class="input-header">
					{{ typeInput === 'separator' ? 'Разделитель:' : 'Игнорируемые символы:' }}
					<span
						><SettingsElementsListUi
							:delFunc="fetchRemover"
							:error="error"
							:loader="isPending"
							:data="items"
							:skeletonCount="items.length"
					/></span>
				</h3>
				<div class="input-group">
					<Input
						v-model="dataInput"
						type="text"
						:placeholder="placeholder"
						maxlength="1"
						:errorMessage="errorData"
						:regex="forbiddenRegex"
					/>
					<ButtonUi :disabled="!canSubmit" type="submit"
						><v-icon>mdi-plus-circle-outline</v-icon></ButtonUi
					>
				</div>
			</template>
		</FormUi>
	</SettingsPanelContainerUi>
</template>
<style scoped>
.input-header {
	display: flex;
	align-items: center;
	gap: var(--gap-page);
	inline-size: var(--inline-size-full);
	min-block-size: 30px;
	font-size: var(--font-size-medium);
	font-weight: var(--font-weight-bold);
}
.input-group {
	display: flex;
	align-items: center;
	justify-content: center;
	inline-size: var(--inline-size-full);
	gap: var(--gap-page);
}

.input-group-tag {
	flex-direction: column;
}

.input-group-tag-button-block {
	display: flex;
	align-items: center;
	gap: var(--gap-page);
	justify-content: space-between;
	inline-size: var(--inline-size-full);
}
</style>
