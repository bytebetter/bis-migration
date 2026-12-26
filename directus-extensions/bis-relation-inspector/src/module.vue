<template>
	<private-view title="ตรวจ relation นัดหมาย">
		<template #headline>Administrator อ่านอย่างเดียว</template>
		<template #title-outer:prepend>
			<v-button class="header-icon" rounded icon secondary disabled>
				<v-icon name="account_tree" />
			</v-button>
		</template>
		<template #actions>
			<v-button secondary @click="toggleModuleBar">
				<v-icon :name="moduleBarCollapsed ? 'left_panel_open' : 'left_panel_close'" left />
				{{ moduleBarCollapsed ? 'เปิดแถบโมดูล Directus' : 'พับแถบโมดูล Directus' }}
			</v-button>
		</template>

		<div class="inspector">
			<div class="nav-toolbar">
				<button type="button" class="nav-toggle-btn" @click="toggleModuleBar">
					{{ moduleBarCollapsed ? 'เปิดแถบโมดูล Directus' : 'พับแถบโมดูล Directus' }}
				</button>
				<span class="nav-toolbar-hint">
					{{ moduleBarCollapsed ? 'แถบโมดูลด้านซ้ายพับอยู่ กดปุ่มนี้เพื่อเปิดคืน' : 'กดปุ่มนี้เพื่อพับแถบโมดูลด้านซ้าย' }}
				</span>
			</div>
			<div v-if="gate === 'loading'" class="notice">กำลังตรวจสิทธิ์...</div>
			<div v-else-if="gate === 'denied'" class="notice danger">หน้านี้เปิดให้ Administrator อย่างเดียว</div>
			<template v-else>
				<p class="lead">ค้นหาคนไข้ เลือกนัด แล้วดู relation ตั้งแต่คิวเป็นต้นไป อ่านอย่างเดียว ไม่แก้ลิงก์และไม่เปิดฟอร์มแก้</p>

				<section class="card search-card">
					<h2>ค้นหาคนไข้</h2>
					<form class="search-grid" @submit.prevent="runSearch">
						<label>
							HN หรือ PID
							<input v-model="filter.hn" type="text" @keydown.enter.prevent="runSearch" />
						</label>
						<label>
							เลขบัตร
							<input v-model="filter.nid" type="text" @keydown.enter.prevent="runSearch" />
						</label>
						<label>
							ชื่อ
							<input v-model="filter.first_name" type="text" @keydown.enter.prevent="runSearch" />
						</label>
						<label>
							นามสกุล
							<input v-model="filter.last_name" type="text" @keydown.enter.prevent="runSearch" />
						</label>
						<div class="search-actions">
							<v-button type="submit" :loading="searching">ค้นหา</v-button>
							<v-button secondary type="button" @click="resetSearch">ล้าง</v-button>
						</div>
					</form>
					<p v-if="searchError" class="notice danger">{{ searchError }}</p>
					<table v-if="patients.length" class="table">
						<thead>
							<tr>
								<th>รหัส</th>
								<th>HN</th>
								<th>PID</th>
								<th>ชื่อ</th>
								<th>โทร</th>
							</tr>
						</thead>
						<tbody>
							<tr
								v-for="patient in patients"
								:key="String(patient.id)"
								:class="{ selected: selectedPatientId === String(patient.id) }"
								@click="selectPatient(patient)"
							>
								<td>{{ patient.id }}</td>
								<td>{{ patient.hn || '—' }}</td>
								<td>{{ patient.pid || '—' }}</td>
								<td>{{ patientName(patient) }}</td>
								<td>{{ patient.mobile_phone || '—' }}</td>
							</tr>
						</tbody>
					</table>
					<p v-else-if="searched && !searching" class="muted">ไม่พบคนไข้ตามคำค้น</p>
				</section>

				<section v-if="selectedPatient" class="card">
					<h2>นัดของ {{ patientLabel(selectedPatient) }}</h2>
					<p v-if="loadingAppointments" class="muted">กำลังโหลดนัด...</p>
					<table v-else-if="appointments.length" class="table">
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

					<details class="prequeue">
						<summary>ของนัดก่อนเข้าคิว</summary>
						<ul>
							<li v-for="item in graph.preQueue" :key="item.label">
								<strong>{{ item.label }}</strong>
								<span>{{ item.value }}</span>
							</li>
						</ul>
					</details>

					<div class="board-wrap">
						<div class="board">
							<section
								v-for="section in graph.sections"
								:key="section.id"
								class="section"
								:class="section.id"
							>
								<h3 class="section-title">{{ section.title }}</h3>
								<div class="section-columns">
									<div v-for="column in section.columns" :key="column.id" class="column">
										<h4>{{ column.title }}</h4>
										<button
											v-for="item in column.boxes"
											:key="item.key"
											type="button"
											class="box"
											:class="{ missing: item.missing, mismatch: item.mismatch, active: selectedBox?.key === item.key }"
											@click="openDetail(item)"
										>
											<span class="kind">{{ item.kind }}</span>
											<strong>{{ item.title }}</strong>
											<span v-for="line in item.lines" :key="line" class="line">{{ line }}</span>
											<span v-for="link in item.links" :key="link.field" class="link">{{ link.field }} → {{ link.value }}</span>
											<span v-if="item.counts.length" class="counts">
												ผลย่อย:
												<span v-for="count in item.counts" :key="count.label">{{ count.label }} {{ count.n }}</span>
											</span>
										</button>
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
				<div v-if="!selectedBox" class="detail-empty">กดกล่องในแผนภาพเพื่อดูรายละเอียด อ่านอย่างเดียว</div>
				<div v-else class="detail">
					<p class="detail-kind">{{ selectedBox.kind }}</p>
					<p v-if="selectedBox.missing" class="notice warn">ลิงก์นี้ยังไม่มีแถว</p>
					<p v-else-if="selectedBox.mismatch" class="notice danger">ลิงก์ชี้ไม่ตรงนัดหรือคนไข้</p>
					<dl>
						<div>
							<dt>รหัส</dt>
							<dd>{{ selectedBox.id || '—' }}</dd>
						</div>
						<div v-for="link in selectedBox.links" :key="link.field">
							<dt>{{ link.field }}</dt>
							<dd>{{ link.value }}</dd>
						</div>
						<div v-for="(value, key) in detailFields" :key="key">
							<dt>{{ key }}</dt>
							<dd>{{ formatValue(value) }}</dd>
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
	formatValue,
	loadAppointmentGraph,
	loadAppointments,
	patientLabel,
	searchPatients,
	type AppointmentGraph,
	type DiagramBox,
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
const moduleBarCollapsed = ref(true);
const NAV_COLLAPSE_CLASS = 'relation-inspector-nav-collapsed';
const NAV_STYLE_ID = 'relation-inspector-nav-style';

