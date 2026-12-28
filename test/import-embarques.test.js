const test = require("node:test");
const assert = require("node:assert/strict");
const ExcelJS = require("exceljs");
const {
  buildEmbarqueRows,
  dateKeyFromExcelValue,
  excelDateTime,
  getExporterAliasId,
  normalizeProduct,
  parseSourceRows,
  splitQuantity,
} = require("../import-embarques");

function sourceRow(overrides = {}) {
  return {
    rowNumber: 8,
    datahorainicio: "2026-03-10 08:30:00",
    datahoratermino: "2026-03-10 10:00:00",
    navio: "Navio de teste",
    produto: "SOJA",
    berco: "213",
    agencia: "Agência",
    operador: "Operador",
    cod_ocorrencia: 999,
    exportador: "Exportador Exemplo Ltda.",
    az: "A/B",
    quantidade: 1001,
    ...overrides,
  };
}

test("converts Excel date and time values to local timestamps without timezone shifts", () => {
  const date = new Date(Date.UTC(2026, 2, 10));
  const start = new Date(Date.UTC(1899, 11, 30, 8, 30));
  assert.equal(dateKeyFromExcelValue(date, false, 8), "2026-03-10");
  assert.equal(
    excelDateTime(dateCell(date), timeCell(start, "8:30"), false, 8, true),
    "2026-03-10 08:30:00",
  );
  assert.equal(
    excelDateTime(dateCell(date), timeCell(0, "00:00"), false, 8, true),
    "2026-03-10 00:00:00",
  );
  assert.equal(dateKeyFromExcelValue(46100, false, 8), "2026-03-19");
});

function dateCell(value) {
  return { value };
}

function timeCell(value, text) {
  return { value, text };
}

test("filters rows before the checkpoint before requiring their start time", () => {
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet("Rel. Embarque");
  worksheet.addRow([
    "NAVIO",
    "PRODUTO",
    "BERÇO",
    "AGENCIA",
    "OPERADOR",
    "DATA",
    "INÍCIO",
    "TÉRMINO",
    "CÓD. OCORRÊNCIA",
    "EXPORTADOR",
    "AZ",
    "QTDE",
  ]);
  worksheet.addRow([
    "Antigo",
    "SOJA",
    "213",
    null,
    null,
    new Date(Date.UTC(2023, 2, 8)),
    null,
    null,
    1000,
    null,
    null,
    null,
  ]);
  worksheet.addRow([
    "Atual",
    "SOJA EM GRÃOS",
    "213",
    null,
    null,
    new Date(Date.UTC(2026, 2, 10)),
    0,
    null,
    1000,
    null,
    null,
    null,
  ]);

  const rows = parseSourceRows(worksheet, false, "2026-01-01");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].datahorainicio, "2026-03-10 00:00:00");
  assert.equal(rows[0].navio, "Atual");
  assert.equal(rows[0].produto, "SOJA");
  assert.throws(
    () => parseSourceRows(worksheet, false, "2023-03-08"),
    /Horário de início ausente na linha 2/,
  );
});

test("parses non-operating occurrence codes without requiring shipment quantity or exporter data", () => {
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet("Rel. Embarque");
  worksheet.addRow([
    "NAVIO",
    "PRODUTO",
    "BERÇO",
    "AGENCIA",
    "OPERADOR",
    "DATA",
    "INÍCIO",
    "TÉRMINO",
    "CÓD. OCORRÊNCIA",
    "EXPORTADOR",
    "AZ",
    "QTDE",
  ]);
  worksheet.addRow([
    "Navio parado",
    "PARADA OPERACIONAL",
    "213",
    null,
    null,
    new Date(Date.UTC(2026, 2, 10)),
    0.25,
    0.2708333333333333,
    35,
    null,
    null,
    null,
  ]);

  const [row] = parseSourceRows(worksheet, false, "2026-01-01");
  assert.equal(row.cod_ocorrencia, 35);
  assert.equal(row.produto, "PARADA OPERACIONAL");
  assert.equal(row.datahoratermino, "2026-03-10 06:30:00");
  assert.equal(row.quantidade, null);
  assert.equal(row.az, null);
  assert.equal(row.exportador, null);
});

