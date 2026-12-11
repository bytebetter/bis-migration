import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sql from "mssql";
import pg from "pg";
import { createMssqlBillingSelectBundle } from "./mssqlBillingSelect.mjs";
import {
  setupCreatedDateMigrationSort,
  initCreatedDateKeysetState,
} from "../../shared/js-migrate/setupCreatedDateMigrationSort.mjs";
import {
  bindCreatedDateOrNumericKeyset,
  advanceCreatedDateKeysetFromProbe,
  advanceCreatedDateKeysetState,
  buildCreatedDateCheckpointFields,
  initExamChildCompositeKeysetFromCheckpoint,
  reconcileCappedResumeOffset,
} from "../../shared/js-migrate/createdDateKeysetFetch.mjs";
import { ensureBillingPipelineDdl } from "./billingPgDdl.mjs";
import {
  BILLING_STAGING_COLUMNS,
  backfillBillingDerivedFields,
  backfillBillingFinanceWork,
  backfillBillingFinanceWorkDateCreated,
  fixBillingFinanceWorkLocation,
  mssqlRowValidForStaging,
  countBillingTargetRows,
  filterBillingFetchRowsInsertOnly,
  normalizeMssqlRow,
  prepareBillingPostLoad,
  resetBillingIdSequenceIfEmpty,
  resetBillingTargetColumnCache,
  runBillingChunkPostLoad,
  stagingCellFromMssql,
  syncBillingIdSequenceOnce,
} from "./billingMapping.mjs";
import {
  buildFieldIssueLogPayload,
  createFieldIssueAccumulator,
  mergeFieldIssueChunk,
  writeFieldIssueLogFile,
} from "../../shared/js-migrate/fieldIssueLog.mjs";
import { runExamKeyedStagingFieldIssuePipeline } from "../../shared/js-migrate/stagingFieldIssues.mjs";
import {
  createUiState,
  endProgress,
  formatSec,
  renderProgress,
  writeOutLine,
} from "../../shared/js-migrate/progressUi.mjs";
import { mergeMigrationWithCli } from "../../shared/js-migrate/mergeMigrationConfig.mjs";
import {
  bindMigrateSrcNumericRange,
  readNumericSourceKeyBounds,
} from "../../shared/js-migrate/migrateCliArgs.mjs";
import { examinationExamNumericRangePredicate } from "../../shared/js-migrate/migrateMssqlBindings.mjs";
import {
  applySourceIndexToMigrateJob,
  buildIndexCheckpointSuffix,
  isIndexWindowComplete,
  narrowPlannedRowsForIndex,
  resolvePageSize,
  plannedRowsForPageSize,
  trimRowsToMigrateCap,
  capAdvanceToMigratePlan,
  shouldStopMigratePagination,
} from "../../shared/js-migrate/sourceIndexRange.mjs";
import { isCountOnlyRun, prepareMigrateRowPlan, shouldSkipMigrateSideEffects } from "../../shared/js-migrate/sourceCountSnapshot.mjs";
import { fetchMssqlRowsByIds } from "../../shared/js-migrate/fetchMssqlByIds.mjs";
import { REPAIR_SPEC_BILLING } from "../../shared/js-migrate/migrateTableSpecs.mjs";
import {
  finishRepairRunSummary,
  explicitIdsProgressPlan,
  prepareRepairRun,
  repairRunIsDone,
  repairRunIsEmpty,
  takeNextRepairBatch,
  noteRepairBatchFetch,
} from "../../shared/js-migrate/repairRun.mjs";
import { resolveKeysetAdvance } from "../../shared/js-migrate/twoStepKeyset.mjs";
import { createChunkResultsLogger } from "../../shared/js-migrate/chunkResultsLog.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const KEY = "billing";
const BILLING_EXAM_NUMERIC_KEY_RANGE_PRED =
  examinationExamNumericRangePredicate();

function getConfigPath() {
  const idx = process.argv.indexOf("--config");
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return "../../migration.config.local.json";
}

function getProfileName() {
  const idx = process.argv.indexOf("--profile");
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return process.env.MIGRATION_PROFILE || null;
}

function nowStamp() {
  return new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
}

