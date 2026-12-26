export type ApiClient = {
	get: (url: string, config?: { params?: Record<string, unknown> }) => Promise<{ data: { data: unknown } }>;
};

export type Row = Record<string, unknown>;

export type SearchFilter = {
	hn: string;
	first_name: string;
	last_name: string;
};

export type ExamResultItem = {
	key: string;
	collection: string;
	id: string;
	field: string;
	row: Row;
};

export type DiagramBox = {
	key: string;
	kind: string;
	title: string;
	id: string | null;
	lines: string[];
	missing: boolean;
	mismatch: boolean;
	collection: string | null;
	row: Row | null;
	links: { field: string; value: string }[];
	counts: { label: string; n: number }[];
	results: ExamResultItem[];
};

export type DiagramColumn = {
	id: string;
	title: string;
	boxes: DiagramBox[];
};

export type PreQueueItem = {
	label: string;
	value: string;
};

export type DiagramSection = {
	id: string;
	title: string;
	columns: DiagramColumn[];
};

export type AppointmentGraph = {
	patient: Row;
	appointment: Row;
	columns: DiagramColumn[];
	sections: DiagramSection[];
	preQueue: PreQueueItem[];
	notes: string[];
};

const SUB_RESULT_COUNTS: { collection: string; field: string; label: string }[] = [
	{ collection: 'examination_general', field: 'exam', label: 'ผลทั่วไป' },
	{ collection: 'mammogram', field: 'exam', label: 'แมมโมแกรม' },
	{ collection: 'mammogram_cal', field: 'exam', label: 'แคลเซียมแมมโมแกรม' },
	{ collection: 'mammogram_mass', field: 'exam', label: 'ก้อนแมมโมแกรม' },
	{ collection: 'ultrasound', field: 'exam', label: 'อัลตราซาวด์' },
	{ collection: 'ultrasound_mass', field: 'exam', label: 'ก้อนอัลตราซาวด์' },
	{ collection: 'ultrasound_cyst', field: 'exam', label: 'ถุงน้ำอัลตราซาวด์' },
	{ collection: 'ultrasound_non_mass', field: 'exam', label: 'รอยโรคไม่เป็นก้อน' },
	{ collection: 'procedure', field: 'exam', label: 'หัตถการ' },
	{ collection: 'spot', field: 'exam', label: 'spot' },
	{ collection: 'pacs_sync_info', field: 'exam', label: 'PACS sync' },
	{ collection: 'pacs_upload_details', field: 'examination', label: 'PACS upload' },
	{ collection: 'recommend_bx_form', field: 'examination', label: 'แบบฟอร์มแนะนำ BX' },
	{ collection: 'examination_history', field: 'examination', label: 'ประวัติการตรวจ' },
	{ collection: 'surgical_patho', field: 'exam', label: 'ผลพยาธิ' },
];

function asId(value: unknown): string | null {
	if (value == null || value === '') return null;
	if (typeof value === 'object' && value !== null && 'id' in value) {
		return asId((value as { id: unknown }).id);
	}
	return String(value);
}

function asText(value: unknown): string {
	if (value == null || value === '') return '—';
	if (typeof value === 'object') {
		const id = asId(value);
		return id ?? '—';
	}
	return String(value);
}

function idsOf(rows: Row[], field = 'id'): string[] {
	return [...new Set(rows.map((row) => asId(row[field])).filter((id): id is string => Boolean(id)))];
}

async function readItems(api: ApiClient, collection: string, params: Record<string, unknown>): Promise<Row[]> {
	try {
		const response = await api.get(`/items/${collection}`, { params: { limit: -1, ...params } });
		const data = response.data?.data;
		return Array.isArray(data) ? (data as Row[]) : [];
	} catch {
		return [];
	}
}

async function readOne(api: ApiClient, collection: string, id: string, fields: string[]): Promise<Row | null> {
	try {
		const response = await api.get(`/items/${collection}/${id}`, { params: { fields } });
		const data = response.data?.data;
		return data && typeof data === 'object' ? (data as Row) : null;
	} catch {
		return null;
	}
}

async function readExamResults(
	api: ApiClient,
	collection: string,
	field: string,
	examIds: string[],
): Promise<Row[]> {
	if (examIds.length === 0) return [];
	const filter = { [field]: { _in: examIds } };
	try {
		const response = await api.get(`/items/${collection}`, {
			params: { limit: -1, fields: ['*'], filter, sort: ['id'] },
		});
		const data = response.data?.data;
		return Array.isArray(data) ? (data as Row[]) : [];
	} catch {
		return readItems(api, collection, {
			filter,
			sort: ['id'],
		});
	}
}

