<template>
	<private-view title="ตรวจ relation นัดหมาย">
		<template #title-outer:prepend>
			<v-button class="header-icon" rounded icon secondary disabled>
				<v-icon name="account_tree" />
			</v-button>
		</template>
		<template #actions>
			<v-button secondary @click="toggleModuleBar">
				<v-icon :name="moduleBarCollapsed ? 'left_panel_open' : 'left_panel_close'" left />
				{{ moduleBarCollapsed ? 'เปิดแถบโมดูล' : 'พับแถบโมดูล' }}
			</v-button>
		</template>

		<template #navigation>
			<div v-if="gate === 'ok'" class="nav-search">
				<h2>ค้นหาคนไข้</h2>
				<form class="search-grid" @submit.prevent="runSearch">
					<input
						v-model="filter.hn"
						type="text"
						placeholder="HN หรือ PID"
						aria-label="HN หรือ PID"
						@keydown.enter.prevent="runSearch"
					/>
					<input
						v-model="filter.first_name"
						type="text"
						placeholder="ชื่อ"
						aria-label="ชื่อ"
						@keydown.enter.prevent="runSearch"
					/>
					<input
						v-model="filter.last_name"
						type="text"
						placeholder="นามสกุล"
						aria-label="นามสกุล"
						@keydown.enter.prevent="runSearch"
					/>
					<div class="search-actions">
						<v-button small type="submit" :loading="searching">ค้นหา</v-button>
						<v-button small secondary type="button" @click="resetSearch">ล้าง</v-button>
					</div>
				</form>
				<p v-if="searchError" class="notice danger">{{ searchError }}</p>
				<ul v-if="patients.length" class="patient-results">
					<li v-for="patient in patients" :key="String(patient.id)">
						<button
							type="button"
							class="patient-result"
							:class="{ selected: selectedPatientId === String(patient.id) }"
							@click="selectPatient(patient)"
						>
							<strong>{{ patientName(patient) }}</strong>
							<span>HN {{ patient.hn || '—' }} · PID {{ patient.pid || '—' }}</span>
							<span>{{ patient.mobile_phone || '—' }}</span>
						</button>
					</li>
				</ul>
				<p v-else-if="searched && !searching" class="muted">ไม่พบคนไข้ตามคำค้น</p>
			</div>
		</template>

		<div class="inspector">
			<div v-if="gate === 'loading'" class="notice">กำลังตรวจสิทธิ์...</div>
			<div v-else-if="gate === 'denied'" class="notice danger">ไม่มีสิทธิ์</div>
			<template v-else>
				<section v-if="selectedPatient" class="card">
					<h2>นัดของ {{ patientLabel(selectedPatient) }}</h2>
					<p v-if="loadingAppointments" class="muted">กำลังโหลดนัด...</p>
					<div v-else-if="appointments.length" class="appointment-table-wrap">
						<table class="table">
							<thead>
								<tr>
									<th>รหัสนัด</th>
									<th>วันเวลา</th>
									<th>สถานะ</th>
									<th>คำขอ</th>
									<th>สาขา</th>
									<th>จำนวนคิว</th>
								</tr>
							</thead>
							<tbody>
								<tr
									v-for="appointment in appointments"
									:key="String(appointment.id)"
									:class="{ selected: selectedAppointmentId === String(appointment.id) }"
									@click="selectAppointment(appointment)"
								>
									<td>{{ appointment.id }}</td>
									<td>{{ appointment.appointment_datetime || '—' }}</td>
									<td>{{ appointment.appointment_status || '—' }}</td>
									<td>{{ appointment.request || '—' }}</td>
									<td>{{ appointment.location ?? '—' }}</td>
									<td>{{ appointment.queue_count ?? 0 }}</td>
								</tr>
							</tbody>
						</table>
					</div>
					<p v-else class="muted">คนไข้นี้ยังไม่มีนัด</p>
				</section>

				<section v-if="graph" class="card diagram-card">
					<div class="diagram-head">
						<div>
							<h2>แผนภาพตั้งแต่คิว</h2>
							<p>
								คนไข้ {{ patientLabel(graph.patient) }}
								· นัด {{ graph.appointment.id }}
								· {{ graph.appointment.appointment_datetime || '—' }}
								· {{ graph.appointment.appointment_status || '—' }}
								· {{ graph.appointment.request || '—' }}
								· สาขา {{ graph.appointment.location ?? '—' }}
							</p>
						</div>
					</div>
					<p v-for="note in graph.notes" :key="note" class="notice warn">{{ note }}</p>

					<div class="fold-pair">
						<details class="section fold-card">
							<summary class="section-title">ของนัดก่อนเข้าคิว</summary>
							<ul class="prequeue-list">
								<li v-for="item in graph.preQueue" :key="item.label">
									<strong>{{ item.label }}</strong>
									<span>{{ item.value }}</span>
								</li>
							</ul>
						</details>

						<details v-if="trackingSection" class="section fold-card tracking">
							<summary class="section-title">{{ trackingSection.title }}</summary>
							<div class="section-columns">
								<div v-for="column in trackingSection.columns" :key="column.id" class="column">
									<h4>{{ column.title }}</h4>
									<div v-for="item in column.boxes" :key="item.key" class="box-stack">
										<button
											type="button"
											class="box"
											:class="{ missing: item.missing, mismatch: item.mismatch, active: selectedBox?.key === item.key }"
											@click="openDetail(item)"
										>
											<span class="table-name">{{ item.collection }}</span>
											<strong>{{ item.title }}</strong>
											<span v-for="line in item.lines" :key="line" class="line">{{ line }}</span>
											<span v-for="link in item.links" :key="link.field" class="link">{{ link.field }} → {{ link.value }}</span>
										</button>
									</div>
								</div>
							</div>
						</details>
					</div>

					<div class="board-wrap">
						<div class="board">
							<section
								v-for="section in boardSections"
								:key="section.id"
								class="section"
								:class="section.id"
							>
								<h3 class="section-title">{{ section.title }}</h3>
								<div class="section-columns">
									<div v-for="column in section.columns" :key="column.id" class="column">
										<h4>{{ column.title }}</h4>
										<div v-for="item in column.boxes" :key="item.key" class="box-stack">
											<button
												type="button"
												class="box"
												:class="{ missing: item.missing, mismatch: item.mismatch, active: selectedBox?.key === item.key }"
												@click="openDetail(item)"
											>
												<span class="table-name">{{ item.collection }}</span>
												<strong>{{ item.title }}</strong>
												<span v-for="line in item.lines" :key="line" class="line">{{ line }}</span>
												<span v-for="link in item.links" :key="link.field" class="link">{{ link.field }} → {{ link.value }}</span>
											</button>
											<button
												v-for="result in item.results"
												:key="result.key"
												type="button"
												class="exam-result"
												:class="{ active: selectedBox?.key === result.key }"
												@click="openDetail(examResultBox(result))"
											>
												<span class="table-name">{{ result.collection }}</span>
												<span>{{ result.id }}</span>
											</button>
										</div>
									</div>
								</div>
							</section>
						</div>
					</div>
				</section>
				<p v-else-if="loadingGraph" class="notice">กำลังโหลดแผนภาพ...</p>
				<p v-if="graphError" class="notice danger">{{ graphError }}</p>
			</template>
		</div>

		<template #sidebar>
			<sidebar-detail icon="info" title="รายละเอียด" close>
				<div v-if="selectedBox" class="detail">
					<p class="detail-kind">
						<a v-if="selectedHref" :href="selectedHref">{{ selectedBox.collection }} {{ selectedBox.id }}</a>
						<template v-else>{{ selectedBox.collection }}</template>
					</p>
					<p v-if="selectedBox.missing" class="notice warn">ลิงก์นี้ยังไม่มีแถว</p>
					<p v-else-if="selectedBox.mismatch" class="notice danger">ลิงก์ชี้ไม่ตรงนัดหรือคนไข้</p>
					<dl>
						<div>
							<dt>รหัส</dt>
							<dd>
								<a v-if="selectedHref" :href="selectedHref">{{ selectedBox.id }}</a>
								<template v-else>{{ selectedBox.id || '—' }}</template>
							</dd>
						</div>
						<div v-for="row in detailFields" :key="row.key">
							<dt>{{ row.key }}</dt>
							<dd>
								<template v-if="row.links.length">
									<a v-for="link in row.links" :key="link.href" :href="link.href">{{ link.id }}</a>
								</template>
								<template v-else>{{ row.text }}</template>
							</dd>
						</div>
					</dl>
					<v-button secondary small @click="selectedBox = null">ปิดรายละเอียด</v-button>
				</div>
			</sidebar-detail>
		</template>
	</private-view>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue';