function parseMssqlUrl(rawUrl) {
  const normalized = rawUrl.replace(/^microsoftsqlserver:\/\//i, "mssql://");
  const u = new URL(normalized);
  return {
    server: u.hostname,
    port: u.port ? Number(u.port) : 1433,
    database: u.pathname.replace(/^\/+/, ""),
    user: decodeURIComponent(u.username || ""),
    password: decodeURIComponent(u.password || ""),
    options: {
      encrypt: true,
      trustServerCertificate: true,
    },
    pool: { max: 5, min: 0 },
  };
}

function tediousOptionsFromSource(sourceConfig = {}) {
  return {
    encrypt: sourceConfig.encrypt !== false,
    trustServerCertificate: sourceConfig.trustServerCertificate !== false,
    requestTimeout:
      sourceConfig.requestTimeout == null
        ? 0
        : Number(sourceConfig.requestTimeout),
    connectTimeout:
      sourceConfig.connectTimeout == null
        ? 60000
        : Number(sourceConfig.connectTimeout),
    cancelTimeout:
      sourceConfig.cancelTimeout == null
        ? 0
        : Number(sourceConfig.cancelTimeout),
  };
}

function buildMssqlConfig(sourceConfig = {}) {
  const timeouts = tediousOptionsFromSource(sourceConfig);
  if (sourceConfig.mssqlUrl) {
    const base = parseMssqlUrl(sourceConfig.mssqlUrl);
    return {
      ...base,
      options: {
        ...base.options,
        ...timeouts,
      },
    };
  }
  return {
    server: sourceConfig.server,
    port: Number(sourceConfig.port ?? 1433),
    database: sourceConfig.database,
    user: sourceConfig.user,
    password: sourceConfig.password,
    options: timeouts,
    pool: { max: 5, min: 0 },
  };
}

function resolveRuntimeConfig(rawConfig, fallbackProfile) {
  if (!rawConfig?.profiles) return rawConfig;
  const selectedProfile =
    getProfileName() ?? rawConfig.defaultProfile ?? fallbackProfile;
  const profileConfig = rawConfig.profiles[selectedProfile];
  if (!profileConfig) {
    throw new Error(
      `Profile '${selectedProfile}' not found in config.profiles`,
    );
  }
  const shared = rawConfig.shared ?? {};
  return {
    ...shared,
    ...profileConfig,
    source: { ...(shared.source ?? {}), ...(profileConfig.source ?? {}) },
    target: { ...(shared.target ?? {}), ...(profileConfig.target ?? {}) },
    migration: {
      ...(shared.migration ?? {}),
      ...(profileConfig.migration ?? {}),
    },
    __profileName: selectedProfile,
  };
}

function bracketIdent(value) {
  return `[${String(value).replace(/]/g, "]]")}]`;
}

function readJsonIfExists(filePath, fallbackValue) {
  if (!fs.existsSync(filePath)) return fallbackValue;
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

/** โหลด staging แบบ patient_info — toStr ตรงจาก MSSQL ไม่ normalize ซ้ำทุกคอลัมน์ */
async function loadChunkToStaging(pgClient, mssqlRows) {
  const cols = BILLING_STAGING_COLUMNS;
  const arrays = cols.map(() => []);
  let n = 0;
  for (const raw of mssqlRows) {
    if (!mssqlRowValidForStaging(raw)) continue;
    for (let i = 0; i < cols.length; i++) {
      arrays[i].push(stagingCellFromMssql(raw, cols[i]));
    }
    n += 1;
  }
  if (n === 0) return { loaded: 0, stagingMs: 0 };
  const stagingStartedAt = Date.now();
  await pgClient.query("TRUNCATE TABLE migrate_stg.billing_mssql;");
  const castArgs = cols.map((_, i) => `$${i + 1}::text[]`).join(", ");
  await pgClient.query(
    `
INSERT INTO migrate_stg.billing_mssql (${cols.join(", ")})
SELECT * FROM unnest(${castArgs});
`.trim(),
    arrays,
  );
  return { loaded: n, stagingMs: Date.now() - stagingStartedAt };
}

async function main() {
  const configPath = path.resolve(process.cwd(), getConfigPath());
  const rawConfig = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const config = resolveRuntimeConfig(rawConfig, "billing");
  const migration = mergeMigrationWithCli(config?.migration, "billing");
  if (config.__profileName) {
    console.error(`>>> using config profile: ${config.__profileName}`);
  }

  const sourceSchema = config.source?.schema ?? "dbo";
  const sourceTable = config.source?.table ?? "billing";
  const sourceObject = `${bracketIdent(sourceSchema)}.${bracketIdent(sourceTable)}`;
  const sourceObjectNoLock = `${sourceObject} WITH (NOLOCK)`;
  /** ค่าเริ่มต้น: probe+IN แบบ examination (เร็วกว่าคิวรีเดียวที่มี ~70 คอลัมน์บน MSSQL ไกล) */
  const mssqlOptimizeSingleQuery = migration.mssqlOptimizeSingleQuery === true;

  const batchSize = Math.max(
    100,
    Math.min(20000, Number(migration.batchSize ?? 2000)),
  );
  const progressEnabled = migration.progressUi !== false;
  const singleLineUi = migration.singleLineUi !== false;
  const probeTiming = migration.probeTiming === true;
  const debugLogs = migration.debugLogs === true || probeTiming;
  const uiState = createUiState();
  const kb = readNumericSourceKeyBounds(migration);
  const sourceLimitRaw = migration.sourceLimit;
  const sourceLimit =
    sourceLimitRaw == null ? null : Math.max(1, Number(sourceLimitRaw));

  const pgPool = new pg.Pool({
    host: config.target.postgresHost,
    port: Number(config.target.postgresPort ?? 5432),
    user: config.target.postgresUser,
    password: config.target.postgresPassword,
    database: config.target.postgresDatabase ?? "bisinfo_dev_clone",
    max: 3,
  });

  const logsDir = path.resolve(__dirname, "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const logPath = path.join(logsDir, `migrate-${nowStamp()}.json`);
  const runLog = {
    startedAt: new Date().toISOString(),
    status: "running",
    sourceObject: `${sourceSchema}.${sourceTable}`,
    batchSize,
    mssqlOptimizeSingleQuery,
    rowsLoadedToStaging: 0,
    rowsUpserted: 0,
    skipped: 0,
    /** finance_work ที่สร้างคู่บิลใหม่ในรอบนี้ (ทีละ chunk) */
    financeWorkCreated: 0,
    /** finance_work ที่เติมท้าย job ให้บิลเดิมที่ยังไม่มี; null = ปลายทางไม่พร้อม */
    financeWorkBackfilled: null,
    /** finance_work ของบิลที่ย้ายมาซึ่ง date_created ยังว่าง → เติมวันตรวจท้าย job; null = ปลายทางไม่พร้อม */
    financeWorkDateCreatedFilled: null,
    /** บิลย้ายมาที่ช่องตามฟอร์มการเงินยังว่าง (service_total, payment_method ฯลฯ) → เติมท้าย job; null = ไม่มีฟิลด์ให้เติม */
    billingDerivedFieldsFilled: null,
    error: null,
  };
  const chunkLog = createChunkResultsLogger(migration);
  const checkpointEnabled = migration.enableCheckpoint !== false;
  const checkpointDir = path.resolve(
    __dirname,
    migration.checkpointDir ?? "./checkpoints",
  );
  fs.mkdirSync(checkpointDir, { recursive: true });
  const indexCkSuffix = buildIndexCheckpointSuffix(migration);
  const checkpointPath = path.join(
    checkpointDir,
    `${KEY}${indexCkSuffix}.json`,
  );
  const checkpoint = readJsonIfExists(checkpointPath, {
    key: KEY,
    offset: 0,
    afterExamId: 0,
    completed: false,
    updatedAt: null,
  });

  const mssqlConfig = buildMssqlConfig(config.source);
  const pool = await sql.connect(mssqlConfig);
  try {
    const sortBundle = await setupCreatedDateMigrationSort(pool, {
      migrationConfig: migration,
      sourceSchema,
      sourceTable,
      tableLabel: KEY,
      createSelectBundle: createMssqlBillingSelectBundle,
    });
    const probeSql = sortBundle.idProbeSql.replaceAll(
      "{{sourceObject}}",
      sourceObjectNoLock,
    );
    const detailSqlTemplate = sortBundle.detailByIdsSql.replaceAll(
      "{{sourceObject}}",
      sourceObjectNoLock,
    );
    const keysetSql = sortBundle.keysetSingleSql.replaceAll(
      "{{sourceObject}}",
      sourceObjectNoLock,
    );

    const client = await pgPool.connect();
    try {
      resetBillingTargetColumnCache();
      await ensureBillingPipelineDdl(client);
      console.error(`>>> [${KEY}] source: ${sourceObject}`);
      console.error(
        `>>> [${KEY}] target: ${config.target.postgresDatabase} public.billing (batchSize=${batchSize})`,
      );
      const migrateRowMode = migration.migrateRowMode ?? "insert-only";
      if (migrateRowMode === "insert-only") {
        console.error(
          `>>> [${KEY}] migrateRowMode=insert-only (เพิ่มเท่าที่ยังไม่มี old_exam_id ใน Postgres — ไม่ DELETE ของเดิม)`,
        );
      }

      await prepareBillingPostLoad(client, migrateRowMode);

      const repairRun = prepareRepairRun(
        migration,
        logsDir,
        REPAIR_SPEC_BILLING,
        batchSize,
      );

      const keysetState = initCreatedDateKeysetState(
        checkpoint,
        checkpointEnabled,
        sortBundle,
      );
      let offset = keysetState.offset;
      let afterExamId = keysetState.numericAfter;
      let mssqlKeysetAfter = keysetState.mssqlKeysetAfter;
      let compositeKs = initExamChildCompositeKeysetFromCheckpoint(
        checkpoint,
        checkpointEnabled,
        keysetState.sortKeyVersionUpgraded,
      );
      if (keysetState.sortKeyVersionUpgraded && checkpointEnabled) {
        compositeKs = initExamChildCompositeKeysetFromCheckpoint({}, false, true);
        writeJson(
          checkpointPath,
          buildCreatedDateCheckpointFields(sortBundle, {
            offset: 0,
            mssqlKeysetAfter: "",
            afterExamId: 0,
            completed: false,
            composite: compositeKs,
            extra: { key: KEY },
          }),
        );
      }

      const targetRowCount = await countBillingTargetRows(client);
      if (targetRowCount === 0 && !repairRun.active && !shouldSkipMigrateSideEffects()) {
        offset = 0;
        afterExamId = 0;
        mssqlKeysetAfter = sortBundle.createdDateColumn ? "" : null;
        compositeKs = initExamChildCompositeKeysetFromCheckpoint({}, false, true);
        await resetBillingIdSequenceIfEmpty(client);
        if (checkpointEnabled) {
          writeJson(
            checkpointPath,
            buildCreatedDateCheckpointFields(sortBundle, {
              offset: 0,
              mssqlKeysetAfter: sortBundle.createdDateColumn ? "" : null,
              afterExamId: 0,
              completed: false,
              composite: compositeKs,
              extra: { key: KEY },
            }),
          );
        }
      }

      const idx = applySourceIndexToMigrateJob({
        key: KEY,
        migrationConfig: migration,
        checkpointEnabled,
        offset,
        useMssqlKeyset: true,
      });
      offset = idx.offset;
      if (kb.min != null) {
        const floorExclusive = Number(kb.min) - 1;
        if (!sortBundle.createdDateColumn && afterExamId < floorExclusive) {
          afterExamId = floorExclusive;
        }
      }

      if (kb.min != null || kb.max != null) {
        console.error(
          `>>> [${KEY}] source key numeric range: min=${kb.min ?? "unset"} max=${kb.max ?? "unset"}`,
        );
      }
      console.error(
        `>>> [${KEY}] start offset: ${offset} (MSSQL keyset ตาม [Exam_ID], afterExamId=${afterExamId})`,
      );
      if (!mssqlOptimizeSingleQuery) {
        console.error(
          `>>> [${KEY}] MSSQL two-step fetch: probe Exam_ID แล้ว detail IN (แบบ examination)`,
        );
      }

      const fieldIssueAcc = createFieldIssueAccumulator("exam_id");
      const fieldIssueLogPath = path.join(
        logsDir,
        `migration-field-issues-billing-${nowStamp()}.json`,
      );
      let chunkIndex = 0;
      let sourceRowCountTotal = sourceLimit;
      if (sourceRowCountTotal == null && progressEnabled) {
        try {
          const countReq = pool.request();
          bindMigrateSrcNumericRange(countReq, migration, sql);
          const countRes = await countReq.query(
            `SELECT COUNT_BIG(1) AS total FROM ${sourceObjectNoLock} WHERE (${BILLING_EXAM_NUMERIC_KEY_RANGE_PRED});`,
          );
          sourceRowCountTotal = Number(countRes.recordset?.[0]?.total ?? 0);
        } catch {
          sourceRowCountTotal = null;
        }
      }
      offset = await reconcileCappedResumeOffset(pool, sql, {
        tableLabel: KEY,
        sourceObjectNoLock,
        sortBundle,
        composite: compositeKs,
        afterExamId,
        offset,
        migrationConfig: migration,
        indexLimited: idx.indexLimited,
      });
      let plannedRows = prepareMigrateRowPlan({
        migrationConfig: migration,
        sourceRowCountTotal,
        offset,
        indexLimited: idx.indexLimited,
        sourceIndexFrom: idx.sourceIndexFrom,
        sourceIndexTo: idx.sourceIndexTo,
      });
      let progressTotal = plannedRows ?? null;
      let plannedChunks =
        plannedRows != null && plannedRows > 0
          ? Math.ceil(plannedRows / batchSize)
          : null;
      if (sourceLimit != null) {
        console.error(
          `>>> [${KEY}] TEMP sourceLimit enabled: ${sourceLimit} records`,
        );
      }
      if (plannedChunks != null) {
        console.error(
          `>>> [${KEY}] plan: ${plannedRows} rows, ~${plannedChunks} chunks`,
        );
      }
      if (probeTiming) {
        console.error(
          `>>> [${KEY}] probeTiming enabled (MSSQL query latency logs)`,
        );
      }
      const idPlan = explicitIdsProgressPlan(repairRun, batchSize);
      if (idPlan) {
        plannedRows = idPlan.plannedRows;
        plannedChunks = idPlan.plannedChunks;
        progressTotal = idPlan.plannedRows;
      }
      if (repairRunIsEmpty(repairRun)) {
        runLog.status = "success";
        chunkLog.attachTo(runLog);
        return;
      }
      let total = 0;
      const startedAt = Date.now();
      while (true) {
        const pageSize = resolvePageSize({
          batchSize,
          total,
          sourceLimit,
          plannedRows: plannedRowsForPageSize(plannedRows, migration, idx.indexLimited),
        });
        if (pageSize <= 0) break;
        const nextChunkIndex = chunkIndex + 1;
        if (debugLogs && !singleLineUi) {
          writeOutLine(
            `>>> [${KEY}] fetch chunk ${nextChunkIndex}: afterExamId=${afterExamId} pageSize=${pageSize}`,
            uiState,
          );
        }

        const chunkStartedAt = Date.now();
        /** @type {string[]} */
        let ids = [];
        let rows = [];
        let fetchMs = 0;
        let idFetchMs = 0;
        let detailMs = 0;

        if (repairRun.active) {
          const idBatch = takeNextRepairBatch(repairRun);
          if (!idBatch) break;
          ids = idBatch.map(String);
          const detailStartedAt = Date.now();
          rows = await fetchMssqlRowsByIds(pool, sql, {
            ids,
            detailSqlTemplate,
          });
          detailMs = Date.now() - detailStartedAt;
          fetchMs = detailMs;
          noteRepairBatchFetch(repairRun, ids, rows, (r) =>
            String(r?.exam_id ?? "").trim(),
          );
          if (rows.length === 0) continue;
        } else if (mssqlOptimizeSingleQuery) {
          const fetchReq = pool.request();
          bindMigrateSrcNumericRange(fetchReq, migration, sql);
          bindCreatedDateOrNumericKeyset(fetchReq, sql, sortBundle, {
            mssqlKeysetAfter,
            numericAfter: afterExamId,
            composite: compositeKs,
          });
          const fetchStartedAt = Date.now();
          const fetchRes = await fetchReq
            .input("page", sql.Int, pageSize)
            .query(keysetSql);
          fetchMs = Date.now() - fetchStartedAt;
          rows = fetchRes.recordset || [];
          const advanced = advanceCreatedDateKeysetState(
            rows,
            sortBundle,
            { numericAfter: afterExamId, mssqlKeysetAfter, composite: compositeKs },
          );
          afterExamId = advanced.numericAfter;
          mssqlKeysetAfter = advanced.mssqlKeysetAfter;
          if (advanced.composite) compositeKs = advanced.composite;
          ids = rows
            .map((r) => Number.parseInt(String(r?.exam_id ?? "").trim(), 10))
            .filter((v) => Number.isFinite(v))
            .map(String);
          if (debugLogs && !singleLineUi) {
            writeOutLine(
              `>>> [${KEY}] fetch chunk ${chunkIndex + 1} keyset-single: rows=${rows.length}, ms=${fetchMs}`,
              uiState,
            );
          }
          if (ids.length === 0) break;
        } else {
          const idReq = pool.request();
          bindMigrateSrcNumericRange(idReq, migration, sql);
          bindCreatedDateOrNumericKeyset(idReq, sql, sortBundle, {
            mssqlKeysetAfter,
            numericAfter: afterExamId,
            composite: compositeKs,
          });
          const idFetchStartedAt = Date.now();
          const idRes = await idReq
            .input("page", sql.Int, pageSize)
            .query(probeSql);
          idFetchMs = Date.now() - idFetchStartedAt;
          const idRows = idRes.recordset || [];
          const advanced = advanceCreatedDateKeysetFromProbe(
            idRows,
            sortBundle,
            { numericAfter: afterExamId, mssqlKeysetAfter, composite: compositeKs },
          );
          afterExamId = advanced.numericAfter;
          mssqlKeysetAfter = advanced.mssqlKeysetAfter;
          if (advanced.composite) compositeKs = advanced.composite;
          ids = idRows
            .map((r) => Number.parseInt(String(r?.exam_id ?? "").trim(), 10))
            .filter((v) => Number.isFinite(v))
            .map(String);
          if (ids.length === 0) break;

          const detailStartedAt = Date.now();
          rows = await fetchMssqlRowsByIds(pool, sql, {
            ids,
            detailSqlTemplate,
          });
          detailMs = Date.now() - detailStartedAt;
          fetchMs = idFetchMs + detailMs;
          if (debugLogs && !singleLineUi) {
            writeOutLine(
              `>>> [${KEY}] fetch chunk ${chunkIndex + 1} probe+IN: rows=${rows.length}, ms=${fetchMs} (id=${idFetchMs}, detail=${detailMs})`,
              uiState,
            );
          }
        }

        rows = trimRowsToMigrateCap(rows, total, plannedRows, migration, idx.indexLimited);
        if (rows.length === 0) break;

        let keysetAdvance = resolveKeysetAdvance(
          mssqlOptimizeSingleQuery ? null : ids.length,
          rows.length,
        );
        keysetAdvance = capAdvanceToMigratePlan(
          keysetAdvance,
          total,
          plannedRows,
          migration,
          idx.indexLimited,
        );
        if (keysetAdvance <= 0) break;
        let stagingRows = rows;
        if (migrateRowMode === "insert-only" && !repairRun.active) {
          stagingRows = await filterBillingFetchRowsInsertOnly(client, rows);
        }
        const n = stagingRows.length;
        chunkIndex += 1;

        if (n === 0) {
          total += keysetAdvance;
          if (!repairRun.active) {
            offset += keysetAdvance;
            if (checkpointEnabled) {
              writeJson(
                checkpointPath,
                buildCreatedDateCheckpointFields(sortBundle, {
                  offset,
                  mssqlKeysetAfter,
                  afterExamId,
                  completed: false,
                  composite: compositeKs,
                  extra: { key: KEY },
                }),
              );
            }
          }
          if (debugLogs && !singleLineUi) {
            writeOutLine(
              `>>> [${KEY}] chunk ${chunkIndex}/${plannedChunks ?? "?"} skip (insert-only ครบใน Postgres แล้ว) keyset ${keysetAdvance}, total ${total}/${plannedRows ?? "?"}`,
              uiState,
            );
          }
          if (progressEnabled) {
            renderProgress(
              total,
              progressTotal,
              startedAt,
              chunkIndex,
              plannedChunks,
              uiState,
            );
          }
          chunkLog.record({
            chunkIndex,
            status: "skipped",
            rowCount: keysetAdvance,
            rowsFetched: rows.length,
            firstExamId: ids[0] ?? null,
            lastExamId: ids.length > 0 ? ids[ids.length - 1] : null,
            fetchMs,
            reason: "insert-only-all-exist",
          });
          const emptyLast = repairRun.active
            ? repairRunIsDone(repairRun)
            : shouldStopMigratePagination({
                advance: keysetAdvance,
                pageSize,
                rowsReadInWindow: total,
                plannedRows,
                migrationConfig: migration,
                indexLimited: idx.indexLimited,
              });
          if (emptyLast) break;
          continue;
        }

        let step = "begin";
        let loaded = 0;
        let stagingResult = { loaded: 0, stagingMs: 0 };
        let pgTimings = {
          postgresMs: 0,
          mapMs: 0,
          deleteMs: 0,
          insertMs: 0,
          updateAppointmentMs: 0,
          financeWorkMs: 0,
          financeWorkCreated: 0,
        };
        try {
          step = "BEGIN";
          await client.query("BEGIN");
          step = "load to staging";
          stagingResult = await loadChunkToStaging(client, stagingRows);
          loaded = stagingResult.loaded;
          runLog.rowsLoadedToStaging += loaded;
          runLog.skipped += Math.max(0, rows.length - loaded);
          step = "post-load mapping";
          pgTimings = await runBillingChunkPostLoad(client, migrateRowMode);
          const issueResult = await runExamKeyedStagingFieldIssuePipeline(
            client,
            stagingRows,
            normalizeMssqlRow,
            {
              recordIdKey: "exam_id",
              getRecordIdFromRaw: (r) => r?.exam_id ?? r?.Exam_ID,
              getRecordIdFromNorm: (n) => n.exam_id,
              timestampFields: ["exam_date", "schedule_date"],
              buildMeta: (raw, norm) => ({
                pid: norm?.pid ?? raw?.pid ?? raw?.PID ?? null,
              }),
            },
            {
              recordIdKey: "exam_id",
              targetTable: "billing",
              stagingFromClause: "migrate_stg.billing_mssql",
              buildMeta: (r) => ({ pid: r.pid ?? null }),
            },
            loaded,
          );
          mergeFieldIssueChunk(fieldIssueAcc, issueResult);
          runLog.rowsUpserted += loaded;
          runLog.financeWorkCreated += pgTimings.financeWorkCreated;
          step = "COMMIT";
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK");
          chunkLog.recordFailure({
            chunkIndex,
            failedAtStep: step,
            rowCount: keysetAdvance,
            rowsFetched: rows.length,
            firstExamId: ids[0] ?? null,
            lastExamId: ids.length > 0 ? ids[ids.length - 1] : null,
            fetchMs,
            chunkTotalMs: Date.now() - chunkStartedAt,
            error: err instanceof Error ? err.message : String(err),
          });
          throw new Error(
            `[${KEY}] failed chunk ${chunkIndex} at step '${step}': ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }

        const postLoadMs = stagingResult.stagingMs + pgTimings.postgresMs;
        chunkLog.record({
          chunkIndex,
          status: "success",
          rowCount: keysetAdvance,
          rowsFetched: rows.length,
          stagingRows: loaded,
          firstExamId: ids[0] ?? null,
          lastExamId: ids.length > 0 ? ids[ids.length - 1] : null,
          fetchMs,
          stagingMs: stagingResult.stagingMs,
          postLoadMs,
          chunkTotalMs: Date.now() - chunkStartedAt,
        });

        total += keysetAdvance;
        if (!repairRun.active) {
          offset += keysetAdvance;
          if (checkpointEnabled) {
            writeJson(
              checkpointPath,
              buildCreatedDateCheckpointFields(sortBundle, {
                offset,
                mssqlKeysetAfter,
                afterExamId,
                completed: false,
                composite: compositeKs,
                extra: { key: KEY },
              }),
            );
          }
        }

        if (probeTiming && !singleLineUi && (idFetchMs > 0 || detailMs > 0)) {
          writeOutLine(
            `>>> [${KEY}] chunk ${chunkIndex} id_fetch_ms=${idFetchMs} detail_fetch_ms=${detailMs}`,
            uiState,
          );
        }
        if (debugLogs && !singleLineUi) {
          const detailNote =
            keysetAdvance !== rows.length ? ` detail ${rows.length}` : "";
          writeOutLine(
            `>>> [${KEY}] chunk ${chunkIndex}/${plannedChunks ?? "?"} done ${formatSec(
              Date.now() - chunkStartedAt,
            )} (fetch ${formatSec(fetchMs)}, post ${formatSec(postLoadMs)}) keyset ${keysetAdvance}${detailNote} staging ${loaded}, total ${total}/${plannedRows ?? "?"}`,
            uiState,
          );
        }
        if (progressEnabled) {
          renderProgress(
            total,
            progressTotal,
            startedAt,
            chunkIndex,
            plannedChunks,
            uiState,
          );
        }

        if (repairRun.active) {
          if (repairRunIsDone(repairRun)) break;
        } else if (
          shouldStopMigratePagination({
            advance: keysetAdvance,
            pageSize,
            rowsReadInWindow: total,
            plannedRows,
            migrationConfig: migration,
            indexLimited: idx.indexLimited,
          })
        ) {
          break;
        }
      }

      if (checkpointEnabled) {
        writeJson(
          checkpointPath,
          buildCreatedDateCheckpointFields(sortBundle, {
            offset,
            mssqlKeysetAfter,
            afterExamId,
            completed: true,
            composite: compositeKs,
            extra: { key: KEY },
          }),
        );
      }
      if (progressEnabled) endProgress(uiState);

      await syncBillingIdSequenceOnce(client);

      // บิลที่ย้ายมาก่อนเริ่มเติมฟิลด์ตามฟอร์มการเงิน → เติมช่องที่ยังว่าง (ไม่ทับค่าที่มี)
      runLog.billingDerivedFieldsFilled = await backfillBillingDerivedFields(client);
      if (runLog.billingDerivedFieldsFilled > 0) {
        console.error(
          `>>> [${KEY}] หมายเหตุ: บิลเดิมที่ total_exam/service_total/payment_method/is_overtime/patient_category ว่าง → เติม ${runLog.billingDerivedFieldsFilled} แถว`,
        );
      }

      // บิลที่ย้ายมาก่อนหน้า (หรือ chunk ที่ข้ามเพราะ insert-only ครบแล้ว) ยังไม่มี finance_work → เติมทุกรอบ
      runLog.financeWorkBackfilled = await backfillBillingFinanceWork(client);
      if (runLog.financeWorkBackfilled == null) {
        console.error(
          `>>> [${KEY}] หมายเหตุ: ปลายทางยังไม่มี billing.finance_work / finance_work.billing / finance_work.status — ข้ามการสร้าง finance_work`,
        );
      } else {
        if (runLog.financeWorkCreated > 0) {
          console.error(
            `>>> [${KEY}] หมายเหตุ: สร้าง finance_work (ชำระเงินแล้ว) คู่บิลใหม่ ${runLog.financeWorkCreated} แถว`,
          );
        }
        if (runLog.financeWorkBackfilled > 0) {
          console.error(
            `>>> [${KEY}] หมายเหตุ: บิลเดิมที่ยังไม่มี finance_work → สร้าง (ชำระเงินแล้ว) ${runLog.financeWorkBackfilled} แถว`,
          );
        }
        // finance_work ที่สร้างไว้ก่อนเริ่มใส่วันตรวจ → เติม date_created เฉพาะแถวที่ยังว่าง
        runLog.financeWorkDateCreatedFilled =
          await backfillBillingFinanceWorkDateCreated(client);
        if (runLog.financeWorkDateCreatedFilled == null) {
          console.error(
            `>>> [${KEY}] หมายเหตุ: ปลายทางยังไม่มี finance_work.date_created หรือคอลัมน์วันตรวจ — ข้ามการเติม date_created`,
          );
        } else if (runLog.financeWorkDateCreatedFilled > 0) {
          console.error(
            `>>> [${KEY}] หมายเหตุ: finance_work ของบิลเดิมที่ date_created ว่าง → เติมวันตรวจ ${runLog.financeWorkDateCreatedFilled} แถว`,
          );
        }
        // location: old_location_id → exam mobile = 1 ได้ 2 → location ของนัด → 1 (แก้แถวเดิมที่เคยลงเป็น 1 หมด)
        runLog.financeWorkLocationFixed = await fixBillingFinanceWorkLocation(client);
        if (runLog.financeWorkLocationFixed > 0) {
          console.error(
            `>>> [${KEY}] หมายเหตุ: finance_work ของบิลเดิม → แก้ location ตาม mobile/นัด ${runLog.financeWorkLocationFixed} แถว`,
          );
        }
      }

      let fieldIssueLogWritten = null;
      if (fieldIssueAcc.totalFieldIssueCount > 0) {
        const payload = buildFieldIssueLogPayload(fieldIssueAcc, {
          migrationKey: KEY,
          logType: "billing_field_issues",
          recordIdKey: "exam_id",
          buildRecord: (rec) => ({
            exam_id: String(rec.exam_id),
            pid: rec.pid ?? null,
            fieldIssues: rec.fieldIssues ?? [],
          }),
        });
        writeFieldIssueLogFile(fieldIssueLogPath, payload);
        fieldIssueLogWritten = fieldIssueLogPath;
      }
      runLog.fieldIssueLogPath = fieldIssueLogWritten;
      runLog.repairSummary = finishRepairRunSummary(
        KEY,
        REPAIR_SPEC_BILLING,
        repairRun,
        { fieldIssueAcc },
      );
      runLog.status = "success";
    } finally {
      client.release();
    }
  } catch (err) {
    runLog.status = "failed";
    runLog.error = err instanceof Error ? err.message : String(err);
    throw err;
  } finally {
    await pool.close();
    await pgPool.end();
    runLog.finishedAt = new Date().toISOString();
    chunkLog.attachTo(runLog);
    fs.writeFileSync(logPath, `${JSON.stringify(runLog, null, 2)}\n`, "utf8");
    console.error(`>>> migration log saved: ${logPath}`);
    if (runLog.fieldIssueLogPath) {
      console.error(`>>> field issue log: ${runLog.fieldIssueLogPath}`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
