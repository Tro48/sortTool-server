<script setup lang="ts">
import { getErrorMessage } from '@/api';
import { onMounted, ref, useId } from 'vue';

const props = withDefaults(
	defineProps<{
		itemLabel: string;
		deleteItem: () => Promise<boolean>;
		error?: string;
		title?: string;
		question?: string;
		confirmLabel?: string;
		pendingLabel?: string;
	}>(),
	{
		error: '',
		title: 'Подтверждение удаления',
		question: '',
		confirmLabel: 'Удалить',
		pendingLabel: 'Удаление…',
	},
);
const emit = defineEmits<{ cancel: []; deleted: [] }>();
const dialog = ref<HTMLDialogElement | null>(null);
const pending = ref(false);
const deleteError = ref('');
const titleId = useId();

onMounted(() => dialog.value?.showModal());

function cancel() {
	if (pending.value) return;
	dialog.value?.close();
	emit('cancel');
}

async function confirm() {
	if (pending.value) return;
	pending.value = true;
	deleteError.value = '';
	try {
		if (await props.deleteItem()) {
			dialog.value?.close();
			emit('deleted');
		} else {
			deleteError.value = props.error || 'Не удалось удалить настройку';
		}
	} catch (error) {
		deleteError.value = getErrorMessage(error);
	} finally {
		pending.value = false;
	}
}
</script>

<template>
	<dialog ref="dialog" :aria-labelledby="titleId" @cancel.prevent="cancel">
		<div class="dialog-content">
			<h2 :id="titleId">{{ props.title }}</h2>
			<p>{{ props.question || `Удалить «${props.itemLabel}»?` }}</p>
			<p v-if="deleteError" role="alert">{{ deleteError }}</p>
			<div class="dialog-actions">
				<button type="button" :disabled="pending" autofocus @click="cancel">Отмена</button>
				<button type="button" class="confirm-button" :disabled="pending" @click="confirm">
					{{ pending ? props.pendingLabel : props.confirmLabel }}
				</button>
			</div>
		</div>
	</dialog>
</template>

<style scoped>
dialog {
	inline-size: min(420px, calc(100vw - 32px));
	margin: auto;
	padding: calc(var(--padding-page) * 4);
	border: 1px solid var(--bg-color);
	border-radius: var(--br-page);
	background-color: var(--bg-color-section);
	color: var(--text-color);
	box-shadow: var(--shadow);
}

dialog::backdrop {
	background-color: rgb(0 0 0 / 40%);
}

.dialog-content {
	display: flex;
	flex-direction: column;
	gap: calc(var(--gap-page) * 3);
	overflow-wrap: anywhere;
}

h2 {
	font-size: var(--font-size-big);
}

.dialog-actions {
	display: flex;
	justify-content: flex-end;
	gap: calc(var(--gap-page) * 2);
}

button {
	padding: var(--padding-input);
	border: 1px solid var(--bg-color);
	border-radius: var(--br-page);
	background-color: var(--bg-color);
	cursor: pointer;
}

.confirm-button {
	background-color: var(--active);
	color: var(--bg-color-section);
}

button:focus-visible {
	outline: 2px solid var(--active);
	outline-offset: 2px;
}

button:disabled {
	opacity: 0.5;
	cursor: not-allowed;
}
</style>