const filter = reactive<SearchFilter>({
	hn: '',
	nid: '',
	first_name: '',
	last_name: '',
});

const detailFields = computed(() => {
	const row = selectedBox.value?.row;
	if (!row) return {};
	const skip = new Set(['id']);
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(row)) {
		if (skip.has(key)) continue;
		if (value == null || value === '') continue;
		if (typeof value === 'object') continue;
		out[key] = value;
	}
	return out;
});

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

function patientName(patient: Row): string {
	return [patient.prefix_th, patient.first_name_th, patient.last_name_th].filter(Boolean).join(' ') || '—';
}

async function resolveGate() {
	try {
		const userStore = stores.useUserStore();
		const current = (userStore.currentUser ?? null) as Row | null;
		if (isAdministrator(current as never)) {
			gate.value = 'ok';
			return;
		}
		const response = await api.get('/users/me', {
			params: { fields: ['id', 'role.id', 'role.name', 'role.admin_access', 'role.role_name_code'] },
		});
		const me = (response.data?.data ?? null) as Row | null;
		gate.value = isAdministrator(me as never) ? 'ok' : 'denied';
	} catch {
		gate.value = 'denied';
	}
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
	filter.nid = '';
	filter.first_name = '';
	filter.last_name = '';
	patients.value = [];
	searched.value = false;
	selectedPatient.value = null;
	selectedPatientId.value = null;
	appointments.value = [];
	selectedAppointmentId.value = null;
	graph.value = null;
	selectedBox.value = null;
}