function matchClause(field: string, value: string): Row {
	if (value.toLowerCase() === value.toUpperCase()) {
		return { [field]: { _eq: value } };
	}
	return {
		_and: [{ [field]: { _istarts_with: value } }, { [field]: { _iends_with: value } }],
	};
}

export async function searchPatients(api: ApiClient, filter: SearchFilter): Promise<Row[]> {
	const and: Row[] = [];
	const hn = filter.hn.trim();
	const first = filter.first_name.trim();
	const last = filter.last_name.trim();

	if (hn) and.push({ _or: [matchClause('hn', hn), matchClause('pid', hn)] });
	if (first) and.push({ _or: [matchClause('first_name_en', first), matchClause('first_name_th', first)] });
	if (last) and.push({ _or: [matchClause('last_name_en', last), matchClause('last_name_th', last)] });

	return readItems(api, 'patient_info', {
		fields: [
			'id',
			'hn',
			'pid',
			'prefix_th',
			'first_name_th',
			'last_name_th',
			'first_name_en',
			'last_name_en',
			'mobile_phone',
		],
		filter: and.length ? { _and: and } : undefined,
		sort: ['id'],
		limit: 25,
	});
}

export async function loadAppointments(api: ApiClient, patientId: string): Promise<Row[]> {
	const appointments = await readItems(api, 'appointment', {
		fields: [
			'id',
			'appointment_datetime',
			'appointment_status',
			'request',
			'location',
			'patient_info',
			'queue',
		],
		filter: { patient_info: { _eq: patientId } },
		sort: ['-appointment_datetime'],
		limit: 100,
	});

	const appointmentIds = idsOf(appointments);
	const queues = appointmentIds.length
		? await readItems(api, 'queue', {
				fields: ['id', 'appointment'],
				filter: { appointment: { _in: appointmentIds } },
			})
		: [];

	const queueCount = new Map<string, number>();
	for (const queue of queues) {
		const appointmentId = asId(queue.appointment);
		if (!appointmentId) continue;
		queueCount.set(appointmentId, (queueCount.get(appointmentId) ?? 0) + 1);
	}

	return appointments.map((row) => ({
		...row,
		queue_count: queueCount.get(asId(row.id) ?? '') ?? (Array.isArray(row.queue) ? row.queue.length : 0),
	}));
}

function box(partial: Partial<DiagramBox> & Pick<DiagramBox, 'key' | 'kind' | 'title'>): DiagramBox {
	return {
		id: null,
		lines: [],
		missing: false,
		mismatch: false,
		collection: null,
		row: null,
		links: [],
		counts: [],
		results: [],
		...partial,
	};
}

export function examResultBox(item: ExamResultItem): DiagramBox {
	return box({
		key: item.key,
		kind: item.collection,
		title: item.id,
		id: item.id,
		collection: item.collection,
		row: item.row,
		links: linkList(item.row, [item.field]),
	});
}

function missingBox(kind: string, title: string, reason: string, collection: string | null = null): DiagramBox {
	return box({
		key: `missing:${collection ?? kind}:${reason}`,
		kind,
		title,
		lines: [reason],
		missing: true,
		collection,
	});
}

function linkList(row: Row, fields: string[]): { field: string; value: string }[] {
	return fields
		.map((field) => ({ field, value: asText(row[field]) }))
		.filter((item) => item.value !== '—');
}