import { useApi, useStores } from '@directus/extensions-sdk';
import { isAdministrator } from './admin';
import {
	detailRows,
	directusItemHref,
	examResultBox,
	loadAppointmentGraph,
	loadAppointments,
	loadDirectusRelations,
	patientLabel,
	searchPatients,
	type AppointmentGraph,
	type DiagramBox,
	type DirectusRelation,
	type Row,
	type SearchFilter,
} from './relations';

const api = useApi();
const stores = useStores();

const gate = ref<'loading' | 'ok' | 'denied'>('loading');
const searching = ref(false);
const searched = ref(false);
const searchError = ref('');
const patients = ref<Row[]>([]);
const selectedPatient = ref<Row | null>(null);
const selectedPatientId = ref<string | null>(null);
const appointments = ref<Row[]>([]);
const loadingAppointments = ref(false);
const selectedAppointmentId = ref<string | null>(null);
const graph = ref<AppointmentGraph | null>(null);
const loadingGraph = ref(false);
const graphError = ref('');
const selectedBox = ref<DiagramBox | null>(null);
const relations = ref<DirectusRelation[]>([]);
let graphRequest = 0;
const moduleBarCollapsed = ref(false);
const NAV_COLLAPSE_CLASS = 'relation-inspector-nav-collapsed';
const NAV_STYLE_ID = 'relation-inspector-nav-style';

