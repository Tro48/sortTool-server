<script setup lang="ts">
import { storeToRefs } from 'pinia';
import { onMounted, onUnmounted, ref } from 'vue';
import { useLogs } from '../stores/useLogsStore';
import { useSocket } from '../stores/useSettingsStore';
import ConfirmDeleteDialog from './ConfirmDeleteDialog.vue';
import LogItem from './Logitem.vue';
import Skeleton from './Skeleton.vue';

const logs = useLogs();
const socket = useSocket();
const { getLogsList, isLoading, isClearingLogs, error } = storeToRefs(logs);
const showClearConfirm = ref(false);
const HISTORY_RESYNC_INTERVAL = 15000;

function clearHistory() {
	return logs.clearLogs();
}

let refreshingHistory = false;
async function refreshHistory() {
	if (refreshingHistory) return;
	refreshingHistory = true;
	try {
		await logs.fetchGetAllLogs(true);
	} finally {
		refreshingHistory = false;
	}
}

let unsubscribe = () => {};
let unsubscribeCleared = () => {};
let unsubscribeConnect = () => {};
let resyncTimer: number | undefined;
onMounted(() => {
	unsubscribe = socket.onLog(logs.setLogItem);
	unsubscribeCleared = socket.onLogsCleared(logs.handleLogsCleared);
	unsubscribeConnect = socket.onConnect(refreshHistory);
	logs.fetchGetAllLogs();
	// A bounded, background-only fallback for missed events. It never replaces
	// live events and is cancelled together with the socket listeners.
	resyncTimer = window.setInterval(refreshHistory, HISTORY_RESYNC_INTERVAL);
});
onUnmounted(() => {
	unsubscribe();
	unsubscribeCleared();
	unsubscribeConnect();
	if (resyncTimer !== undefined) window.clearInterval(resyncTimer);
});
</script>
<template>
	<section class="section">
		<h4 class="section-header">
			<span class="log-name">Имя</span>
			<span class="log-state">Состояние</span>
			<span class="log-message message-header">
				<span>Сообщение</span>
				<button
					type="button"
					class="clear-logs-button"
					:disabled="isClearingLogs"
					aria-label="Очистить логи"
					title="Очистить логи"
					@click="showClearConfirm = true"
				>
					<v-icon icon="mdi-trash-can-outline" aria-hidden="true" />
				</button>
			</span>
		</h4>
		<p v-if="error" role="alert">{{ error }}</p>
		<div class="logs-list-container">
			<ul v-if="isLoading && getLogsList.length === 0" class="logs-list">
				<Skeleton v-for="n in 21" :key="'skeleton-' + n" />
			</ul>
			<ul v-else-if="getLogsList.length > 0" class="logs-list">
				<LogItem
					v-for="item in getLogsList"
					:key="item.id || item.fileName"
					:name="item.fileName"
					:state="item.state"
					:message="item.message"
				/>
			</ul>
			<div v-else class="empty-message"><p>Логи отсутствуют</p></div>
		</div>
		<ConfirmDeleteDialog
			v-if="showClearConfirm"
			title="Очистить логи"
			question="Очистить журнал? Исходные и выходные файлы, очередь передачи и ожидающие задания останутся без изменений."
			item-label="все записи журнала"
			confirm-label="Очистить"
			pending-label="Очистка…"
			:delete-item="clearHistory"
			:error="error"
			@cancel="showClearConfirm = false"
			@deleted="showClearConfirm = false"
		/>
	</section>
</template>
<style scoped>
.message-header {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: var(--gap-page);
	min-inline-size: 0;
}

.clear-logs-button {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	flex: 0 0 auto;
	margin-inline-start: auto;
	padding: 2px;
	border: none;
	background: transparent;
	color: var(--text-color);
	cursor: pointer;
}

.clear-logs-button:hover {
	color: var(--active);
}

.clear-logs-button:disabled {
	opacity: 0.5;
	cursor: not-allowed;
}

.section-header {
	display: grid;
	grid-template-columns: var(--columns-logs);
	gap: var(--gap-page);
	inline-size: var(--inline-size-full);
	padding: calc(var(--padding-page) * 2);
	background-color: var(--bg-color-section);
	box-shadow: var(--shadow);
	border-radius: var(--br-page);
	font-size: var(--font-size-normal);
	text-transform: uppercase;
}

.empty-message {
	display: flex;
	justify-content: center;
	align-items: center;
	inline-size: var(--inline-size-full);
	block-size: 100%;
	font-size: var(--font-size-big);
	font-weight: var(--font-weight-bold);
	text-transform: uppercase;
	color: var(--text-color-secondary);
}

.log-name {
	border-right: 1px solid var(--bg-color);
	overflow: hidden;
}

.log-state {
	max-inline-size: fit-content;
	justify-self: center;
	border: none;
	overflow: hidden;
}
.log-message {
	padding-left: 5px;
	border-left: 1px solid var(--bg-color);
}

.section {
	display: flex;
	flex-direction: column;
	justify-content: start;
	align-items: center;
	gap: var(--gap-page);
	inline-size: var(--inline-size-full);
	block-size: 100%;
}

.logs-list-container {
	inline-size: var(--inline-size-full);
	block-size: 100%;
	padding: var(--padding-page);
	border-radius: var(--br-page);
	background-color: var(--bg-color-section);
	box-shadow: var(--shadow);
	overflow-y: hidden;
}

.logs-list {
	display: flex;
	flex-direction: column;
	gap: var(--gap-page);
	inline-size: var(--inline-size-full);
	block-size: 100%;
	padding: var(--padding-page);
	border-radius: var(--br-page);
	overflow-y: auto;
	scroll-behavior: smooth;
	font-size: var(--font-size-normal);
	scrollbar-width: thin;
}
</style>
