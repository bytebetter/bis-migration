import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PLACEHOLDER_APPOINTMENT_FIRST_NAME,
  ensurePlaceholderAppointment,
} from "../../shared/js-migrate/ensurePlaceholderAppointment.mjs";
import {
  ensurePlaceholderPatientInfo,
} from "../../shared/js-migrate/ensurePlaceholderPatientInfo.mjs";
import {
  ensureReferringMdByFullnames,
  referringMdMatchKey,
} from "../../shared/js-migrate/referringMdResolve.mjs";
import {
  patientPidMatchSql,
  patientPidPreferenceOrderSql,
} from "../../shared/js-migrate/patientPidMatch.mjs";
import { relinkAppointmentsFromMigrationK } from "../../shared/js-migrate/scheduleKPatient.mjs";
import {
  APPOINTMENT_STATUS_COMPLETED,
  APPOINTMENT_STATUS_NOT_YET,
} from "../../appointment/js-migrate/appointmentMapping.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** PID จาก staging (examination_mssql alias s) หลัง normalize */
const STG_NORM_PID_SQL = "NULLIF(migrate_stg.norm_pid(s.pid), '')";

/**
 * แมปแถว examination จาก MSSQL -> public.examination (เทียบ logic เดิมจาก SQL)
 */

const INT_RE = /^-?\d+$/;

/**
 * รองรับคีย์จาก JSON export (PascalCase เช่น Referring_MD) และจาก MSSQL driver (snake_case)
 */
export function getField(row, key) {
  if (row == null) return undefined;
  if (Object.prototype.hasOwnProperty.call(row, key)) return row[key];
  const lk = key.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(row, lk)) return row[lk];
  const uk = key.toUpperCase();
  if (Object.prototype.hasOwnProperty.call(row, uk)) return row[uk];
  for (const k of Object.keys(row)) {
    if (k.toLowerCase() === lk) return row[k];
  }
  return undefined;
}

export function normExamId(v) {
  if (v == null) return "";
  return String(v)
    .replace(/^\uFEFF/, "")
    .trim();
}

export function normPid(v) {
  if (v == null) return "";
  return String(v)
    .replace(/^\uFEFF/, "")
    .trim();
}

function nullIfTrimEmpty(v) {
  if (v == null) return null;
  const t = String(v).trim();
  return t === "" ? null : t;
}

function isDigitsOnly(v) {
  return INT_RE.test(v);
}

function toStrictInt(v) {
  const t = nullIfTrimEmpty(v);
  if (t == null || !isDigitsOnly(t)) return null;
  return Number.parseInt(t, 10);
}

function toBool01(v) {
  const t = nullIfTrimEmpty(v);
  if (t == null) return null;
  if (["1", "true", "True", "Y", "y", "t", "T"].includes(t)) return true;
  if (["0", "false", "False", "N", "n", "f", "F"].includes(t)) return false;
  return null;
}

/**
 * เทียบกับ mssql_be_datetime_to_timestamp:
 * - รับรูป "YYYY-MM-DD..." จาก MSSQL
 * - ถ้าปีเป็น พ.ศ. (ช่วง 2400+) ให้ลบ 543 -> ค.ศ.
 * - ถ้าปีเป็น ค.ศ. อยู่แล้ว ให้คงเดิม
 * - ถ้าวันที่ไม่ valid (เช่น 29 ก.พ. ในปีไม่ leap) ให้คืน null
 * - คืนค่า "YYYY-MM-DD HH:mm:ss" หรือ null
 */
function toPgTimestamp(v) {
  const t = nullIfTrimEmpty(v);
  if (t == null || t.length < 10 || t[4] !== "-") return null;

  const y = Number.parseInt(t.slice(0, 4), 10);
  const m = t.slice(5, 7);
  const d = t.slice(8, 10);
  if (!Number.isFinite(y) || !/^\d{2}$/.test(m) || !/^\d{2}$/.test(d))
    return null;

  const yyyy = y >= 2400 ? y - 543 : y;
  // Validate Gregorian date before formatting for PostgreSQL timestamp.
  const dt = new Date(
    Date.UTC(yyyy, Number.parseInt(m, 10) - 1, Number.parseInt(d, 10)),
  );
  if (
    Number.isNaN(dt.getTime()) ||
    dt.getUTCFullYear() !== yyyy ||
    dt.getUTCMonth() !== Number.parseInt(m, 10) - 1 ||
    dt.getUTCDate() !== Number.parseInt(d, 10)
  ) {
    return null;
  }
  const timeRaw = t.slice(10).trim();
  if (timeRaw === "") return `${yyyy}-${m}-${d} 00:00:00`;

  const timePart = timeRaw.replace("T", " ").replace("Z", "");
  const hh = timePart.slice(0, 2);
  const mi = timePart.slice(3, 5);
  const ss = timePart.slice(6, 8);
  if (!/^\d{2}$/.test(hh) || !/^\d{2}$/.test(mi) || !/^\d{2}$/.test(ss)) {
    return `${yyyy}-${m}-${d} 00:00:00`;
  }
  return `${yyyy}-${m}-${d} ${hh}:${mi}:${ss}`;
}

function toUnixEpochSeconds(v) {
  const ts = toPgTimestamp(v);
  if (ts == null) return null;
  const ms = Date.parse(`${ts.replace(" ", "T")}Z`);
  if (!Number.isFinite(ms)) return null;
  return Math.floor(ms / 1000);
}

/**
 * MobileUpdated จาก MSSQL:
 * - ค่าว่าง / CONVERT(...,126) ได้ "0" หรือ "1" = ไม่มีวันที่อัปเดต → null
 * - ตัวเลขล้วน = unix epoch ที่เก็บในต้นทาง
 * - รูปแบบวันที่ ISO = แปลงเป็น unix epoch
 */
function toMobileUpdatedEpoch(v) {
  const t = nullIfTrimEmpty(v);
  if (t == null || t === "0" || t === "1") return null;
  if (/^-?\d+$/.test(t)) {
    const n = Number.parseInt(t, 10);
    return Number.isFinite(n) ? n : null;
  }
  return toUnixEpochSeconds(v);
}

export function distinctOnNormExamId(mssqlRows) {
  const rowsSorted = [...mssqlRows].sort((a, b) => {
    const ai = toStrictInt(getField(a, "exam_id"));
    const bi = toStrictInt(getField(b, "exam_id"));
    if (ai == null && bi == null) return 0;
    if (ai == null) return 1;
    if (bi == null) return -1;
    return ai - bi;
  });
  const seen = new Map();
  for (const row of rowsSorted) {
    const nExamId = normExamId(getField(row, "exam_id"));
    if (nExamId === "") continue;
    if (!seen.has(nExamId)) seen.set(nExamId, row);
  }
  return Array.from(seen.values());
}

