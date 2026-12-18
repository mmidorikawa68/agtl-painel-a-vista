const assert = require("node:assert/strict");
const ExcelJS = require("exceljs");
const test = require("node:test");
const {
  compareOrderNumbers,
  checkpointAfterImport,
  enrichOrderRows,
  nextReprocessOrder,
  orderNumberAtOrAfter,
  parseOrderNumber,
  parseSourceRows,
  preserveEarlierOrders,
  toOrderTableRow,
} = require("../import-ordem-embarque");

test("parses and compares sequence numbers by year then numeric order", () => {
  assert.deepEqual(parseOrderNumber("0009/2026"), { sequence: 9, year: 2026 });
  assert.equal(parseOrderNumber("9/2026"), null);
  assert.equal(compareOrderNumbers("0010/2026", "0009/2026"), 1);
  assert.equal(compareOrderNumbers("9999/2025", "0001/2026"), -1);
  assert.equal(orderNumberAtOrAfter("0002/2026", "0002/2026"), true);
  assert.equal(orderNumberAtOrAfter("0001/2026", "0002/2026"), false);
});

test("parses the order sheet from the checkpoint and ignores workbook start, end, and belt weight", () => {
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet("Ordem de Embarque");
  worksheet.addRow([
    "NÚMERO",
    "NAVIO",
    "PRODUTO",
    "EXPORTADOR",
    "QUANTIDADE",
    "INÍCIO",
    "TÉRMINO",
    "PESO FITA",
  ]);
  worksheet.addRow(["0003/2026", "Navio C", "SOJA", "Empresa A", "2.000.000", "ignorar", "ignorar", "999"]);
  worksheet.addRow(["0001/2026", "Navio A", "MILHO", "Empresa A", "200", "ignorar", "ignorar", "999"]);
  worksheet.addRow(["0002/2026", "Navio B", "SOJA", "Empresa A", 300, "ignorar", "ignorar", "999"]);

  const parsed = parseSourceRows(
    worksheet,
    [{ tem_no_nome: "EMPRESA A", apelido_id: 23 }],
    "0002/2026",
  );
  assert.deepEqual(
    parsed.rows.map(({ numero, navio, produto, apelido_id, qtde }) => [
      numero,
      navio,
      produto,
      apelido_id,
      qtde,
    ]),
    [
      ["0002/2026", "Navio B", "SOJA", 23, 300],
      ["0003/2026", "Navio C", "SOJA", 23, 2000000],
    ],
  );
  assert.equal(parsed.ignoredNumbers, 0);

  worksheet.addRow(["Sem número", "Navio sem ordem", "SOJA", "Empresa A", "100"]);
  const withInvalidNumber = parseSourceRows(
    worksheet,
    [{ tem_no_nome: "EMPRESA A", apelido_id: 23 }],
    "0002/2026",
  );
  assert.equal(withInvalidNumber.ignoredNumbers, 1);
  worksheet.addRow(["0004/2026", "Navio D", "SOJA", "Empresa A", ""]);
  assert.throws(
    () => parseSourceRows(
      worksheet,
      [{ tem_no_nome: "EMPRESA A", apelido_id: 23 }],
      "0002/2026",
    ),
    /QUANTIDADE ausente/,
  );
});

test("derives vessel status, exporter dates, belt weight, and berth from embark records", () => {
  const orderRows = [
    { numero: "0001/2026", navio: "Navio A", produto: "SOJA", apelido_id: 23, qtde: 1000 },
    { numero: "0002/2026", navio: "Navio B", produto: "MILHO", apelido_id: 24, qtde: 500 },
    { numero: "0003/2026", navio: "Navio C", produto: "SOJA", apelido_id: 25, qtde: 200 },
  ];
  const shipmentRows = [
    {
      navio: "Navio A",
      berco: "214",
      apelido_id: 23,
      cod_ocorrencia: 999,
      datahorainicio: "2026-03-02 10:00:00",
      datahoratermino: "2026-03-02 12:00:00",
      quantidade: 400,
    },
    {
      navio: "Navio A",
      berco: "215",
      apelido_id: 23,
      cod_ocorrencia: 999,
      datahorainicio: "2026-03-01 08:00:00",
      datahoratermino: "2026-03-01 11:00:00",
      quantidade: 600,
    },
    {
      navio: "Navio A",
      berco: "215",
      apelido_id: null,
      cod_ocorrencia: 1000,
      datahorainicio: "2026-03-03 08:00:00",
      datahoratermino: null,
      quantidade: null,
    },
    {
      navio: "Navio B",
      berco: "213",
      apelido_id: 24,
      cod_ocorrencia: 999,
      datahorainicio: "2026-03-04 08:00:00",
      datahoratermino: "2026-03-04 10:00:00",
      quantidade: 250,
    },
  ];

  const records = enrichOrderRows(orderRows, shipmentRows);
  assert.deepEqual(
    records.map(({ berco, data_inicio, data_termino, peso_fita, status }) => [
      berco,
      data_inicio,
      data_termino,
      peso_fita,
      status,
    ]),
    [
      ["215", "2026-03-01 08:00:00", "2026-03-02 12:00:00", 1000, "FINALIZADO"],
      ["213", "2026-03-04 08:00:00", "2026-03-04 10:00:00", 250, "EM ATENDIMENTO"],
      [null, null, null, 0, "AGUARDANDO"],
    ],
  );
});