const filter = reactive<SearchFilter>({
	hn: '',
	first_name: '',
	last_name: '',
});

const trackingSection = computed(() => graph.value?.sections.find((section) => section.id === 'tracking') ?? null);
const boardSections = computed(() => graph.value?.sections.filter((section) => section.id !== 'tracking') ?? []);

const selectedHref = computed(() => {
	const collection = selectedBox.value?.collection;
	const id = selectedBox.value?.id;
	if (!collection || !id || selectedBox.value?.missing) return '';
	return directusItemHref(collection, id);
});

const detailFields = computed(() =>
	detailRows(selectedBox.value?.collection ?? null, selectedBox.value?.row ?? null, relations.value),
);

function appStore() {
	return stores.useAppStore() as { navbarOpen: boolean; sidebarOpen: boolean };
}

function ensureNavCollapseStyle() {
	if (document.getElementById(NAV_STYLE_ID)) return;
	const style = document.createElement('style');
	style.id = NAV_STYLE_ID;
	style.textContent = `
		html.${NAV_COLLAPSE_CLASS} .private-view #navigation {
			display: none !important;
		}
	`;
	document.head.appendChild(style);
}

function applyModuleBarCollapsed(collapsed: boolean) {
	moduleBarCollapsed.value = collapsed;
	ensureNavCollapseStyle();
	document.documentElement.classList.toggle(NAV_COLLAPSE_CLASS, collapsed);
}

function toggleModuleBar() {
	applyModuleBarCollapsed(!moduleBarCollapsed.value);
}

function openDetail(item: DiagramBox) {
	selectedBox.value = item;
	appStore().sidebarOpen = true;
}

function clearAppointmentView() {
	graphRequest += 1;
	selectedAppointmentId.value = null;
	graph.value = null;
	graphError.value = '';
	loadingGraph.value = false;
	selectedBox.value = null;
	appStore().sidebarOpen = false;
}

function patientName(patient: Row): string {
	return [patient.prefix_th, patient.first_name_th, patient.last_name_th].filter(Boolean).join(' ') || '—';
}

async function resolveGate() {
	try {
		const userStore = stores.useUserStore();
		const current = (userStore.currentUser ?? null) as Row | null;
		if (isAdministrator(current as never)) {
			gate.value = 'ok';
		} else {
			const response = await api.get('/users/me', {
				params: { fields: ['id', 'role.id', 'role.name', 'role.admin_access', 'role.role_name_code'] },
			});
			const me = (response.data?.data ?? null) as Row | null;
			gate.value = isAdministrator(me as never) ? 'ok' : 'denied';
		}
	} catch {
		gate.value = 'denied';
	}
	if (gate.value === 'ok') relations.value = await loadDirectusRelations(api);
}

async function runSearch() {
	searching.value = true;
	searchError.value = '';
	searched.value = true;
	selectedBox.value = null;
	try {
		patients.value = await searchPatients(api, filter);
	} catch (error) {
		searchError.value = error instanceof Error ? error.message : 'ค้นหาไม่สำเร็จ';
		patients.value = [];
	} finally {
		searching.value = false;
	}
}

function resetSearch() {
	filter.hn = '';
	filter.first_name = '';
	filter.last_name = '';
	patients.value = [];
	searched.value = false;
	selectedPatient.value = null;
	selectedPatientId.value = null;
	appointments.value = [];
	clearAppointmentView();
}