const INSERT_DEFS = [
  ["old_exam_id", "text", (row) => normExamId(getField(row, "exam_id"))],
  ["old_pid", "text", (row) => nullIfTrimEmpty(normPid(getField(row, "pid")))],
  ["patient", "int4", (_row, ctx) => ctx.patientId],
  [
    "exam_date",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "exam_date")),
  ],
  [
    "last_saved_at",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "exam_date")),
  ],
  [
    "tech_login_name",
    "text",
    (row) => nullIfTrimEmpty(getField(row, "tech_login_name")),
  ],
  ["mobile", "boolean", (row) => toBool01(getField(row, "mobile"))],
  [
    "mobile_update",
    "boolean",
    (row) => toBool01(getField(row, "mobile_update")),
  ],
  [
    "menstruation_age",
    "text",
    (row) => nullIfTrimEmpty(getField(row, "menstruation_age")),
  ],
  [
    "menopause_age",
    "text",
    (row) => nullIfTrimEmpty(getField(row, "menopause_age")),
  ],
  [
    "first_pregnancy_age",
    "text",
    (row) => nullIfTrimEmpty(getField(row, "first_pregnancy_age")),
  ],
  [
    "num_pregnancy",
    "text",
    (row) => nullIfTrimEmpty(getField(row, "num_pregnancy")),
  ],
  ["cont_use", "boolean", (row) => toBool01(getField(row, "cont_use"))],
  ["cont_yrs", "text", (row) => nullIfTrimEmpty(getField(row, "cont_yrs"))],
  ["hormone_use", "boolean", (row) => toBool01(getField(row, "hormone_use"))],
  [
    "hormone_yrs",
    "text",
    (row) => nullIfTrimEmpty(getField(row, "hormone_yrs")),
  ],
  ["hysterectomy", "boolean", (row) => toBool01(getField(row, "hysterectomy"))],
  [
    "ovaries_removed",
    "boolean",
    (row) => toBool01(getField(row, "ovaries_removed")),
  ],
  ["pregnant", "boolean", (row) => toBool01(getField(row, "pragnant"))],
  ["referring_md", "int4", (row) => toStrictInt(getField(row, "referring_md"))],
  [
    "referring_hospital",
    "text",
    (row) => nullIfTrimEmpty(getField(row, "referring_hospital")),
  ],
  [
    "prev_mammo_date",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "prev_mammo_date")),
  ],
  [
    "prev_mammo_loc",
    "text",
    (row) => nullIfTrimEmpty(getField(row, "prev_mammo_loc")),
  ],
  [
    "sister_cancer_age",
    "text",
    (row) => nullIfTrimEmpty(getField(row, "sister_cancer_age")),
  ],
  [
    "mother_cancer_age",
    "text",
    (row) => nullIfTrimEmpty(getField(row, "mother_cancer_age")),
  ],
  [
    "grandmother_cancer_age",
    "text",
    (row) => nullIfTrimEmpty(getField(row, "grandmother_cancer_age")),
  ],
  [
    "other_cancer_age",
    "text",
    (row) => nullIfTrimEmpty(getField(row, "other_cancer_age")),
  ],
  [
    "biopsy_l_date",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "biopsy_l_date")),
  ],
  [
    "biopsy_r_date",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "biopsy_r_date")),
  ],
  [
    "chemo_l_date",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "chemo_l_date")),
  ],
  [
    "chemo_r_date",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "chemo_r_date")),
  ],
  [
    "cyst_l_date",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "cyst_l_date")),
  ],
  [
    "cyst_r_date",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "cyst_r_date")),
  ],
  [
    "irr_l_date",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "irr_l_date")),
  ],
  [
    "irr_r_date",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "irr_r_date")),
  ],
  [
    "lump_l_date",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "lump_l_date")),
  ],
  [
    "lump_r_date",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "lump_r_date")),
  ],
  [
    "mast_l_date",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "mast_l_date")),
  ],
  [
    "mast_r_date",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "mast_r_date")),
  ],
  [
    "rad_l_date",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "rad_l_date")),
  ],
  [
    "rad_r_date",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "rad_r_date")),
  ],
  [
    "num_left_mass",
    "text",
    (row) => nullIfTrimEmpty(getField(row, "num_left_mass")),
  ],
  [
    "num_right_mass",
    "text",
    (row) => nullIfTrimEmpty(getField(row, "num_right_mass")),
  ],
  ["lnwn", "boolean", (row) => toBool01(getField(row, "lnwn"))],
  ["lnww", "boolean", (row) => toBool01(getField(row, "lnww"))],
  ["ln", "boolean", (row) => toBool01(getField(row, "ln"))],
  ["lnen", "boolean", (row) => toBool01(getField(row, "lnen"))],
  ["lnee", "boolean", (row) => toBool01(getField(row, "lnee"))],
  ["le", "boolean", (row) => toBool01(getField(row, "le"))],
  ["lm", "boolean", (row) => toBool01(getField(row, "lm"))],
  ["lw", "boolean", (row) => toBool01(getField(row, "lw"))],
  ["lsws", "boolean", (row) => toBool01(getField(row, "lsws"))],
  ["lsww", "boolean", (row) => toBool01(getField(row, "lsww"))],
  ["ls", "boolean", (row) => toBool01(getField(row, "ls"))],
  ["lses", "boolean", (row) => toBool01(getField(row, "lses"))],
  ["lsee", "boolean", (row) => toBool01(getField(row, "lsee"))],
  ["rnwn", "boolean", (row) => toBool01(getField(row, "rnwn"))],
  ["rnww", "boolean", (row) => toBool01(getField(row, "rnww"))],
  ["rn", "boolean", (row) => toBool01(getField(row, "rn"))],
  ["rnen", "boolean", (row) => toBool01(getField(row, "rnen"))],
  ["rnee", "boolean", (row) => toBool01(getField(row, "rnee"))],
  ["re", "boolean", (row) => toBool01(getField(row, "re"))],
  ["rm", "boolean", (row) => toBool01(getField(row, "rm"))],
  ["rw", "boolean", (row) => toBool01(getField(row, "rw"))],
  ["rsws", "boolean", (row) => toBool01(getField(row, "rsws"))],
  ["rsww", "boolean", (row) => toBool01(getField(row, "rsww"))],
  ["rs", "boolean", (row) => toBool01(getField(row, "rs"))],
  ["rses", "boolean", (row) => toBool01(getField(row, "rses"))],
  ["rsee", "boolean", (row) => toBool01(getField(row, "rsee"))],
  ["lother", "boolean", (row) => toBool01(getField(row, "lother"))],
  ["rother", "boolean", (row) => toBool01(getField(row, "rother"))],
  ["l_axillar", "boolean", (row) => toBool01(getField(row, "l_axillar"))],
  ["r_axillar", "boolean", (row) => toBool01(getField(row, "r_axillar"))],
  ["exam_reason", "int4", (row) => toStrictInt(getField(row, "exam_reason"))],
  [
    "exam_reason_text",
    "text",
    (row) => nullIfTrimEmpty(getField(row, "exam_reason_text")),
  ],
  [
    "exam_reason_memotext",
    "text",
    (row) => nullIfTrimEmpty(getField(row, "exam_reason_memotext")),
  ],
  [
    "pain_l_duration",
    "text",
    (row) => nullIfTrimEmpty(getField(row, "pain_l_duration")),
  ],
  [
    "pain_r_duration",
    "text",
    (row) => nullIfTrimEmpty(getField(row, "pain_r_duration")),
  ],
  [
    "mobile_updated",
    "int4",
    (row) => toMobileUpdatedEpoch(getField(row, "mobile_updated")),
  ],
  ["mobile_loc", "int4", (row) => toStrictInt(getField(row, "mobile_loc"))],
  // relation -> public.mobile_location: mobile_loc คือ id ระบบเก่า = mobile_location.old_id
  ["mobile_location", "int4", (_row, ctx) => ctx.mobileLocationId],
  [
    "bct_l_date",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "bct_l_date")),
  ],
  [
    "bct_r_date",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "bct_r_date")),
  ],
  [
    "patient_cancer_age",
    "int4",
    (row) => toStrictInt(getField(row, "patient_cancer_age")),
  ],
  [
    "daughter_cancer_age",
    "text",
    (row) => nullIfTrimEmpty(getField(row, "daughter_cancer_age")),
  ],
  [
    "daughter_cancer_age_more",
    "boolean",
    (row) => toBool01(getField(row, "daughter_cancer_age_more")),
  ],
  [
    "sister_cancer_age_more",
    "boolean",
    (row) => toBool01(getField(row, "sister_cancer_age_more")),
  ],
  [
    "other_cancer_age_more",
    "boolean",
    (row) => toBool01(getField(row, "other_cancer_age_more")),
  ],
  [
    "stophormone_yrs",
    "text",
    (row) => nullIfTrimEmpty(getField(row, "stophormone_yrs")),
  ],
  [
    "ca_hormone_use",
    "boolean",
    (row) => toBool01(getField(row, "ca_hormone_use")),
  ],
  [
    "ca_hormone_yrs",
    "text",
    (row) => nullIfTrimEmpty(getField(row, "ca_hormone_yrs")),
  ],
  [
    "stop_ca_hormone_yrs",
    "text",
    (row) => nullIfTrimEmpty(getField(row, "stop_ca_hormone_yrs")),
  ],
  [
    "stop_contr_yrs",
    "text",
    (row) => nullIfTrimEmpty(getField(row, "stop_contr_yrs")),
  ],
  [
    "rm_l_date",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "rm_l_date")),
  ],
  [
    "rm_r_date",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "rm_r_date")),
  ],
  [
    "ri_l_date",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "ri_l_date")),
  ],
  [
    "ri_r_date",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "ri_r_date")),
  ],
  [
    "fna_l_date",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "fna_l_date")),
  ],
  [
    "fna_r_date",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "fna_r_date")),
  ],
  [
    "fnx_l_date",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "fnx_l_date")),
  ],
  [
    "fnx_r_date",
    "timestamp",
    (row) => toPgTimestamp(getField(row, "fnx_r_date")),
  ],
  [
    "send_exam_login_name",
    "text",
    (row) => nullIfTrimEmpty(getField(row, "send_exam_login_name")),
  ],
  ["appointment", "int4", (_row, ctx) => ctx.appointmentId],
];