test("sets the next checkpoint to the earliest unfinished sequential order", () => {
  assert.equal(
    nextReprocessOrder([
      { numero: "0010/2026", status: "AGUARDANDO" },
      { numero: "0002/2026", status: "FINALIZADO" },
      { numero: "0005/2026", status: "EM ATENDIMENTO" },
      { numero: "fora de sequência", status: "AGUARDANDO" },
    ]),
    "0005/2026",
  );
  assert.equal(
    nextReprocessOrder([
      { numero: "0102/2023", status: "AGUARDANDO" },
      { numero: "0001/2026", status: "FINALIZADO" },
    ], "0001/2026"),
    null,
  );
  assert.equal(
    nextReprocessOrder([
      { numero: "0102/2023", status: "AGUARDANDO" },
      { numero: "0002/2026", status: "EM ATENDIMENTO" },
    ], "0001/2026"),
    "0002/2026",
  );
});

test("keeps a checkpoint at the last imported order when no unfinished order remains", () => {
  const finalizedOrders = [
    { numero: "0001/2026", status: "FINALIZADO" },
    { numero: "0002/2026", status: "FINALIZADO" },
  ];
  assert.equal(
    checkpointAfterImport(finalizedOrders, "0001/2026", "0002/2026"),
    "0002/2026",
  );
  assert.equal(
    checkpointAfterImport(finalizedOrders, "0001/2026", null),
    "0001/2026",
  );
  assert.equal(
    checkpointAfterImport([
      ...finalizedOrders,
      { numero: "0003/2026", status: "EM ATENDIMENTO" },
    ], "0001/2026", "0003/2026"),
    "0003/2026",
  );
});

test("keeps one latest historical row per order before the checkpoint", () => {
  const rows = preserveEarlierOrders([
    { id_ordem: 3, numero: "0102/2023", navio: "Antigo", apelido_id: 1, qtde: 10 },
    { id_ordem: 8, numero: "0102/2023", navio: "Antigo atualizado", apelido_id: 1, qtde: 20 },
    { id_ordem: 9, numero: "0001/2026", navio: "Atual", apelido_id: 2, qtde: 30 },
    { id_ordem: 10, numero: "inválido", navio: "Sem sequência", apelido_id: 3, qtde: 40 },
  ], "0001/2026");

  assert.deepEqual(rows, [
    { numero: "0102/2023", navio: "Antigo atualizado", apelido_id: 1, qtde: 20 },
  ]);
});

test("maps plan records to the existing ordem_embarque schema", () => {
  assert.deepEqual(
    toOrderTableRow({
      numero: "0001/2026",
      navio: "Navio A",
      berco: "214",
      produto: "SOJA",
      apelido_id: 23,
      qtde: 2000,
      data_inicio: "2026-03-01 08:00:00",
      data_termino: "2026-03-02 10:00:00",
      peso_fita: 1800,
      status: "EM ATENDIMENTO",
    }),
    {
      num_ordem: "0001/2026",
      navio: "Navio A",
      produto: "SOJA",
      apelido_id: 23,
      quantidade: 2000,
      data_inicio: "2026-03-01 08:00:00",
      data_termino: "2026-03-02 10:00:00",
      peso_fita: 1800,
      status: "EM ATENDIMENTO",
    },
  );
});