test("classifies farelos separately from SOJA and MILHO", () => {
  assert.equal(normalizeProduct("sOJA EM GRÃOS", 8), "SOJA");
  assert.equal(normalizeProduct("SOJA TRANSGÊNICA", 8), "SOJA");
  assert.equal(normalizeProduct("MILHO ÚMIDO", 8), "MILHO");
  assert.equal(normalizeProduct("FARELO DE SOJA", 8), "FARELO");
  assert.equal(normalizeProduct("FARELO DE MILHO", 8), "FARELO");
  assert.equal(normalizeProduct("FARELO DE TRIGO", 8), "FARELO");
  assert.throws(() => normalizeProduct("SORGO", 8), /PRODUTO não reconhecido/);
  assert.throws(() => normalizeProduct("SOJA / MILHO", 8), /PRODUTO não reconhecido/);
});

test("splits quantities with integer rounding and corrects the first silo to the total", () => {
  assert.deepEqual(splitQuantity(1001, ["50.00", "50.00"], 8), [500, 501]);
  assert.deepEqual(splitQuantity(999, ["50.00", "50.00"], 8), [499, 500]);
  assert.deepEqual(splitQuantity(100, ["33.33", "33.33", "33.34"], 8), [34, 33, 33]);
  assert.deepEqual(
    splitQuantity(10000000, ["55.0254500", "44.9745500"], 8),
    [5502545, 4497455],
  );
  assert.throws(() => splitQuantity(100, ["50.00", "49.99"], 8), /100,00%/);
  assert.throws(() => splitQuantity(100, ["50.00000001", "49.99999999"], 8), /Percentual inválido/);
});

test("matches the exporter case-insensitively and rejects ambiguous mappings", () => {
  const mappings = [
    { tem_no_nome: "EXPORTADOR EXEMPLO", apelido_id: 23 },
  ];
  assert.equal(getExporterAliasId("Empresa exportador exemplo LTDA", mappings, 8), 23);
  assert.throws(
    () => getExporterAliasId("Empresa exportador exemplo LTDA", [
      ...mappings,
      { tem_no_nome: "EXEMPLO", apelido_id: 24 },
    ], 8),
    /encontrou 2 correspondências/,
  );
});

test("accepts multiple exporter names that map to the same alias", () => {
  const mappings = [
    { tem_no_nome: "COMERCIO", apelido_id: 21 },
    { tem_no_nome: "COMERCIO JRB", apelido_id: 21 },
    { tem_no_nome: "JRB", apelido_id: 21 },
  ];
  assert.equal(getExporterAliasId("COMERCIO JRB", mappings, 8911), 21);
});

test("code 1000 imports only the five specified fields", () => {
  const [record] = buildEmbarqueRows(
    [sourceRow({ cod_ocorrencia: 1000 })],
    [],
    [],
  );
  assert.deepEqual(record, {
    datahorainicio: "2026-03-10 08:30:00",
    datahoratermino: null,
    navio: "Navio de teste",
    produto: "SOJA",
    berco: "213",
    agencia: null,
    operador: null,
    cod_ocorrencia: 1000,
    silo_origem: null,
    quantidade: null,
    apelido_id: null,
  });
});

test("uses the last effective percentage rule and creates one row per silo", () => {
  const records = buildEmbarqueRows(
    [sourceRow({ datahorainicio: "2026-03-10 08:30:00.000005" })],
    [{ tem_no_nome: "EXPORTADOR EXEMPLO", apelido_id: 23 }],
    [
      {
        id_perc: 1,
        dataembarque: "2026-03-01 00:00:00.000000",
        silos: "A/B",
        percentual: ["40.00", "60.00"],
      },
      {
        id_perc: 2,
        dataembarque: "2026-03-10 08:30:00.000004",
        silos: "A/B",
        percentual: ["50.00", "50.00"],
      },
      {
        id_perc: 3,
        dataembarque: "2026-03-10 08:30:00.000006",
        silos: "A/B",
        percentual: ["90.00", "10.00"],
      },
    ],
  );
  assert.deepEqual(
    records.map(({ silo_origem, quantidade }) => [silo_origem, quantidade]),
    [["A", 500], ["B", 501]],
  );
  assert.ok(records.every((record) => record.apelido_id === 23));
});