/** คีย์ MSSQL สำหรับแต่ละคอลัมน์ปลายทาง (ค่าเริ่มต้น = ชื่อคอลัมน์เดียวกัน) */
const EXAMINATION_MSSQL_SOURCE = {
  old_exam_id: "exam_id",
  old_pid: "pid",
  patient: "pid",
  pregnant: "pragnant",
  appointment: "schedule_id",
  mobile_location: "mobile_loc",
};

function mssqlSourceKey(pgColumn) {
  return EXAMINATION_MSSQL_SOURCE[pgColumn] ?? pgColumn;
}

function sourceRawNonempty(v) {
  if (v == null) return false;
  return (
    String(v)
      .replace(/^\uFEFF/, "")
      .trim() !== ""
  );
}

function sortExamIds(ids) {
  const out = [...ids];
  out.sort((a, b) => {
    try {
      const aa = BigInt(a);
      const bb = BigInt(b);
      return aa < bb ? -1 : aa > bb ? 1 : 0;
    } catch {
      return String(a).localeCompare(String(b));
    }
  });
  return out;
}

/**
 * ตรวจทุกฟิลด์ที่จะ insert: แหล่งมีค่าแต่แมปไม่ได้ / FK ไม่ตรง / parse ล้มเหลว
 * @returns {{ field: string, reason: string, message: string, source_raw: unknown, mapped: unknown, detail?: object }[]}
 */