export async function loadAppointmentGraph(
	api: ApiClient,
	patientId: string,
	appointmentId: string,
): Promise<AppointmentGraph> {
	const notes: string[] = [];
	const patient =
		(await readOne(api, 'patient_info', patientId, [
			'id',
			'hn',
			'pid',
			'prefix_th',
			'first_name_th',
			'last_name_th',
			'mobile_phone',
		])) ?? { id: patientId };

	const appointment =
		(await readOne(api, 'appointment', appointmentId, [
			'id',
			'appointment_datetime',
			'appointment_status',
			'request',
			'location',
			'patient_info',
			'time_slot',
			'mobile_location',
			'payment_type',
			'patient_type',
			'source_coordinate',
			'referral_form',
			'consent_form',
			'vital_signs',
			'appointment_reschedules',
			'external_exam_records',
			'queue',
			'examination',
		])) ?? { id: appointmentId };

	const appointmentPatient = asId(appointment.patient_info);
	if (appointmentPatient && appointmentPatient !== patientId) {
		notes.push('นัดนี้ชี้คนไข้คนละคนกับที่เลือก');
	}

	const queues = (
		await readItems(api, 'queue', {
			fields: [
				'id',
				'number',
				'queue_type',
				'status',
				'queue_datetime',
				'appointment',
				'patient_info',
				'worklist',
				'patient_result',
			],
			filter: { appointment: { _eq: appointmentId } },
			sort: ['queue_datetime', 'id'],
		})
	).sort((a, b) => String(a.queue_datetime ?? '').localeCompare(String(b.queue_datetime ?? '')));

	const queueIds = idsOf(queues);

	const worklistsByAppointment = await readItems(api, 'worklist', {
		fields: ['id', 'queue', 'appointment', 'patient_info', 'start_time', 'end_time', 'progress'],
		filter: { appointment: { _eq: appointmentId } },
		sort: ['id'],
	});
	const worklistsByQueue = queueIds.length
		? await readItems(api, 'worklist', {
				fields: ['id', 'queue', 'appointment', 'patient_info', 'start_time', 'end_time', 'progress'],
				filter: { queue: { _in: queueIds } },
				sort: ['id'],
			})
		: [];
	const worklistMap = new Map<string, Row>();
	for (const row of [...worklistsByAppointment, ...worklistsByQueue]) {
		const id = asId(row.id);
		if (id) worklistMap.set(id, row);
	}
	const worklists = [...worklistMap.values()];
	const worklistIds = idsOf(worklists);

	const progressRows = worklistIds.length
		? await readItems(api, 'progress', {
				fields: ['id', 'worklist', 'department', 'title', 'status', 'admission_time', 'close_case_time'],
				filter: { worklist: { _in: worklistIds } },
				sort: ['id'],
			})
		: [];

	const examinations = await readItems(api, 'examination', {
		fields: ['id', 'appointment', 'patient', 'exam_date', 'status'],
		filter: { appointment: { _eq: appointmentId } },
		sort: ['id'],
	});
	const examIds = idsOf(examinations);

	const doctorWorks = await readItems(api, 'doctor_work', {
		fields: ['id', 'appointment', 'exam', 'nurse_work', 'status', 'doctor'],
		filter: { appointment: { _eq: appointmentId } },
		sort: ['id'],
	});
	const ultrasoundWorks = await readItems(api, 'ultrasound_work', {
		fields: ['id', 'appointment', 'exam', 'doctor_work', 'status'],
		filter: { appointment: { _eq: appointmentId } },
		sort: ['id'],
	});
	const nurseWorks = await readItems(api, 'nurse_work', {
		fields: ['id', 'appointment', 'examination', 'status', 'bx_status', 'create_appointment_queue'],
		filter: { appointment: { _eq: appointmentId } },
		sort: ['id'],
	});
	const coordinates = await readItems(api, 'coordinate', {
		fields: ['id', 'appointment', 'exam', 'doctor_work', 'finance_work', 'queue_e', 'status', 'reason'],
		filter: { appointment: { _eq: appointmentId } },
		sort: ['id'],
	});
	const notifications = await readItems(api, 'notification', {
		fields: ['id', 'appointment', 'doctor_work', 'ultrasound_work', 'status'],
		filter: { appointment: { _eq: appointmentId } },
		sort: ['id'],
	});
	const financeWorks = await readItems(api, 'finance_work', {
		fields: ['id', 'appointment', 'exam', 'queue', 'billing', 'status', 'department'],
		filter: { appointment: { _eq: appointmentId } },
		sort: ['id'],
	});
	const billings = await readItems(api, 'billing', {
		fields: [
			'id',
			'appointment',
			'exam',
			'finance_work',
			'patient',
			'center_income',
			'total',
			'final_total',
			'receipt_no',
			'receipt',
		],
		filter: { appointment: { _eq: appointmentId } },
		sort: ['id'],
	});

	const billingIds = idsOf(billings);
	const financeBillingIds = financeWorks.map((row) => asId(row.billing)).filter((id): id is string => Boolean(id));
	const extraBillingIds = financeBillingIds.filter((id) => !billingIds.includes(id));
	const extraBillings = extraBillingIds.length
		? await readItems(api, 'billing', {
				fields: [
					'id',
					'appointment',
					'exam',
					'finance_work',
					'patient',
					'center_income',
					'total',
					'final_total',
					'receipt_no',
					'receipt',
				],
				filter: { id: { _in: extraBillingIds } },
			})
		: [];
	const allBillings = [...billings, ...extraBillings];
	const allBillingIds = idsOf(allBillings);

	const centerIncomes = allBillingIds.length
		? await readItems(api, 'center_income', {
				fields: ['id', 'billing', 'amount', 'receipt_number', 'status', 'patient_info'],
				filter: { billing: { _in: allBillingIds } },
				sort: ['id'],
			})
		: [];

	const billingHistory = allBillingIds.length
		? await readItems(api, 'billing_edit_history', {
				fields: ['id', 'billing', 'occurred_at', 'action', 'actor_name'],
				filter: { billing: { _in: allBillingIds } },
				sort: ['-occurred_at'],
			})
		: [];

	const examResultGroups = await Promise.all(
		SUB_RESULT_COUNTS.map(async (item) => ({
			...item,
			rows: await readExamResults(api, item.collection, item.field, examIds),
		})),
	);
	const resultsByExam = new Map<string, ExamResultItem[]>();
	for (const group of examResultGroups) {
		for (const row of group.rows) {
			const examId = asId(row[group.field]);
			const rowId = asId(row.id);
			if (!examId || !rowId) continue;
			const list = resultsByExam.get(examId) ?? [];
			list.push({
				key: `${group.collection}:${rowId}`,
				collection: group.collection,
				id: rowId,
				field: group.field,
				row,
			});
			resultsByExam.set(examId, list);
		}
	}

	const queueBoxes: DiagramBox[] = queues.length
		? queues.map((row) => {
				const patientLink = asId(row.patient_info);
				const mismatch = Boolean(patientLink && appointmentPatient && patientLink !== appointmentPatient);
				return box({
					key: `queue:${asId(row.id)}`,
					kind: 'queue',
					title: `คิว ${asText(row.queue_type)} ${asText(row.number)}`.trim(),
					id: asId(row.id),
					lines: [`สถานะ ${asText(row.status)}`, asText(row.queue_datetime)],
					mismatch,
					collection: 'queue',
					row,
					links: linkList(row, ['appointment', 'patient_info', 'worklist', 'patient_result']),
				});
			})
		: [missingBox('queue', 'คิว', 'ยังไม่มีคิวที่ผูกนัดนี้', 'queue')];

	const worklistBoxes: DiagramBox[] = worklists.length
		? worklists.map((row) =>
				box({
					key: `worklist:${asId(row.id)}`,
					kind: 'worklist',
					title: `worklist ${asText(row.id)}`,
					id: asId(row.id),
					lines: [`เริ่ม ${asText(row.start_time)}`, `จบ ${asText(row.end_time)}`],
					mismatch: Boolean(asId(row.appointment) && asId(row.appointment) !== appointmentId),
					collection: 'worklist',
					row,
					links: linkList(row, ['queue', 'appointment', 'patient_info']),
				}),
			)
		: [missingBox('worklist', 'worklist', queues.length ? 'ยังไม่มี worklist' : 'ยังไม่มี worklist เพราะยังไม่มีคิว', 'worklist')];

	const progressBoxes: DiagramBox[] = progressRows.length
		? progressRows.map((row) =>
				box({
					key: `progress:${asId(row.id)}`,
					kind: 'progress',
					title: asText(row.department) !== '—' ? asText(row.department) : `progress ${asText(row.id)}`,
					id: asId(row.id),
					lines: [asText(row.title), `สถานะ ${asText(row.status)}`],
					collection: 'progress',
					row,
					links: linkList(row, ['worklist']),
				}),
			)
		: [missingBox('progress', 'progress', worklists.length ? 'ยังไม่มี progress' : 'ยังไม่มี progress', 'progress')];

	const examBoxes: DiagramBox[] = examinations.length
		? examinations.map((row) =>
				box({
					key: `examination:${asId(row.id)}`,
					kind: 'examination',
					title: `การตรวจ ${asText(row.id)}`,
					id: asId(row.id),
					lines: [asText(row.exam_date), `สถานะ ${asText(row.status)}`],
					mismatch: Boolean(asId(row.patient) && appointmentPatient && asId(row.patient) !== appointmentPatient),
					collection: 'examination',
					row,
					links: linkList(row, ['appointment', 'patient']),
					results: resultsByExam.get(asId(row.id) ?? '') ?? [],
				}),
			)
		: [missingBox('examination', 'การตรวจ', 'ยังไม่มีการตรวจที่ผูกนัดนี้', 'examination')];

	const deptBoxes: DiagramBox[] = [];
	for (const row of doctorWorks) {
		deptBoxes.push(
			box({
				key: `doctor_work:${asId(row.id)}`,
				kind: 'doctor_work',
				title: `doctor_work ${asText(row.id)}`,
				id: asId(row.id),
				lines: [`สถานะ ${asText(row.status)}`],
				collection: 'doctor_work',
				row,
				links: linkList(row, ['appointment', 'exam', 'nurse_work']),
			}),
		);
	}
	for (const row of ultrasoundWorks) {
		deptBoxes.push(
			box({
				key: `ultrasound_work:${asId(row.id)}`,
				kind: 'ultrasound_work',
				title: `ultrasound_work ${asText(row.id)}`,
				id: asId(row.id),
				lines: [`สถานะ ${asText(row.status)}`],
				collection: 'ultrasound_work',
				row,
				links: linkList(row, ['appointment', 'exam', 'doctor_work']),
			}),
		);
	}
	for (const row of nurseWorks) {
		deptBoxes.push(
			box({
				key: `nurse_work:${asId(row.id)}`,
				kind: 'nurse_work',
				title: `nurse_work ${asText(row.id)}`,
				id: asId(row.id),
				lines: [`สถานะ ${asText(row.status)}`, `bx ${asText(row.bx_status)}`],
				collection: 'nurse_work',
				row,
				links: linkList(row, ['appointment', 'examination', 'create_appointment_queue']),
			}),
		);
	}
	for (const row of coordinates) {
		deptBoxes.push(
			box({
				key: `coordinate:${asId(row.id)}`,
				kind: 'coordinate',
				title: `coordinate (F14) ${asText(row.id)}`,
				id: asId(row.id),
				lines: [`สถานะ ${asText(row.status)}`, asText(row.reason)],
				collection: 'coordinate',
				row,
				links: linkList(row, ['appointment', 'exam', 'doctor_work', 'finance_work', 'queue_e']),
			}),
		);
	}
	for (const row of notifications) {
		deptBoxes.push(
			box({
				key: `notification:${asId(row.id)}`,
				kind: 'notification',
				title: `notification ${asText(row.id)}`,
				id: asId(row.id),
				lines: [`สถานะ ${asText(row.status)}`],
				collection: 'notification',
				row,
				links: linkList(row, ['appointment', 'doctor_work', 'ultrasound_work']),
			}),
		);
	}
	if (deptBoxes.length === 0) {
		deptBoxes.push(
			missingBox('doctor_work', 'doctor_work', 'ยังไม่มี doctor_work ที่ผูกนัดนี้', 'doctor_work'),
			missingBox('ultrasound_work', 'ultrasound_work', 'ยังไม่มี ultrasound_work ที่ผูกนัดนี้', 'ultrasound_work'),
			missingBox('nurse_work', 'nurse_work', 'ยังไม่มี nurse_work ที่ผูกนัดนี้', 'nurse_work'),
			missingBox('coordinate', 'coordinate (F14)', 'ยังไม่มี coordinate ที่ผูกนัดนี้', 'coordinate'),
			missingBox('notification', 'notification', 'ยังไม่มี notification ที่ผูกนัดนี้', 'notification'),
		);
	}

	const financeBoxes: DiagramBox[] = [];
	if (financeWorks.length === 0) {
		financeBoxes.push(missingBox('finance_work', 'finance_work', 'ยังไม่มี finance_work', 'finance_work'));
	} else {
		for (const row of financeWorks) {
			financeBoxes.push(
				box({
					key: `finance_work:${asId(row.id)}`,
					kind: 'finance_work',
					title: `finance_work ${asText(row.id)}`,
					id: asId(row.id),
					lines: [`สถานะ ${asText(row.status)}`, `แผนก ${asText(row.department)}`],
					collection: 'finance_work',
					row,
					links: linkList(row, ['appointment', 'exam', 'queue', 'billing']),
				}),
			);
		}
	}

	if (allBillings.length === 0) {
		financeBoxes.push(missingBox('billing', 'บิล', 'ยังไม่มีบิล', 'billing'));
	} else {
		for (const row of allBillings) {
			const billingAppointment = asId(row.appointment);
			const billingPatient = asId(row.patient);
			const billingExam = asId(row.exam);
			const mismatch =
				Boolean(billingAppointment && billingAppointment !== appointmentId) ||
				Boolean(billingPatient && appointmentPatient && billingPatient !== appointmentPatient) ||
				Boolean(billingExam && examIds.length > 0 && !examIds.includes(billingExam));
			if (!asId(row.finance_work) && financeWorks.length === 0) {
				notes.push(`บิล ${asText(row.id)} ไม่มี finance_work`);
			}
			financeBoxes.push(
				box({
					key: `billing:${asId(row.id)}`,
					kind: 'billing',
					title: `billing ${asText(row.id)}`,
					id: asId(row.id),
					lines: [`ยอด ${asText(row.final_total ?? row.total)}`, `ใบเสร็จ ${asText(row.receipt_no ?? row.receipt)}`],
					mismatch,
					collection: 'billing',
					row,
					links: linkList(row, ['appointment', 'exam', 'finance_work', 'patient', 'center_income']),
				}),
			);
		}
	}

	if (centerIncomes.length === 0) {
		financeBoxes.push(missingBox('center_income', 'center_income', 'ยังไม่มี center_income', 'center_income'));
	} else {
		for (const row of centerIncomes) {
			financeBoxes.push(
				box({
					key: `center_income:${asId(row.id)}`,
					kind: 'center_income',
					title: `center_income ${asText(row.id)}`,
					id: asId(row.id),
					lines: [`จำนวน ${asText(row.amount)}`, `ใบเสร็จ ${asText(row.receipt_number)}`, `สถานะ ${asText(row.status)}`],
					collection: 'center_income',
					row,
					links: linkList(row, ['billing', 'patient_info']),
				}),
			);
		}
	}

	for (const row of billingHistory) {
		financeBoxes.push(
			box({
				key: `billing_edit_history:${asId(row.id)}`,
				kind: 'billing_edit_history',
				title: `billing_edit_history ${asText(row.id)}`,
				id: asId(row.id),
				lines: [asText(row.occurred_at), asText(row.action), asText(row.actor_name)],
				collection: 'billing_edit_history',
				row,
				links: linkList(row, ['billing']),
			}),
		);
	}

	const referralCount = Array.isArray(appointment.referral_form) ? appointment.referral_form.length : appointment.referral_form ? 1 : 0;
	const consentCount = Array.isArray(appointment.consent_form) ? appointment.consent_form.length : appointment.consent_form ? 1 : 0;
	const vitalCount = Array.isArray(appointment.vital_signs) ? appointment.vital_signs.length : appointment.vital_signs ? 1 : 0;
	const rescheduleCount = Array.isArray(appointment.appointment_reschedules)
		? appointment.appointment_reschedules.length
		: appointment.appointment_reschedules
			? 1
			: 0;
	const externalCount = Array.isArray(appointment.external_exam_records)
		? appointment.external_exam_records.length
		: appointment.external_exam_records
			? 1
			: 0;

	const patientResults = await readItems(api, 'patient_result_appointment', {
		fields: ['id', 'appointment_id', 'patient_result_id'],
		filter: { appointment_id: { _eq: appointmentId } },
	});

	const preQueue: PreQueueItem[] = [
		{ label: 'time_slot', value: asText(appointment.time_slot) },
		{ label: 'location', value: asText(appointment.location) },
		{ label: 'mobile_location', value: asText(appointment.mobile_location) },
		{ label: 'payment_type', value: asText(appointment.payment_type) },
		{ label: 'patient_type', value: asText(appointment.patient_type) },
		{ label: 'source_coordinate', value: asText(appointment.source_coordinate) },
		{ label: 'referral_form', value: String(referralCount) },
		{ label: 'consent_form', value: String(consentCount) },
		{ label: 'vital_signs', value: String(vitalCount) },
		{ label: 'appointment_reschedules', value: String(rescheduleCount) },
		{ label: 'external_exam_records', value: String(externalCount) },
		{ label: 'patient_result', value: String(patientResults.length) },
	];

	const queueColumns = [{ id: 'queue', title: 'queue', boxes: queueBoxes }];
	const trackingColumns = [
		{ id: 'worklist', title: 'worklist', boxes: worklistBoxes },
		{ id: 'progress', title: 'progress', boxes: progressBoxes },
	];
	const operationalColumns = [
		{ id: 'examination', title: 'examination', boxes: examBoxes },
		{ id: 'department', title: 'งานแผนก', boxes: deptBoxes },
		{ id: 'finance', title: 'การเงิน', boxes: financeBoxes },
	];

	return {
		patient,
		appointment,
		notes,
		preQueue,
		columns: [...queueColumns, ...operationalColumns, ...trackingColumns],
		sections: [
			{ id: 'tracking', title: 'Tracking', columns: trackingColumns },
			{ id: 'queue', title: 'คิว', columns: queueColumns },
			{ id: 'operational', title: 'งานปฏิบัติการ', columns: operationalColumns },
		],
	};
}