async function selectPatient(patient: Row) {
	selectedPatient.value = patient;
	selectedPatientId.value = String(patient.id);
	clearAppointmentView();
	loadingAppointments.value = true;
	try {
		appointments.value = await loadAppointments(api, String(patient.id));
	} finally {
		loadingAppointments.value = false;
	}
}

async function selectAppointment(appointment: Row) {
	if (!selectedPatientId.value) return;
	const appointmentId = String(appointment.id);
	clearAppointmentView();
	selectedAppointmentId.value = appointmentId;
	const requestId = graphRequest;
	loadingGraph.value = true;
	try {
		const nextGraph = await loadAppointmentGraph(api, selectedPatientId.value, appointmentId);
		if (requestId !== graphRequest) return;
		graph.value = nextGraph;
	} catch (error) {
		if (requestId !== graphRequest) return;
		graph.value = null;
		graphError.value = error instanceof Error ? error.message : 'โหลดแผนภาพไม่สำเร็จ';
	} finally {
		if (requestId === graphRequest) loadingGraph.value = false;
	}
}

onMounted(() => {
	applyModuleBarCollapsed(false);
	void resolveGate();
});

onUnmounted(() => {
	document.documentElement.classList.remove(NAV_COLLAPSE_CLASS);
});
</script>

<style scoped>
.inspector {
	padding: 12px 16px 64px;
	display: flex;
	flex-direction: column;
	gap: 12px;
	min-width: 0;
	max-width: 100%;
	box-sizing: border-box;
	color: var(--theme--foreground);
	background: var(--theme--background);
}

.nav-search {
	display: flex;
	flex-direction: column;
	gap: 8px;
	padding: 12px;
	min-width: 0;
	max-width: 100%;
	box-sizing: border-box;
	color: var(--theme--foreground);
}

.nav-search h2 {
	margin: 0;
	font-size: 14px;
	line-height: 1.3;
	color: var(--theme--foreground);
}

.muted,
.table-name,
.link,
.line,
.counts,
.detail dt,
.detail-empty,
.detail-kind {
	color: var(--theme--foreground-subdued);
}

.card {
	background: var(--theme--background);
	border: 1px solid var(--theme--border-color-subdued);
	border-radius: 12px;
	padding: 12px;
	min-width: 0;
	max-width: 100%;
	box-sizing: border-box;
	color: var(--theme--foreground);
}

.search-grid {
	display: flex;
	flex-direction: column;
	gap: 8px;
	width: 100%;
	min-width: 0;
}

input {
	width: 100%;
	max-width: 100%;
	min-width: 0;
	box-sizing: border-box;
	border: 1px solid var(--theme--border-color);
	border-radius: 8px;
	padding: 6px 8px;
	background: var(--theme--background);
	color: var(--theme--foreground);
}

input::placeholder {
	color: var(--theme--foreground-subdued);
}

.search-actions {
	display: flex;
	flex: 0 0 auto;
	flex-wrap: nowrap;
	align-items: center;
	gap: 8px;
	min-width: 0;
	max-width: 100%;
}

.search-actions :deep(.v-button) {
	--v-button-height: 28px;
	--v-button-font-size: 12px;
	--v-button-padding: 0 10px;
	max-width: 100%;
	height: 28px;
	min-height: 28px;
	font-size: 12px;
}

.patient-results {
	display: flex;
	flex-direction: column;
	gap: 6px;
	margin: 12px 0 0;
	padding: 0;
	list-style: none;
}

.patient-result {
	display: flex;
	flex-direction: column;
	align-items: flex-start;
	gap: 2px;
	width: 100%;
	text-align: left;
	border: 1px solid var(--theme--border-color-subdued);
	border-radius: 8px;
	padding: 8px;
	background: var(--theme--background);
	color: var(--theme--foreground);
	cursor: pointer;
}

.patient-result span {
	font-size: 12px;
	color: var(--theme--foreground-subdued);
}

.patient-result.selected,
.patient-result:hover {
	background: var(--theme--background-accent);
	color: var(--theme--foreground);
}

.appointment-table-wrap {
	margin-top: 12px;
	max-height: calc(2.25rem + 5 * 2.25rem);
	overflow: auto;
}

.table {
	width: 100%;
	border-collapse: collapse;
	color: var(--theme--foreground);
}

.table th,
.table td {
	text-align: left;
	padding: 8px;
	height: 2.25rem;
	box-sizing: border-box;
	border-bottom: 1px solid var(--theme--border-color-subdued);
	white-space: nowrap;
}

.table thead th {
	position: sticky;
	top: 0;
	background: var(--theme--background);
	z-index: 1;
}

.table tbody tr {
	cursor: pointer;
}