function collectExaminationFieldIssues({
  row,
  context,
  mappedByName,
  patientCol,
}) {
  const issues = [];
  const patientField = patientCol === "patient_id" ? "patient_id" : "patient";

  const pidRaw = getField(row, "pid");
  if (normPid(pidRaw) !== "" && context.patientId == null) {
    issues.push({
      field: patientField,
      reason: "patient_not_resolved",
      message: "มี pid ในแหล่งข้อมูล แต่ไม่พบใน public.patient_info",
      source_raw: pidRaw,
      mapped: mappedByName.get("patient") ?? null,
    });
  }

  const schedRaw = getField(row, "schedule_id");
  const schedInt = toStrictInt(schedRaw);
  if (schedInt != null && context.appointmentId == null) {
    issues.push({
      field: "appointment",
      reason: "appointment_not_resolved",
      message: "มี schedule_id แต่ไม่พบ appointment.old_db_id ที่ตรงกัน",
      source_raw: schedRaw,
      mapped: mappedByName.get("appointment") ?? null,
    });
  }

  const mobileLocRaw = getField(row, "mobile_loc");
  const mobileLocInt = toStrictInt(mobileLocRaw);
  // 0 = ไม่ได้ออกหน่วย (ค่า sentinel ของระบบเก่า) ไม่ใช่ id ที่หาไม่เจอ
  if (
    mobileLocInt != null &&
    mobileLocInt > 0 &&
    context.mobileLocationId == null
  ) {
    issues.push({
      field: "mobile_location",
      reason: "mobile_location_not_resolved",
      message: "มี Mobile_Loc แต่ไม่พบ mobile_location.old_id ที่ตรงกัน",
      source_raw: mobileLocRaw,
      mapped: mappedByName.get("mobile_location") ?? null,
    });
  }

  const skipGeneric = new Set([
    "patient",
    "appointment",
    "referring_md",
    "old_exam_id",
    "old_pid",
    "mobile_location",
  ]);

  for (const [col, pgType] of INSERT_DEFS) {
    if (skipGeneric.has(col)) continue;

    const srcKey = mssqlSourceKey(col);
    const srcRaw = getField(row, srcKey);
    const mapped = mappedByName.get(col);

    if (pgType === "timestamp" && sourceRawNonempty(srcRaw) && mapped == null) {
      issues.push({
        field: col,
        reason: "timestamp_parse_failed",
        message: "วันที่/เวลาในแหล่งข้อมูลแปลงไม่ได้",
        source_raw: srcRaw,
        mapped: null,
      });
      continue;
    }

    if (pgType === "boolean" && sourceRawNonempty(srcRaw) && mapped == null) {
      issues.push({
        field: col,
        reason: "boolean_parse_failed",
        message:
          "ค่า boolean ในแหล่งข้อมูลไม่รู้จัก (ไม่ใช่ 0/1/Y/N/true/false ฯลฯ)",
        source_raw: srcRaw,
        mapped: null,
      });
      continue;
    }

    if (pgType === "int4" && col === "mobile_updated") {
      const sentinel = ["0", "1"].includes(String(srcRaw ?? "").trim());
      if (sourceRawNonempty(srcRaw) && mapped == null && !sentinel) {
        issues.push({
          field: col,
          reason: "epoch_parse_failed",
          message: "ค่า mobile_updated แปลงเป็น unix epoch ไม่ได้",
          source_raw: srcRaw,
          mapped: null,
        });
      }
      continue;
    }

    if (pgType === "int4" && sourceRawNonempty(srcRaw) && mapped == null) {
      issues.push({
        field: col,
        reason: "integer_parse_failed",
        message: "ค่าตัวเลขในแหล่งข้อมูลไม่ใช่จำนวนเต็มที่ถูกต้อง",
        source_raw: srcRaw,
        mapped: null,
      });
    }
  }

  return issues;
}

function buildFieldIssueSummary(recordIssues) {
  /** @type {Record<string, Record<string, number>>} */
  const summaryByField = {};
  /** @type {Record<string, number>} */
  const summaryByReason = {};

  for (const rec of recordIssues) {
    for (const fi of rec.fieldIssues ?? []) {
      const f = fi.field;
      const r = fi.reason;
      if (!summaryByField[f]) summaryByField[f] = {};
      summaryByField[f][r] = (summaryByField[f][r] ?? 0) + 1;
      summaryByReason[r] = (summaryByReason[r] ?? 0) + 1;
    }
  }
  return { summaryByField, summaryByReason };
}

/** สะสม field issues จากทุก chunk ก่อนเขียนไฟล์เดียวตอนจบ migration */
export function createFieldIssueAccumulator() {
  return {
    /** @type {Map<string, object>} */
    recordsByExamId: new Map(),
    totalFieldIssueCount: 0,
    referringNullified: 0,
    rowsInserted: 0,
    masterLoadError: null,
  };
}

export function mergeFieldIssueChunk(accumulator, chunkResult) {
  if (!accumulator || !chunkResult) return;
  const fi = chunkResult.fieldIssues;
  if (!fi) return;
  accumulator.totalFieldIssueCount += fi.totalFieldIssueCount ?? 0;
  accumulator.referringNullified += fi.referringNullified ?? 0;
  accumulator.rowsInserted += fi.rowsInserted ?? 0;
  if (fi.masterLoadError) accumulator.masterLoadError = fi.masterLoadError;
  for (const rec of fi.records ?? []) {
    const id = String(rec.exam_id);
    const prev = accumulator.recordsByExamId.get(id);
    if (prev) {
      prev.fieldIssues.push(...(rec.fieldIssues ?? []));
    } else {
      accumulator.recordsByExamId.set(id, {
        ...rec,
        fieldIssues: [...(rec.fieldIssues ?? [])],
      });
    }
  }
}

/**
 * เขียน log แบบ summary (อ่านง่าย) + records ครบทุก exam_id (คีย์ = exam_id)
 * ใช้ stream เพื่อไม่สร้าง string ยักษ์ใน memory
 */
export function writeFieldIssueLogFile(logPath, payload) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const fd = fs.openSync(logPath, "w");
  try {
    const head = {
      type: payload.type,
      generatedAt: payload.generatedAt,
      migrationKey: payload.migrationKey,
      summary: payload.summary,
    };
    const headJson = JSON.stringify(head, null, 2);
    fs.writeSync(fd, `${headJson.slice(0, -1)},\n  "records": {\n`);

    const keys = sortExamIds(Object.keys(payload.records ?? {}));
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const recJson = JSON.stringify(payload.records[k]);
      const suffix = i < keys.length - 1 ? ",\n" : "\n";
      fs.writeSync(fd, `    ${JSON.stringify(k)}: ${recJson}${suffix}`);
    }
    fs.writeSync(fd, "  }\n}\n");
  } finally {
    fs.closeSync(fd);
  }
}

export function buildFieldIssueLogPayload(accumulator, options = {}) {
  const allRecords = [...accumulator.recordsByExamId.values()];
  const { summaryByField, summaryByReason } =
    buildFieldIssueSummary(allRecords);

  /** @type {Record<string, object>} exam_id -> รายละเอียดปัญหา (แทน failedExamIds แยก) */
  const records = {};
  for (const rec of allRecords) {
    const id = String(rec.exam_id);
    records[id] = {
      exam_id: id,
      exam_id_raw: rec.exam_id_raw ?? id,
      schedule_id: rec.schedule_id ?? null,
      appointment_id: rec.appointment_id ?? null,
      patient_id: rec.patient_id ?? null,
      fieldIssues: rec.fieldIssues ?? [],
    };
  }

  return {
    type: "examination_field_issues",
    generatedAt: new Date().toISOString(),
    migrationKey: options.migrationKey ?? null,
    summary: {
      affectedRecordCount: allRecords.length,
      totalFieldIssueCount: accumulator.totalFieldIssueCount,
      rowsInserted: accumulator.rowsInserted,
      referringNullified: accumulator.referringNullified,
      masterLoadError: accumulator.masterLoadError,
      byField: summaryByField,
      byReason: summaryByReason,
    },
    records,
  };
}

function assertStagingFromClause(stagingFromClause) {
  const t = String(stagingFromClause ?? "").trim();
  if (!/^\w+\.\w+$/.test(t)) {
    throw new Error(
      `examination post-load: staging ต้องเป็น schema.table (a-z, 0-9, _): ได้ "${stagingFromClause}"`,
    );
  }
  return t;
}

let cachedPublicExaminationPatientCol = null;