export function patientLabel(patient: Row): string {
	const name = [patient.prefix_th, patient.first_name_th, patient.last_name_th].filter(Boolean).join(' ');
	return `${asText(patient.hn)} / ${asText(patient.pid)} ${name}`.trim();
}

export function formatValue(value: unknown): string {
	return asText(value);
}

export type DirectusRelation = {
	many_collection: string;
	many_field: string;
	one_collection: string | null;
	one_field: string | null;
	junction_field: string | null;
};

export type DetailLink = {
	id: string;
	href: string;
};

export type DetailRow = {
	key: string;
	text: string;
	links: DetailLink[];
};

export function directusItemHref(collection: string, id: string): string {
	const encodedId = encodeURIComponent(id);
	if (collection === 'directus_users') return `/admin/users/${encodedId}`;
	if (collection === 'directus_files') return `/admin/files/${encodedId}`;
	return `/admin/content/${encodeURIComponent(collection)}/${encodedId}`;
}

export function relatedCollection(
	relations: DirectusRelation[],
	collection: string,
	field: string,
): string | null {
	const many = relations.find(
		(row) => row.many_collection === collection && row.many_field === field && !row.junction_field,
	);
	if (many?.one_collection) return many.one_collection;

	const one = relations.find((row) => row.one_collection === collection && row.one_field === field);
	if (!one) return null;
	if (one.junction_field) {
		const junction = relations.find(
			(row) => row.many_collection === one.many_collection && row.many_field === one.junction_field,
		);
		return junction?.one_collection ?? null;
	}
	return one.many_collection || null;
}