async function selectPatient(patient: Row) {
	selectedPatient.value = patient;
	selectedPatientId.value = String(patient.id);
	selectedAppointmentId.value = null;
	graph.value = null;
	selectedBox.value = null;
	loadingAppointments.value = true;
	try {
		appointments.value = await loadAppointments(api, String(patient.id));
	} finally {
		loadingAppointments.value = false;
	}
}

async function selectAppointment(appointment: Row) {
	if (!selectedPatientId.value) return;
	selectedAppointmentId.value = String(appointment.id);
	selectedBox.value = null;
	loadingGraph.value = true;
	graphError.value = '';
	try {
		graph.value = await loadAppointmentGraph(api, selectedPatientId.value, String(appointment.id));
	} catch (error) {
		graph.value = null;
		graphError.value = error instanceof Error ? error.message : 'โหลดแผนภาพไม่สำเร็จ';
	} finally {
		loadingGraph.value = false;
	}
}

onMounted(() => {
	applyModuleBarCollapsed(true);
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

.nav-toolbar {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px 12px;
	padding: 8px 10px;
	border: 1px solid var(--theme--border-color);
	border-radius: 8px;
	background: var(--theme--background-accent);
	color: var(--theme--foreground);
}

.nav-toggle-btn {
	border: 1px solid var(--theme--border-color);
	border-radius: 8px;
	padding: 6px 10px;
	background: var(--theme--background);
	color: var(--theme--foreground);
	font-size: 13px;
	font-weight: 600;
	cursor: pointer;
}

.nav-toolbar-hint {
	font-size: 12px;
	color: var(--theme--foreground-subdued);
}

.lead,
.muted,
.kind,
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

.search-card {
	overflow: hidden;
}

.search-grid {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(min(100%, 148px), 1fr));
	gap: 8px;
	align-items: end;
	width: 100%;
	min-width: 0;
}

label {
	display: flex;
	flex-direction: column;
	gap: 4px;
	min-width: 0;
	max-width: 100%;
	font-size: 12px;
	color: var(--theme--foreground);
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

.search-actions {
	display: flex;
	flex-wrap: wrap;
	grid-column: 1 / -1;
	gap: 8px;
	min-width: 0;
	max-width: 100%;
}

.search-actions :deep(.v-button) {
	max-width: 100%;
}

.table {
	width: 100%;
	border-collapse: collapse;
	margin-top: 12px;
	color: var(--theme--foreground);
}

.table th,
.table td {
	text-align: left;
	padding: 8px;
	border-bottom: 1px solid var(--theme--border-color-subdued);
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

.prequeue {
	margin: 12px 0;
	color: var(--theme--foreground);
}

.prequeue ul {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
	gap: 8px;
	margin-top: 8px;
	padding: 0;
	list-style: none;
}

.prequeue li {
	display: flex;
	justify-content: space-between;
	gap: 8px;
	border: 1px dashed var(--theme--border-color);
	border-radius: 8px;
	padding: 8px;
	background: var(--theme--background-subdued);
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

.section.tracking {
	border-style: dashed;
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
.box .kind,
.box .line,
.box .link,
.box .counts {
	color: inherit;
}

.box .kind,
.box .line,
.box .link,
.box .counts {
	color: var(--theme--foreground-subdued);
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

.kind,
.link,
.line,
.counts {
	font-size: 11px;
	line-height: 1.3;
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
	margin: 0;
	overflow-wrap: anywhere;
	color: var(--theme--foreground);
}

.detail dt {
	font-size: 12px;
}
</style>
