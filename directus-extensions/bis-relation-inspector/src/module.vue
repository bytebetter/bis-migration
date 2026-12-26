<template>
	<private-view title="ตรวจ relation นัดหมาย">
		<template #headline>Administrator อ่านอย่างเดียว</template>
		<template #title-outer:prepend>
			<v-button class="header-icon" rounded icon secondary disabled>
				<v-icon name="account_tree" />
			</v-button>
		</template>

		<div class="inspector">
			<div v-if="gate === 'loading'" class="notice">กำลังตรวจสิทธิ์...</div>
			<div v-else-if="gate === 'denied'" class="notice danger">หน้านี้เปิดให้ Administrator อย่างเดียว</div>
			<template v-else>
				<p class="lead">ค้นหาคนไข้ เลือกนัด แล้วดู relation ตั้งแต่คิวเป็นต้นไป อ่านอย่างเดียว ไม่แก้ลิงก์และไม่เปิดฟอร์มแก้</p>

				<section class="card">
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
							<div v-for="column in graph.columns" :key="column.id" class="column">
								<h3>{{ column.title }}</h3>
								<button
									v-for="item in column.boxes"
									:key="item.key"
									type="button"
									class="box"
									:class="{ missing: item.missing, mismatch: item.mismatch, active: selectedBox?.key === item.key }"
									@click="selectedBox = item"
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
					</div>
				</section>
				<p v-else-if="loadingGraph" class="notice">กำลังโหลดแผนภาพ...</p>
				<p v-if="graphError" class="notice danger">{{ graphError }}</p>
			</template>
		</div>

		<aside v-if="selectedBox" class="detail">
			<header>
				<h2>{{ selectedBox.kind }}</h2>
				<button type="button" class="close" @click="selectedBox = null">ปิด</button>
			</header>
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
		</aside>
	</private-view>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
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
	void resolveGate();
});
</script>

<style scoped>
.inspector {
	padding: 20px 24px 80px;
	display: flex;
	flex-direction: column;
	gap: 16px;
}

.lead,
.muted {
	color: var(--theme--foreground-subdued, #6b7280);
}

.card {
	background: var(--theme--background, #fff);
	border: 1px solid var(--theme--border-color-subdued, #e5e7eb);
	border-radius: 12px;
	padding: 16px;
}

.search-grid {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
	gap: 12px;
	align-items: end;
}

label {
	display: flex;
	flex-direction: column;
	gap: 6px;
	font-size: 13px;
}

input {
	border: 1px solid var(--theme--border-color, #d1d5db);
	border-radius: 8px;
	padding: 8px 10px;
	background: var(--theme--background, #fff);
	color: inherit;
}

.search-actions {
	display: flex;
	gap: 8px;
}

.table {
	width: 100%;
	border-collapse: collapse;
	margin-top: 12px;
}

.table th,
.table td {
	text-align: left;
	padding: 8px;
	border-bottom: 1px solid var(--theme--border-color-subdued, #e5e7eb);
}

.table tbody tr {
	cursor: pointer;
}

.table tbody tr.selected,
.table tbody tr:hover {
	background: var(--theme--background-accent, #eff6ff);
}

.notice {
	padding: 10px 12px;
	border-radius: 8px;
	background: var(--theme--background-accent, #f3f4f6);
}

.notice.danger {
	background: #fef2f2;
	color: #991b1b;
}

.notice.warn {
	background: #fffbeb;
	color: #92400e;
}

.prequeue {
	margin: 12px 0;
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
	border: 1px dashed var(--theme--border-color, #d1d5db);
	border-radius: 8px;
	padding: 8px;
}

.board-wrap {
	overflow-x: auto;
}

.board {
	display: flex;
	gap: 16px;
	min-width: max-content;
	padding-bottom: 8px;
}

.column {
	width: 240px;
	display: flex;
	flex-direction: column;
	gap: 8px;
}

.column h3 {
	margin: 0;
}

.box {
	display: flex;
	flex-direction: column;
	align-items: flex-start;
	gap: 4px;
	text-align: left;
	border: 1px solid #93c5fd;
	background: #eff6ff;
	border-radius: 10px;
	padding: 10px;
	cursor: pointer;
	color: inherit;
}

.box.missing {
	border-style: dashed;
	background: #f9fafb;
	color: #6b7280;
}

.box.mismatch {
	border-color: #f97316;
	background: #fff7ed;
}

.box.active {
	outline: 2px solid #2563eb;
}

.kind,
.link,
.line,
.counts {
	font-size: 12px;
}

.counts {
	display: flex;
	flex-wrap: wrap;
	gap: 6px;
}

.detail {
	position: fixed;
	top: 64px;
	right: 0;
	width: min(360px, 100vw);
	height: calc(100vh - 64px);
	background: var(--theme--background, #fff);
	border-left: 1px solid var(--theme--border-color, #d1d5db);
	padding: 16px;
	overflow: auto;
	z-index: 20;
}

.detail header {
	display: flex;
	justify-content: space-between;
	align-items: center;
}

.detail dl {
	display: flex;
	flex-direction: column;
	gap: 8px;
}

.detail dt {
	font-size: 12px;
	color: #6b7280;
}

.close {
	border: 0;
	background: transparent;
	cursor: pointer;
}
</style>