/**
 * Django/Postgres มักใช้ patient_id; โมเดลเก่าใช้ patient — สอบถาม information_schema
 */
export async function resolvePublicExaminationPatientColumn(pgClient) {
  if (cachedPublicExaminationPatientCol)
    return cachedPublicExaminationPatientCol;
  const r = await pgClient.query(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'examination'
       AND column_name IN ('patient_id', 'patient')
     ORDER BY CASE column_name
       WHEN 'patient_id' THEN 0
       WHEN 'patient' THEN 1
     END
     LIMIT 1`,
  );
  if (r.rows.length === 0) {
    cachedPublicExaminationPatientCol = "patient";
  } else {
    cachedPublicExaminationPatientCol = r.rows[0].column_name;
  }
  return cachedPublicExaminationPatientCol;
}

/** ตารางว่าง → id ถัดไปเริ่มที่ 1 (แบบ appointment/billing) */
export async function resetExaminationIdSequenceIfEmpty(pgClient) {
  await pgClient.query(`
    WITH cnt AS (
      SELECT COUNT(*)::bigint AS c FROM public.examination
    )
    SELECT setval(
      pg_get_serial_sequence('public.examination', 'id'),
      1,
      false
    )
    FROM cnt
    WHERE cnt.c = 0
      AND pg_get_serial_sequence('public.examination', 'id') IS NOT NULL;
  `);
}

/** @returns {Promise<number>} */
export async function countExaminationTargetRows(pgClient) {
  const r = await pgClient.query(
    "SELECT COUNT(*)::bigint AS c FROM public.examination",
  );
  return Number(r.rows[0]?.c ?? 0);
}

export async function syncExaminationIdSequenceOnce(pgClient) {
  await pgClient.query(`
    SELECT setval(
      pg_get_serial_sequence('public.examination', 'id'),
      COALESCE((SELECT MAX(id) + 1 FROM public.examination), 1),
      false
    )
    WHERE pg_get_serial_sequence('public.examination', 'id') IS NOT NULL;
  `);
}

/**
 * id ของ public.mobile_location ต่อ old_id (= [Mobile_Loc] ของ MSSQL)
 * ตาราง lookup หลักร้อยแถว — โหลดใหม่ทุก chunk ให้ได้แถวที่ step 0 เพิ่งเพิ่มเข้ามาด้วย
 * ไม่มีตาราง mobile_location (ยังไม่ได้ migrate) = แมปไม่ได้ ปล่อย null ทั้งชุด
 */
async function loadMobileLocationIdByOldId(pgClient) {
  const map = new Map();
  const exists = await pgClient.query(
    "SELECT to_regclass('public.mobile_location') IS NOT NULL AS ok",
  );
  if (exists.rows[0]?.ok !== true) return map;
  const { rows } = await pgClient.query(
    `SELECT id, old_id FROM public.mobile_location WHERE old_id IS NOT NULL ORDER BY id`,
  );
  for (const r of rows) {
    const k = String(r.old_id);
    if (!map.has(k)) map.set(k, r.id);
  }
  return map;
}

/** [Mobile_Loc] -> mobile_location.id ; 0 / ว่าง / ไม่เจอ = null */
function resolveMobileLocationId(idByOldId, mobileLocRaw) {
  const n = toStrictInt(mobileLocRaw);
  if (n == null || n <= 0) return null;
  return idByOldId.get(String(n)) ?? null;
}

/**
 * เติม examination.mobile_location ให้แถวที่ migrate ไปก่อนหน้า (ตอนยังไม่มีฟิลด์นี้)
 * เติมเฉพาะแถวที่ยังว่าง — ค่าที่คนตั้งไว้ในระบบใหม่ไม่ถูกแตะ
 */
export async function backfillExaminationMobileLocation(pgClient) {
  const ready = await pgClient.query(`
    SELECT
      to_regclass('public.mobile_location') IS NOT NULL AS has_table,
      EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'examination'
          AND column_name = 'mobile_location'
      ) AS has_column
  `);
  if (ready.rows[0]?.has_table !== true || ready.rows[0]?.has_column !== true) {
    return { rowsFilled: 0, skipped: true };
  }
  const r = await pgClient.query(`
    UPDATE public.examination AS t
    SET mobile_location = m.id
    FROM public.mobile_location m
    WHERE t.mobile_location IS NULL
      AND t.mobile_loc IS NOT NULL
      AND t.mobile_loc > 0
      AND m.old_id = t.mobile_loc
  `);
  return { rowsFilled: r.rowCount ?? 0, skipped: false };
}

/**
 * ท้าย job: นัดที่ migrate แล้วยังเป็น "ยังไม่ถึงเวลานัด/ยังไม่มา" แต่ต้นทางมี exam ของนัดนั้นแล้ว → "เสร็จสิ้น"
 * (นัดที่ migrate ตอนยังไม่ถึงวัน แล้วรอบถัดไปมี exam) — สถานะอื่นไม่แตะ
 * นัดที่ไม่มี exam ปล่อยให้ flow ไม่มาตามนัดของระบบใหม่จัดการเอง
 * @returns {Promise<number>} จำนวนนัดที่เปลี่ยนสถานะ
 */
export async function completeAppointmentsWithMigratedExam(pgClient) {
  const upd = await pgClient.query(
    `
    UPDATE public.appointment AS a
    SET appointment_status = $1
    WHERE a.appointment_status = $2
      AND a.old_db_id IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.examination e
        WHERE e.appointment = a.id
          AND e.old_exam_id IS NOT NULL
      )
    `,
    [APPOINTMENT_STATUS_COMPLETED, APPOINTMENT_STATUS_NOT_YET],
  );
  return upd.rowCount ?? 0;
}

/**
 * ท้าย job: คนไข้ที่มี exam ย้ายมาจากระบบเก่า → patient_info.patient_category = "2" (เก่า)
 * คนที่ยังไม่เคยตรวจคงค่า default "1" (ใหม่) — ไม่เปลี่ยนเก่ากลับเป็นใหม่ เพราะ flow ของระบบใหม่ตั้งเป็นเก่าหลังชำระเงิน
 * นับเฉพาะ exam ที่มี old_exam_id: exam ที่สร้างให้นัด BX / ของระบบใหม่ คนไข้อาจยังไม่ได้ตรวจจริง
 * @returns {Promise<number>} จำนวนคนไข้ที่เปลี่ยน
 */
export async function markPatientsWithMigratedExamAsOld(pgClient) {
  const patientCol = await resolvePublicExaminationPatientColumn(pgClient);
  const upd = await pgClient.query(`
    UPDATE public.patient_info AS p
    SET patient_category = '2'
    WHERE p.patient_category IS DISTINCT FROM '2'
      AND EXISTS (
        SELECT 1 FROM public.examination e
        WHERE e.${patientCol} = p.id
          AND e.old_exam_id IS NOT NULL
      )
  `);
  return upd.rowCount ?? 0;
}

let cachedAppointmentPatientColForExam;

/**
 * คอลัมน์ FK -> patient ใน public.appointment (Directus: patient_info / patient / patient_id)
 * ใช้ตอน fallback จับคู่ appointment จาก pid ของ examination
 */
async function resolveAppointmentPatientColumn(pgClient) {
  if (cachedAppointmentPatientColForExam !== undefined) {
    return cachedAppointmentPatientColForExam;
  }
  const r = await pgClient.query(`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'appointment'
      AND column_name IN ('patient', 'patient_info', 'patient_id')
    ORDER BY CASE column_name
      WHEN 'patient_info' THEN 0
      WHEN 'patient' THEN 1
      WHEN 'patient_id' THEN 2
      ELSE 99
    END
    LIMIT 1
  `);
  cachedAppointmentPatientColForExam = r.rows?.[0]?.column_name ?? null;
  return cachedAppointmentPatientColForExam;
}

/**
 * สร้าง index สำหรับ fallback: appointment ที่มี appointment_datetime (ไม่ใช่ placeholder)
 * ของ patient ที่ต้องใช้ จัดกลุ่มด้วย `${patient_id}:${วันที่ YYYY-MM-DD ค.ศ.}` (ไม่รวมเวลา)
 * @returns {Promise<Map<string, number[]>>}
 */
async function buildFallbackAppointmentIndex(pgClient, rows, mssqlUToPatient) {
  /** เก็บเฉพาะ patient ที่มีแถว schedule_id เป็น null และ exam_date แปลงได้ */
  const patientIds = new Set();
  for (const row of rows) {
    if (toStrictInt(getField(row, "schedule_id")) != null) continue;
    const u = String(getField(row, "exam_id") ?? "");
    const patientId = mssqlUToPatient.get(u) ?? null;
    if (patientId == null) continue;
    if (toPgTimestamp(getField(row, "exam_date")) == null) continue;
    patientIds.add(Number(patientId));
  }
  if (patientIds.size === 0) return new Map();

  const patientCol = await resolveAppointmentPatientColumn(pgClient);
  if (patientCol == null) return new Map();

  // patientCol มาจาก IN-list ที่กำหนดตายตัว จึงปลอดภัยที่จะ interpolate
  // จับคู่ด้วยวันที่ (ปี+เดือน+วัน) ไม่รวมเวลา → cast เป็น ::date แล้วเก็บเป็น YYYY-MM-DD
  const { rows: apptRows } = await pgClient.query(
    `SELECT id,
            "${patientCol}"::int AS patient_id,
            to_char(appointment_datetime::date, 'YYYY-MM-DD') AS ymd
     FROM public.appointment
     WHERE "${patientCol}" = ANY($1::int[])
       AND appointment_datetime IS NOT NULL`,
    [[...patientIds]],
  );

  const index = new Map();
  for (const r of apptRows) {
    if (r.patient_id == null || r.ymd == null) continue;
    const key = `${r.patient_id}:${r.ymd}`;
    let arr = index.get(key);
    if (!arr) {
      arr = [];
      index.set(key, arr);
    }
    arr.push(Number(r.id));
  }
  return index;
}

/**
 * เลือก appointment.id จาก index ด้วย patient + วันที่ (ปี+เดือน+วัน ค.ศ.) ของ exam_date
 * ไม่สนเวลา; ถ้าวันเดียวกันมีหลายนัด เลือก id น้อยสุดเพื่อความ deterministic
 * @returns {number|null}
 */
export function pickFallbackAppointmentId(index, patientId, examTs) {
  if (patientId == null || examTs == null) return null;
  const ymd = examTs.slice(0, 10); // "YYYY-MM-DD" (exam_date เป็น ค.ศ. หลัง toPgTimestamp)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return null;

  const ids = index.get(`${Number(patientId)}:${ymd}`);
  if (!ids || ids.length === 0) return null;

  let best = ids[0];
  for (const id of ids) {
    if (id < best) best = id;
  }
  return best;
}

/**
 * จับ patient จากข้อมูลบน staging ที่ load ลง PG จริง (ตรงกับ unnest) แทน in-memory จาก mssql
 * เพื่อไม่เสีย key เวลา pid รูปแบบ/ชนิดต่างจาก getField+String
 */
export async function runExaminationChunkPostLoad(
  pgClient,
  mssqlRows,
  stagingFromClause = "migrate_stg.examination_mssql",
  options = {},
) {
  const verbose = options.verbose === true;
  const log = (msg) => {
    if (verbose) console.error(msg);
  };

  const failingExamIdSet = new Set();
  let totalFieldIssueCount = 0;
  /** @type {Map<string, { exam_id: string, exam_id_raw: string, schedule_id: number|null, appointment_id: number|null, patient_id: number|null, fieldIssues: any[] }>} */
  const recordsWithIssues = new Map();

  function recordRowFieldIssues(examId, meta, fieldIssues) {
    if (fieldIssues.length === 0) return;
    failingExamIdSet.add(examId);
    totalFieldIssueCount += fieldIssues.length;

    let rec = recordsWithIssues.get(examId);
    if (!rec) {
      rec = {
        exam_id: examId,
        exam_id_raw: meta.examIdRaw,
        schedule_id: meta.scheduleId,
        appointment_id: meta.appointmentId,
        patient_id: meta.patientId,
        fieldIssues: [],
      };
      recordsWithIssues.set(examId, rec);
    }
    rec.fieldIssues.push(...fieldIssues);
  }

  const stg = assertStagingFromClause(stagingFromClause);
  const rows = distinctOnNormExamId(mssqlRows);
  if (rows.length === 0) {
    return { failedExamIds: [], fieldIssues: null };
  }

  const migrateRowMode = options.migrateRowMode ?? "overwrite";

  const examIds = rows
    .map((r) => normExamId(getField(r, "exam_id")))
    .filter((id) => id !== "" && isDigitsOnly(id));

  if (examIds.length === 0) {
    return { failedExamIds: [], fieldIssues: null };
  }

  const chunkPids = rows
    .map((r) => normPid(getField(r, "pid")))
    .filter((p) => p !== "");
  await ensurePlaceholderPatientInfo(pgClient, chunkPids);

  const mssqlExamU = rows.map((r) => String(getField(r, "exam_id") ?? ""));
  const { rows: stgCountRow } = await pgClient.query(
    `SELECT count(*)::int AS c FROM ${stg} s`,
  );
  const stgC = stgCountRow[0]?.c ?? 0;

  /**
   * unnest(ค่า exam จาก mssql) JOIN staging ด้วย norm_exam_id — รองรับกรณี String(mssql) กับ s.exam_id
   * (หลัง toStr ใน migrate) ไม่เหมือนกันทีละอักขระ
   */
  const bridgeRes = await pgClient.query(
    `SELECT DISTINCT ON (m.u)
       m.u::text AS u,
       p.id AS patient_id
     FROM unnest($1::text[]) AS m(u)
     INNER JOIN ${stg} s
       ON NULLIF(migrate_stg.norm_exam_id(m.u::text), '')::text
          = NULLIF(migrate_stg.norm_exam_id(s.exam_id::text), '')::text
     LEFT JOIN LATERAL (
       SELECT p.id
       FROM public.patient_info p
       WHERE ${patientPidMatchSql("p", STG_NORM_PID_SQL, { includeOldDbId: false })}
       ORDER BY ${patientPidPreferenceOrderSql("p", STG_NORM_PID_SQL)}
       LIMIT 1
     ) p ON TRUE
     WHERE NULLIF(migrate_stg.norm_exam_id(m.u::text), '')::text ~ '^[0-9]+$'
     ORDER BY m.u, s.exam_id`,
    [mssqlExamU],
  );
  const mssqlUToPatient = new Map(
    bridgeRes.rows.map((r) => [r.u, r.patient_id]),
  );
  const withPatient = bridgeRes.rows.filter((r) => r.patient_id != null).length;
  const withoutPatient = mssqlUToPatient.size - withPatient;
  if (mssqlUToPatient.size === 0 && stgC > 0) {
    log(
      `>>> [examination] post-load: มี staging ${stgC} แต่ bridge mssql↔stg ไม่ได้ mapping (ตรวจ exam_id ตรง staging หรือยัง)`,
    );
  } else {
    log(
      `>>> [examination] post-load: staging ${stgC} แถว, bridge ได้ ${mssqlUToPatient.size} ราย (patient_info ตรง ${withPatient} ราย, ไม่ตรง/ว่าง ${withoutPatient} ราย — ยัง insert examination โดย patient=null ได้)`,
    );
  }

  const patientCol = await resolvePublicExaminationPatientColumn(pgClient);
  if (patientCol !== "patient") {
    log(
      `>>> [examination] post-load: ตาราง public.examination ใช้คอลัมน์ \`${patientCol}\` แทน \`patient\` — insert อัปเดตให้ตรงฐาน`,
    );
  }

  /** Schedule_ID จาก MSSQL อยู่ที่ appointment.old_db_id; id เป็น serial ไม่เท่า schedule เสมอ */
  const scheduleKeys = Array.from(
    new Set(
      rows
        .map((r) => {
          const n = toStrictInt(getField(r, "schedule_id"));
          return n == null ? null : String(n);
        })
        .filter((k) => k != null),
    ),
  );

  await ensurePlaceholderAppointment(pgClient, scheduleKeys);

  const scheduleKeyToAppointmentId = new Map();
  if (scheduleKeys.length > 0) {
    // old_db_id เดียวกันอาจมีทั้ง placeholder และนัดจริง (ข้อมูลเก่า) — เลือกนัดจริงก่อน แล้ว id น้อยสุด
    const { rows: apptRows } = await pgClient.query(
      `SELECT id, btrim(old_db_id::text) AS k
       FROM public.appointment
       WHERE btrim(old_db_id::text) = ANY($1::text[])
       ORDER BY CASE WHEN COALESCE(first_name, '') = $2 THEN 1 ELSE 0 END, id`,
      [scheduleKeys, PLACEHOLDER_APPOINTMENT_FIRST_NAME],
    );
    for (const r of apptRows) {
      const k = r.k == null ? "" : String(r.k);
      if (k !== "" && !scheduleKeyToAppointmentId.has(k))
        scheduleKeyToAppointmentId.set(k, r.id);
    }
  }

  // overwrite mode: คง `id` เดิมของแถวที่มีอยู่ โดยไม่ใช้ DELETE+INSERT
  // (ถ้าแถวเก่าอยู่แล้ว เราจะ UPDATE ด้วย `old_exam_id`; ถ้าไม่มีก็ INSERT ใหม่)

  const referringIdx = INSERT_DEFS.findIndex(
    ([name]) => name === "referring_md",
  );
  const chunkReferringNames = rows.map((r) => getField(r, "referring_md"));
  const referringIdByFullname = await ensureReferringMdByFullnames(
    pgClient,
    chunkReferringNames,
  );

  // Fallback: แถวที่ schedule_id เป็น null → จับคู่ appointment จาก pid + วันที่ (ปี+เดือน+วัน) ของ exam_date
  const fallbackAppointmentByPatientDate = await buildFallbackAppointmentIndex(
    pgClient,
    rows,
    mssqlUToPatient,
  );
  let fallbackAppointmentResolved = 0;

  const mobileLocationIdByOldId = await loadMobileLocationIdByOldId(pgClient);
  let mobileLocationUnresolved = 0;

  const arrays = INSERT_DEFS.map(() => []);
  const insertedExamIds = [];
  /** นัดที่ exam ชี้ + คนไข้ของ exam — นัดที่ยังผูกคนไข้ K ย้ายไปคนไข้จริงหลังเขียน exam */
  const appointmentPatientPairs = [];
  // ประกาศก่อน return แรก — buildChunkFieldIssueResult อ่านค่านี้
  let kRelink = { relinked: 0, kIds: [] };

  for (const row of rows) {
    const examId = normExamId(getField(row, "exam_id"));
    const u = String(getField(row, "exam_id") ?? "");

    if (examId === "" || !isDigitsOnly(examId)) {
      if (sourceRawNonempty(getField(row, "exam_id"))) {
        const badId = String(getField(row, "exam_id") ?? "").trim();
        recordRowFieldIssues(
          badId || "(empty)",
          {
            examIdRaw: u,
            scheduleId: toStrictInt(getField(row, "schedule_id")),
            appointmentId: null,
            patientId: null,
          },
          [
            {
              field: "old_exam_id",
              reason: "invalid_exam_id",
              message: "exam_id ในแหล่งข้อมูลไม่ใช่ตัวเลขที่ใช้ migrate ได้",
              source_raw: getField(row, "exam_id"),
              mapped: null,
            },
          ],
        );
      }
      continue;
    }

    const patientId = mssqlUToPatient.get(u) ?? null;
    const scheduleId = toStrictInt(getField(row, "schedule_id"));
    const scheduleKey = scheduleId == null ? null : String(scheduleId);
    let appointmentId =
      scheduleKey == null
        ? null
        : (scheduleKeyToAppointmentId.get(scheduleKey) ?? null);
    // schedule_id เป็น null → หา appointment จาก pid + ปี (ค.ศ.) ของ exam_date
    if (appointmentId == null && scheduleId == null) {
      const fb = pickFallbackAppointmentId(
        fallbackAppointmentByPatientDate,
        patientId,
        toPgTimestamp(getField(row, "exam_date")),
      );
      if (fb != null) {
        appointmentId = fb;
        fallbackAppointmentResolved++;
      }
    }
    const mobileLocRawValue = getField(row, "mobile_loc");
    const mobileLocationId = resolveMobileLocationId(
      mobileLocationIdByOldId,
      mobileLocRawValue,
    );
    const mobileLocNum = toStrictInt(mobileLocRawValue);
    if (mobileLocNum != null && mobileLocNum > 0 && mobileLocationId == null) {
      mobileLocationUnresolved++;
    }
    const context = { patientId, appointmentId, mobileLocationId };
    if (appointmentId != null && patientId != null) {
      appointmentPatientPairs.push({ appointmentId, patientId });
    }
    const rowMeta = {
      examIdRaw: u,
      scheduleId,
      appointmentId,
      patientId,
    };

    /** @type {Map<string, unknown>} */
    const mappedByName = new Map();

    for (let i = 0; i < INSERT_DEFS.length; i++) {
      const [colName] = INSERT_DEFS[i];
      let v;
      if (i === referringIdx) {
        const nameRaw = getField(row, "referring_md");
        const key = referringMdMatchKey(nameRaw);
        v =
          key === ""
            ? null
            : (referringIdByFullname.get(key) ?? null);
      } else {
        v = INSERT_DEFS[i][2](row, context);
      }
      mappedByName.set(colName, v);
      arrays[i].push(v);
    }

    insertedExamIds.push(examId);

    const fieldIssues = collectExaminationFieldIssues({
      row,
      context,
      mappedByName,
      patientCol,
    });
    recordRowFieldIssues(examId, rowMeta, fieldIssues);
  }

  if (fallbackAppointmentResolved > 0) {
    log(
      `>>> [examination] post-load: schedule_id เป็น null แต่จับคู่ appointment จาก pid+วันที่(ปี+เดือน+วัน) ได้ ${fallbackAppointmentResolved} ราย`,
    );
  }

  if (mobileLocationUnresolved > 0) {
    log(
      `>>> [examination] post-load: Mobile_Loc ${mobileLocationUnresolved} แถวไม่พบใน public.mobile_location (mobile_location = null, mobile_loc ยังเก็บเลขเดิมไว้ — ดู field issue log)`,
    );
  }

  if (arrays[0].length === 0) {
    log(
      `>>> [examination] post-load: จะ insert 0 แถว (map patient ${mssqlUToPatient.size} ราย; กรอง exam/schedule)`,
    );
    return buildChunkFieldIssueResult();
  }

  const colList = INSERT_DEFS.map(([name], idx) =>
    idx === 2 ? patientCol : name,
  ).join(", ");
  const unnestArgs = INSERT_DEFS.map(
    ([, type], idx) => `$${idx + 1}::${type}[]`,
  ).join(", ");

  const colNames = INSERT_DEFS.map(([name], idx) => (idx === 2 ? patientCol : name));
  const unnestFrom = `FROM unnest(${unnestArgs}) AS src(${colNames.join(", ")})`;
  const setExprs = colNames
    .map((c) => `${c} = src.${c}`)
    .join(", ");

  let upd;
  if (migrateRowMode !== "insert-only") {
    upd = await pgClient.query(
      `
      UPDATE public.examination AS t
      SET ${setExprs}
      ${unnestFrom}
      WHERE t.old_exam_id::text = src.old_exam_id::text;
      `,
      arrays,
    );
  }

  const ins = await pgClient.query(
    `
    INSERT INTO public.examination (${colList})
    SELECT ${colList}
    ${unnestFrom}
    WHERE NOT EXISTS (
      SELECT 1 FROM public.examination t2
      WHERE t2.old_exam_id::text = src.old_exam_id::text
    );
    `,
    arrays,
  );

  if (migrateRowMode !== "insert-only") {
    log(
      `>>> [examination] post-load: update+insert public.examination (update=${upd?.rowCount ?? 0}, insert=${ins.rowCount ?? arrays[0].length}) แถว (คอลัมน์ patient → ${patientCol})`,
    );
  } else {
    log(
      `>>> [examination] post-load: insert public.examination แล้ว ${ins.rowCount ?? arrays[0].length} แถว (คอลัมน์ patient → ${patientCol})`,
    );
  }

  if (colNames.includes("id")) {
    await syncExaminationIdSequenceOnce(pgClient);
  }

  // นัดที่ PID ว่าง (ผูกคนไข้ K ตอน migrate appointment) แต่ exam ของนัดนั้นมีคนไข้จริง → ย้ายนัดไปคนไข้จริง
  // K ที่หลุดออกส่งให้ job ลบท้ายรอบ (ถ้าไม่มีอะไรอ้างถึงแล้ว)
  const apptPatientCol = await resolveAppointmentPatientColumn(pgClient);
  if (apptPatientCol != null && appointmentPatientPairs.length > 0) {
    kRelink = await relinkAppointmentsFromMigrationK(
      pgClient,
      apptPatientCol,
      appointmentPatientPairs,
    );
  }

  // หลัง migrate: ตรวจว่าแถวที่ควร insert มีจริงใน PG (เปิดเมื่อ debug/verbose เท่านั้น — ช้า)
  if (options.verifyInsert === true && insertedExamIds.length > 0) {
    const { rows: pgRows } = await pgClient.query(
      `SELECT old_exam_id::text AS exam_id FROM public.examination WHERE old_exam_id = ANY($1::text[])`,
      [insertedExamIds],
    );
    const present = new Set(pgRows.map((r) => String(r.exam_id)));
    for (const eid of insertedExamIds) {
      if (present.has(eid)) continue;
      recordRowFieldIssues(
        eid,
        {
          examIdRaw: eid,
          scheduleId: null,
          appointmentId: null,
          patientId: null,
        },
        [
          {
            field: "_record",
            reason: "insert_missing_after_migrate",
            message: "แมปและ insert แล้ว แต่ไม่พบแถวใน public.examination",
            source_raw: eid,
            mapped: null,
          },
        ],
      );
    }
  }

  return buildChunkFieldIssueResult();

  function buildChunkFieldIssueResult() {
    const failedExamIds = sortExamIds(failingExamIdSet);
    const hasIssues = totalFieldIssueCount > 0;
    return {
      failedExamIds,
      relinkedFromK: kRelink.relinked,
      kCandidateIds: kRelink.kIds,
      fieldIssues: hasIssues
        ? {
            totalFieldIssueCount,
            referringNullified: 0,
            masterLoadError: null,
            records: [...recordsWithIssues.values()],
            rowsInserted: ins?.rowCount ?? arrays[0]?.length ?? 0,
          }
        : null,
    };
  }
}