function relationIds(value: unknown): string[] {
	if (Array.isArray(value)) {
		return value.map((item) => asId(item)).filter((id): id is string => Boolean(id));
	}
	const id = asId(value);
	return id ? [id] : [];
}

export async function loadDirectusRelations(api: ApiClient): Promise<DirectusRelation[]> {
	try {
		const response = await api.get('/relations', { params: { limit: -1 } });
		const data = response.data?.data;
		if (!Array.isArray(data)) return [];
		return data
			.filter((row): row is Row => Boolean(row) && typeof row === 'object')
			.map((row) => ({
				many_collection: String(row.many_collection ?? ''),
				many_field: String(row.many_field ?? ''),
				one_collection: row.one_collection == null || row.one_collection === '' ? null : String(row.one_collection),
				one_field: row.one_field == null || row.one_field === '' ? null : String(row.one_field),
				junction_field: row.junction_field == null || row.junction_field === '' ? null : String(row.junction_field),
			}))
			.filter((row) => row.many_collection && row.many_field);
	} catch {
		return [];
	}
}

export function detailRows(collection: string | null, row: Row | null, relations: DirectusRelation[]): DetailRow[] {
	if (!row) return [];
	const rows: DetailRow[] = [];
	for (const [key, value] of Object.entries(row)) {
		if (key === 'id') continue;
		if (value == null || value === '') continue;
		const related = collection ? relatedCollection(relations, collection, key) : null;
		if (related) {
			const links = relationIds(value).map((id) => ({ id, href: directusItemHref(related, id) }));
			if (links.length === 0) continue;
			rows.push({ key, text: links.map((link) => link.id).join(', '), links });
			continue;
		}
		if (typeof value === 'object') continue;
		rows.push({ key, text: asText(value), links: [] });
	}
	return rows;
}