.table tbody tr.selected,
.table tbody tr:hover {
	background: var(--theme--background-accent);
	color: var(--theme--foreground);
}

.notice {
	padding: 10px 12px;
	border-radius: 8px;
	background: var(--theme--background-accent);
	color: var(--theme--foreground);
}

.notice.danger {
	background: var(--theme--danger-background);
	color: var(--theme--danger);
}

.notice.warn {
	background: var(--theme--warning-background);
	color: var(--theme--warning);
}

.fold-pair {
	display: flex;
	align-items: flex-start;
	gap: 12px;
	margin: 12px 0;
}

.fold-card {
	flex: 1 1 0;
	min-width: 0;
}

.fold-card > summary {
	cursor: pointer;
	list-style: revert;
}

.fold-card[open] > .prequeue-list,
.fold-card[open] > .section-columns {
	margin-top: 8px;
}

.prequeue-list {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
	gap: 8px;
	margin: 0;
	padding: 0;
	list-style: none;
}

.prequeue-list li {
	display: flex;
	justify-content: space-between;
	gap: 8px;
	border: 1px dashed var(--theme--border-color);
	border-radius: 8px;
	padding: 8px;
	background: var(--theme--background);
	color: var(--theme--foreground);
}

.board-wrap {
	overflow-x: auto;
}

.board {
	display: flex;
	align-items: stretch;
	gap: 16px;
	min-width: max-content;
	padding-bottom: 8px;
}

.section {
	display: flex;
	flex-direction: column;
	gap: 6px;
	padding: 8px;
	border: 1px solid var(--theme--border-color-subdued);
	border-radius: 10px;
	background: var(--theme--background-subdued);
}

.section.operational {
	background: var(--theme--background);
}

.section-title,
.column h4 {
	margin: 0;
	font-size: 12px;
	line-height: 1.3;
	color: var(--theme--foreground);
}

.section-columns {
	display: flex;
	gap: 8px;
}

.column {
	width: 176px;
	display: flex;
	flex-direction: column;
	gap: 6px;
}

.box {
	display: flex;
	flex-direction: column;
	align-items: flex-start;
	gap: 2px;
	text-align: left;
	border: 1px solid var(--theme--border-color);
	background: var(--theme--background-normal, var(--theme--background));
	border-radius: 8px;
	padding: 6px 7px;
	cursor: pointer;
	color: var(--theme--foreground);
	line-height: 1.3;
}

.box strong {
	font-size: 12px;
	font-weight: 600;
}

.box strong,
.box .table-name,
.box .line,
.box .link,
.box .counts {
	color: inherit;
}

.box .table-name,
.box .line,
.box .link,
.box .counts {
	color: var(--theme--foreground-subdued);
}

.box-stack {
	display: flex;
	flex-direction: column;
	gap: 4px;
	min-width: 0;
}

.exam-result {
	display: flex;
	flex-direction: column;
	align-items: flex-start;
	gap: 1px;
	width: 100%;
	text-align: left;
	border: 1px solid var(--theme--border-color-subdued);
	border-radius: 6px;
	padding: 4px 6px;
	background: var(--theme--background);
	color: var(--theme--foreground);
	cursor: pointer;
	font-size: 11px;
	line-height: 1.3;
}

.exam-result.active {
	outline: 2px solid var(--theme--primary);
	background: var(--theme--primary-background);
}

.box.missing {
	border-style: dashed;
	background: var(--theme--background-subdued);
	color: var(--theme--foreground-subdued);
}

.box.mismatch {
	border-color: var(--theme--warning);
	background: var(--theme--warning-background);
	color: var(--theme--foreground);
}

.box.active {
	outline: 2px solid var(--theme--primary);
	background: var(--theme--primary-background);
	color: var(--theme--foreground);
}

.table-name,
.link,
.line,
.counts {
	font-size: 11px;
	line-height: 1.3;
}

.table-name {
	font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
	overflow-wrap: anywhere;
}

.counts {
	display: flex;
	flex-wrap: wrap;
	gap: 4px;
}

.detail,
.detail-empty {
	padding: 4px 0 12px;
	color: var(--theme--foreground);
}

.detail dl {
	display: flex;
	flex-direction: column;
	gap: 8px;
	margin: 12px 0;
}

.detail dd {
	display: flex;
	flex-wrap: wrap;
	gap: 6px;
	margin: 0;
	overflow-wrap: anywhere;
	color: var(--theme--foreground);
}

.detail a {
	color: var(--theme--primary);
}

.detail dt {
	font-size: 12px;
}
</style>
