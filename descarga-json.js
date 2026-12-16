const fs = require("fs/promises");
const path = require("path");
const { addDaysToDateKey, businessDateKey, getBusinessDateParts } = require("./business-time");
const {
  buildDescargasDashboard,
  getOperationalDateFromTimestamp,
  getOperationalShift,
  mergeAnnualDescargasDashboard,
  shiftTransitionDate,
} = require("./descarga-dashboard");

const checkpointTable = "public.painel_importacao_controle";
const initialCheckpointSource = "descargas_reconciliacao_inicial";
const dashboardCheckpointSource = "descargas";
const fiveByTwoScheduleStart = `${shiftTransitionDate} 07:00:00`;
const defaultOutputDirectory = path.join(__dirname, "public", "data");

function isDateKey(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

async function readCheckpoints(client) {
  const result = await client.query(
    `SELECT fonte, ultima_data_processada::text AS ultima_data_processada
     FROM ${checkpointTable}
     WHERE fonte IN ($1, $2)`,
    [initialCheckpointSource, dashboardCheckpointSource],
  );
  const checkpoints = new Map();
  for (const row of result.rows) {
    if (checkpoints.has(row.fonte)) {
      throw new Error(`Há mais de um checkpoint para a fonte "${row.fonte}".`);
    }
    if (!isDateKey(row.ultima_data_processada)) {
      throw new Error(`Data inválida no checkpoint da fonte "${row.fonte}".`);
    }
    checkpoints.set(row.fonte, row.ultima_data_processada);
  }
  const initialDate = checkpoints.get(initialCheckpointSource);
  if (!initialDate) {
    throw new Error(`Checkpoint obrigatório ausente: ${initialCheckpointSource}.`);
  }
  return { checkpoints, initialDate };
}

async function setCheckpointDate(client, source, date) {
  const existing = await client.query(
    `SELECT 1 FROM ${checkpointTable} WHERE fonte = $1`,
    [source],
  );
  if (existing.rowCount > 1) {
    throw new Error(`Há mais de um checkpoint para a fonte "${source}".`);
  }
  if (existing.rowCount === 1) {
    await client.query(
      `UPDATE ${checkpointTable}
       SET ultima_data_processada = $2::date
       WHERE fonte = $1`,
      [source, date],
    );
    return;
  }
  await client.query(
    `INSERT INTO ${checkpointTable} (fonte, ultima_data_processada)
     VALUES ($1, $2::date)`,
    [source, date],
  );
}

async function moveCheckpointBack(client, date) {
  const existing = await client.query(
    `SELECT ultima_data_processada::text AS ultima_data_processada
     FROM ${checkpointTable}
     WHERE fonte = $1`,
    [dashboardCheckpointSource],
  );
  if (existing.rowCount > 1) {
    throw new Error(`Há mais de um checkpoint para a fonte "${dashboardCheckpointSource}".`);
  }
  const currentDate = existing.rows[0]?.ultima_data_processada;
  if (currentDate && !isDateKey(currentDate)) {
    throw new Error(`Data inválida no checkpoint da fonte "${dashboardCheckpointSource}".`);
  }
  if (!currentDate || date < currentDate) {
    await setCheckpointDate(client, dashboardCheckpointSource, date);
  }
}

async function invalidateAnnualDescargasJson(client, dataSaida, now = new Date()) {
  const affectedDate = getOperationalDateFromTimestamp(dataSaida);
  if (affectedDate < businessDateKey(now)) {
    await moveCheckpointBack(client, affectedDate);
  }
}

async function readExistingDashboard(filePath, year) {
  let contents;
  try {
    contents = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }

  let dashboard;
  try {
    dashboard = JSON.parse(contents);
  } catch (error) {
    throw new Error(`JSON anual inválido: ${filePath}.`, { cause: error });
  }
  const expectedDates = [];
  for (
    let date = `${year}-01-01`;
    date < `${year + 1}-01-01`;
    date = addDaysToDateKey(date, 1)
  ) {
    expectedDates.push(date);
  }
  if (
    !dashboard ||
    dashboard.ano !== year ||
    !Array.isArray(dashboard.dias) ||
    dashboard.dias.length !== expectedDates.length ||
    dashboard.dias.some((day, index) => day?.data !== expectedDates[index])
  ) {
    throw new Error(`Estrutura inválida no JSON anual: ${filePath}.`);
  }
  return dashboard;
}

async function readRowsSince(client, startDate, endDate) {
  const result = await client.query(
    `WITH descarga_com_turno AS (
       SELECT
         CASE
           WHEN d.datasaida < TIMESTAMP '${fiveByTwoScheduleStart}'
             THEN CASE
               WHEN d.datasaida::time < TIME '07:00'
                 THEN d.datasaida::date - 1
               ELSE d.datasaida::date
             END
           ELSE COALESCE(
             td.dataturno::date,
             CASE
               WHEN d.datasaida::time < TIME '07:00'
                 THEN d.datasaida::date - 1
               ELSE d.datasaida::date
             END
           )
         END AS data_turno,
         CASE
           WHEN d.datasaida < TIMESTAMP '${fiveByTwoScheduleStart}'
             AND d.datasaida::time >= TIME '07:00'
             AND d.datasaida::time < TIME '15:20' THEN 'A'
           WHEN d.datasaida < TIMESTAMP '${fiveByTwoScheduleStart}'
             AND d.datasaida::time >= TIME '15:20'
             AND d.datasaida::time < TIME '23:28' THEN 'B'
           WHEN d.datasaida < TIMESTAMP '${fiveByTwoScheduleStart}' THEN 'C'
           WHEN td.dataturno::time = TIME '07:00'
             AND td.turno5x2 IN ('A-D', 'B-D') THEN td.turno5x2
           WHEN td.dataturno::time = TIME '19:00'
             AND td.turno5x2 IN ('A-N', 'B-N') THEN td.turno5x2
           ELSE NULL
         END AS turno_base,
         d.produto,
         d.pesoliquido,
         n.produto AS produto_mapeado,
         CASE
           WHEN d.datasaida < TIMESTAMP '${fiveByTwoScheduleStart}'
             THEN td.turnofolga
           ELSE NULL
         END AS turnofolga
       FROM public.descargas d
       LEFT JOIN public.ncm n ON n.codigo::text = d.produto::text
       LEFT JOIN LATERAL (
         SELECT dataturno, turno5x2, turnofolga
         FROM public.turnodescarga
         WHERE (
           d.datasaida < TIMESTAMP '${fiveByTwoScheduleStart}'
           AND dataturno::date = CASE
             WHEN d.datasaida::time < TIME '07:00'
               THEN d.datasaida::date - 1
             ELSE d.datasaida::date
           END
         ) OR (
           d.datasaida >= TIMESTAMP '${fiveByTwoScheduleStart}'
           AND dataturno >= TIMESTAMP '${fiveByTwoScheduleStart}'
           AND dataturno <= d.datasaida
           AND dataturno > d.datasaida - INTERVAL '12 hours'
         )
         ORDER BY dataturno DESC, idturno DESC
         LIMIT 1
       ) td ON TRUE
     )
     SELECT
       to_char(data_turno, 'YYYY-MM-DD') AS data_turno,
       turno_base,
       turnofolga,
       COALESCE(NULLIF(BTRIM(produto_mapeado), ''), produto::text) AS produto,
       pesoliquido
     FROM descarga_com_turno
     WHERE data_turno >= $1::date AND data_turno <= $2::date`,
    [startDate, endDate],
  );
  return result.rows;
}

async function readCurrentDayOff(client, currentShiftDate) {
  const result = await client.query(
    `SELECT turnofolga
     FROM public.turnodescarga
     WHERE dataturno >= $1::date
       AND dataturno < $1::date + INTERVAL '1 day'
     ORDER BY dataturno DESC, idturno DESC
     LIMIT 1`,
    [currentShiftDate],
  );
  return result.rows[0]?.turnofolga ?? null;
}

function formatBusinessTimestamp(date) {
  const { year, month, day, hour, minute, second } = getBusinessDateParts(date);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")} `
    + `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:`
    + `${String(second).padStart(2, "0")}`;
}

async function readCurrentFiveByTwoShift(client, now) {
  const timestamp = formatBusinessTimestamp(now);
  const result = await client.query(
    `SELECT to_char(dataturno, 'YYYY-MM-DD HH24:MI:SS') AS dataturno,
            turno5x2
     FROM public.turnodescarga
     WHERE dataturno >= TIMESTAMP '${fiveByTwoScheduleStart}'
       AND dataturno <= $1::timestamp
       AND dataturno > $1::timestamp - INTERVAL '12 hours'
       AND (
         (dataturno::time = TIME '07:00' AND turno5x2 IN ('A-D', 'B-D'))
         OR (dataturno::time = TIME '19:00' AND turno5x2 IN ('A-N', 'B-N'))
       )
     ORDER BY dataturno DESC, idturno DESC
     LIMIT 1`,
    [timestamp],
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error(
      `Não há turno 12x36 cadastrado em turnodescarga para o horário ${timestamp}.`,
    );
  }
  return { data: row.dataturno.slice(0, 10), turno: row.turno5x2 };
}

async function writeAnnualDescargasJson(
  client,
  {
    now = new Date(),
    outputDirectory = defaultOutputDirectory,
  } = {},
) {
  const year = getBusinessDateParts(now).year;
  const yearStart = `${year}-01-01`;
  const currentDate = businessDateKey(now);
  const currentOperationalDate = getOperationalShift(now).data;
  const filePath = path.join(outputDirectory, `descarga_por_turno_${year}.json`);
  const { initialDate } = await readCheckpoints(client);
  const existingDashboard = await readExistingDashboard(filePath, year);

  const updatedCheckpoints = await readCheckpoints(client);
  let startDate = existingDashboard
    ? updatedCheckpoints.checkpoints.get(dashboardCheckpointSource) || initialDate
    : initialDate;
  if (startDate < yearStart) {
    startDate = yearStart;
  }
  if (startDate > currentOperationalDate) {
    startDate = currentOperationalDate;
  }

  const rows = await readRowsSince(client, startDate, currentOperationalDate);
  const currentFiveByTwoShift = currentOperationalDate >= shiftTransitionDate
    ? await readCurrentFiveByTwoShift(client, now)
    : null;
  const currentTurnofolga = currentFiveByTwoShift
    ? null
    : await readCurrentDayOff(client, currentOperationalDate);
  const refreshedDashboard = buildDescargasDashboard(
    rows,
    year,
    0,
    now,
    currentTurnofolga,
    currentFiveByTwoShift,
  );
  const dashboard = mergeAnnualDescargasDashboard(
    existingDashboard,
    refreshedDashboard,
    startDate,
    currentOperationalDate,
  );
  await fs.mkdir(outputDirectory, { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.tmp`;
  let temporaryFileExists = false;
  try {
    await fs.writeFile(temporaryPath, `${JSON.stringify(dashboard, null, 2)}\n`, "utf8");
    temporaryFileExists = true;
    await fs.rename(temporaryPath, filePath);
    temporaryFileExists = false;
  } finally {
    if (temporaryFileExists) {
      await fs.unlink(temporaryPath);
    }
  }
  await setCheckpointDate(client, dashboardCheckpointSource, currentDate);
  return { filePath, year, rebuiltFrom: startDate };
}

module.exports = { invalidateAnnualDescargasJson, writeAnnualDescargasJson };
