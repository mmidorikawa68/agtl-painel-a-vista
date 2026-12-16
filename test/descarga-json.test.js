const assert = require("node:assert/strict");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const test = require("node:test");
const { buildDescargasDashboard } = require("../descarga-dashboard");
const {
  invalidateAnnualDescargasJson,
  writeAnnualDescargasJson,
} = require("../descarga-json");

test("gera JSON anual e refaz desde a data operacional de uma carga histórica", async () => {
  const outputDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "agtl-descargas-"));
  const checkpoints = new Map([
    ["descargas_reconciliacao_inicial", "2026-01-01"],
    ["descargas", "2026-10-15"],
  ]);
  const queryRanges = [];
  const client = {
    async query(sql, values = []) {
      if (sql.includes("SELECT fonte,")) {
        return {
          rows: [...checkpoints].map(([fonte, ultima_data_processada]) => ({
            fonte,
            ultima_data_processada,
          })),
        };
      }
      if (sql.includes("SELECT ultima_data_processada::text")) {
        const date = checkpoints.get(values[0]);
        return { rowCount: date ? 1 : 0, rows: date ? [{ ultima_data_processada: date }] : [] };
      }
      if (sql.includes("SELECT 1 FROM public.painel_importacao_controle")) {
        return { rowCount: checkpoints.has(values[0]) ? 1 : 0, rows: [] };
      }
      if (sql.includes("UPDATE public.painel_importacao_controle")) {
        checkpoints.set(values[0], values[1]);
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("INSERT INTO public.painel_importacao_controle")) {
        checkpoints.set(values[0], values[1]);
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("WITH descarga_com_turno")) {
        queryRanges.push(values);
        const row = (date) => ({
            data_turno: date,
            turno_base: "A",
            turnofolga: null,
            produto: "Soja",
            pesoliquido: 1000,
        });
        return {
          rows: values[0] === "2026-10-19"
            ? [row("2026-10-19"), row("2026-11-09")]
            : [row("2026-11-09")],
        };
      }
      if (sql.includes("FROM public.turnodescarga")) {
        return { rows: [] };
      }
      throw new Error(`Consulta inesperada no teste: ${sql}`);
    },
  };

  try {
    const now = new Date("2026-11-09T13:00:00.000Z");
    const firstWrite = await writeAnnualDescargasJson(client, { now, outputDirectory });
    const filePath = path.join(outputDirectory, "descarga_por_turno_2026.json");
    const initialData = JSON.parse(await fs.readFile(filePath, "utf8"));

    assert.equal(firstWrite.rebuiltFrom, "2026-01-01");
    assert.equal(initialData.ano, 2026);
    assert.equal(initialData.dias.find(({ data }) => data === "2026-11-09").quantidade, 1);
    assert.equal(checkpoints.get("descargas"), "2026-11-09");

    await invalidateAnnualDescargasJson(client, "2026-10-20 04:00:00", now);
    assert.equal(checkpoints.get("descargas"), "2026-10-19");
    const historicalWrite = await writeAnnualDescargasJson(client, { now, outputDirectory });
    const updatedData = JSON.parse(await fs.readFile(filePath, "utf8"));

    assert.equal(historicalWrite.rebuiltFrom, "2026-10-19");
    assert.deepEqual(queryRanges.at(-1), ["2026-10-19", "2026-11-09"]);
    assert.equal(updatedData.dias.find(({ data }) => data === "2026-10-19").quantidade, 1);
    assert.equal(updatedData.dias.find(({ data }) => data === "2026-11-09").quantidade, 1);
    assert.equal(checkpoints.get("descargas"), "2026-11-09");
  } finally {
    await fs.rm(outputDirectory, { recursive: true, force: true });
  }
});

test("usa o turno cadastrado e a data de início da escala 12x36", async () => {
  const outputDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "agtl-descargas-12x36-"));
  const checkpoints = new Map([
    ["descargas_reconciliacao_inicial", "2026-12-16"],
    ["descargas", "2026-12-16"],
  ]);
  let shiftQuery = "";
  const existingDashboard = buildDescargasDashboard(
    [],
    2026,
    0,
    new Date("2026-12-15T12:00:00.000Z"),
  );
  const client = {
    async query(sql) {
      if (sql.includes("SELECT fonte,")) {
        return {
          rows: [...checkpoints].map(([fonte, ultima_data_processada]) => ({
            fonte,
            ultima_data_processada,
          })),
        };
      }
      if (sql.includes("WITH descarga_com_turno")) {
        shiftQuery = sql;
        return {
          rows: [{
            data_turno: "2026-12-16",
            turno_base: "A-D",
            turnofolga: null,
            produto: "Soja",
            pesoliquido: 1200,
          }],
        };
      }
      if (sql.includes("to_char(dataturno, 'YYYY-MM-DD HH24:MI:SS')")) {
        return {
          rows: [{ dataturno: "2026-12-16 07:00:00", turno5x2: "A-D" }],
        };
      }
      if (sql.includes("UPDATE public.painel_importacao_controle")) {
        checkpoints.set("descargas", "2026-12-16");
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("INSERT INTO public.painel_importacao_controle")) {
        checkpoints.set("descargas", "2026-12-16");
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("SELECT 1 FROM public.painel_importacao_controle")) {
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`Consulta inesperada no teste: ${sql}`);
    },
  };

  try {
    await fs.mkdir(outputDirectory, { recursive: true });
    await fs.writeFile(
      path.join(outputDirectory, "descarga_por_turno_2026.json"),
      JSON.stringify(existingDashboard),
    );
    await writeAnnualDescargasJson(client, {
      now: new Date("2026-12-16T15:00:00.000Z"),
      outputDirectory,
    });
    const filePath = path.join(outputDirectory, "descarga_por_turno_2026.json");
    const dashboard = JSON.parse(await fs.readFile(filePath, "utf8"));
    const firstNewScheduleDay = dashboard.dias.find(({ data }) => data === "2026-12-16");

    assert.equal(dashboard.turnoAtual.turno, "A-D");
    assert.equal(firstNewScheduleDay.turnos["A-D"], 1);
    assert.equal(firstNewScheduleDay.turnos.F, undefined);
    assert.match(shiftQuery, /COALESCE\(\s*td\.dataturno::date/);
    assert.match(shiftQuery, /td\.turno5x2/);
    assert.match(shiftQuery, /dataturno > d\.datasaida - INTERVAL '12 hours'/);
  } finally {
    await fs.rm(outputDirectory, { recursive: true, force: true });
  }
});
