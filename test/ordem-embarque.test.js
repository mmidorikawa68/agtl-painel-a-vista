const assert = require("node:assert/strict");
const ExcelJS = require("exceljs");
const test = require("node:test");
const {
  compareOrderNumbers,
  checkpointAfterImport,
  expurgoMilliseconds,
  enrichOrderRows,
  nextReprocessOrder,
  orderNumberAtOrAfter,
  parseOrderNumber,
  parseSourceRows,
  preserveEarlierOrders,
  productivityColor,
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

test("adds the current hourly minimum rate for a Super Berço vessel", () => {
  const records = enrichOrderRows([
    {
      numero: "0001/2026",
      navio: "Navio A - 81205",
      produto: "SOJA",
      apelido_id: 23,
      qtde: 1000,
    },
  ], [{
    navio: "Navio A - 81205",
    berco: "214",
    produto: "FARELO DE SOJA",
    apelido_id: 23,
    cod_ocorrencia: 999,
    datahorainicio: "2026-03-02 10:00:00",
    datahoratermino: "2026-03-02 12:00:00",
    quantidade: 400,
  }], {
    superbercoRows: [{ navio: "Navio A", programacao: "81205" }],
    minimumRates: [
      {
        data_inicial: "2026-03-01",
        data_final: null,
        berco: "214",
        produto: "GRÃOS",
        prancha_hora: 500,
      },
      {
        data_inicial: "2026-03-02",
        data_final: null,
        berco: "214",
        produto: "FARELOS",
        prancha_hora: 700,
      },
    ],
  });

  assert.equal(records[0].programacao_superberco, "81205");
  assert.equal(records[0].prancha_hora, 700);
});

test("uses the applicable minimum rate and productivity color for vessels outside Super Berço", () => {
  const [record] = enrichOrderRows([{
    numero: "0002/2026",
    navio: "Navio Regular",
    produto: "SOJA",
    apelido_id: 23,
    qtde: 500000,
  }], [{
    navio: "Navio Regular",
    berco: "214",
    produto: "SOJA",
    apelido_id: 23,
    cod_ocorrencia: 999,
    datahorainicio: "2026-03-02 08:00:00",
    datahoratermino: "2026-03-02 09:00:00",
    quantidade: 500000,
  }], {
    minimumRates: [{
      data_inicial: "2026-03-01",
      data_final: null,
      berco: "214",
      produto: "GRAOS",
      prancha_hora: 450,
    }],
  });

  assert.equal(record.programacao_superberco, null);
  assert.equal(record.prancha_hora, 450);
  assert.equal(record.produtividade_tph, 500);
  assert.equal(record.produtividade_cor, "VERDE");
});

test("calculates productive hours and throughput, deduplicating silo-split operation durations", () => {
  const [record] = enrichOrderRows([{
    numero: "0001/2026",
    navio: "Navio Produtivo",
    produto: "SOJA",
    apelido_id: 23,
    qtde: 500000,
  }], [
    {
      navio: "Navio Produtivo",
      produto: "SOJA",
      cod_ocorrencia: 999,
      datahorainicio: "2026-03-02 08:00:00",
      datahoratermino: "2026-03-02 09:00:00",
      quantidade: 300000,
    },
    {
      navio: "Navio Produtivo",
      produto: "SOJA",
      cod_ocorrencia: 999,
      datahorainicio: "2026-03-02 08:00:00",
      datahoratermino: "2026-03-02 09:00:00",
      quantidade: 200000,
    },
    {
      navio: "Navio Produtivo",
      produto: "SOJA",
      cod_ocorrencia: 31,
      datahorainicio: "2026-03-02 09:00:00",
      datahoratermino: "2026-03-02 10:00:00",
    },
    {
      navio: "Navio Produtivo",
      produto: "SOJA",
      cod_ocorrencia: 32,
      datahorainicio: "2026-03-02 10:00:00",
      datahoratermino: "2026-03-02 10:30:00",
    },
    {
      navio: "Navio Produtivo",
      produto: "SOJA",
      cod_ocorrencia: 33,
      datahorainicio: "2026-03-02 10:30:00",
      datahoratermino: "2026-03-02 10:50:00",
    },
    {
      navio: "Navio Produtivo",
      produto: "SOJA",
      cod_ocorrencia: 34,
      datahorainicio: "2026-03-02 10:50:00",
      datahoratermino: "2026-03-02 11:00:00",
    },
    {
      navio: "Navio Produtivo",
      produto: "SOJA",
      cod_ocorrencia: 1000,
      datahorainicio: "2026-03-02 11:00:00",
      datahoratermino: null,
    },
  ], {
    operationCodes: [
      { codigo: 31, expurgo: "00:45:00" },
      { codigo: 32, expurgo: "TOTAL" },
      { codigo: 33, expurgo: "01:00" },
      { codigo: 34, expurgo: null },
    ],
  });

  assert.equal(record.status, "FINALIZADO");
  assert.equal(record.horas_trabalhadas, 1);
  assert.equal(record.horas_paradas, 2);
  assert.equal(record.horas_expurgadas, 95 / 60);
  assert.equal(record.horas_produtivas, 85 / 60);
  assert.equal(record.produtividade_tph, 500 / (85 / 60));
});

test("leaves productivity unavailable for incomplete event intervals and rejects unmapped codes", () => {
  const order = [{
    numero: "0001/2026",
    navio: "Navio em operação",
    produto: "SOJA",
    apelido_id: 23,
    qtde: 500000,
  }];
  const [incomplete] = enrichOrderRows(order, [{
    navio: "Navio em operação",
    cod_ocorrencia: 999,
    datahorainicio: "2026-03-02 08:00:00",
    datahoratermino: null,
    quantidade: 500000,
  }]);

  assert.equal(incomplete.horas_produtivas, null);
  assert.equal(incomplete.produtividade_tph, null);
  assert.throws(
    () => enrichOrderRows(order, [{
      navio: "Navio em operação",
      cod_ocorrencia: 35,
      datahorainicio: "2026-03-02 08:00:00",
      datahoratermino: "2026-03-02 08:30:00",
    }]),
    /não está cadastrado em codigos_operacao/,
  );
  assert.equal(expurgoMilliseconds("01:02:03", "teste"), 3723000);
  assert.equal(expurgoMilliseconds("TOTAL", "teste"), Infinity);
  assert.throws(() => expurgoMilliseconds("1h", "teste"), /Expurgo inválido/);
});

test("applies the distinct productivity color thresholds by vessel status", () => {
  assert.equal(productivityColor("FINALIZADO", 500, 500), "VERDE");
  assert.equal(productivityColor("FINALIZADO", 499, 500), "VERMELHO");
  assert.equal(productivityColor("EM ATENDIMENTO", 525, 500), "LARANJA");
  assert.equal(productivityColor("EM ATENDIMENTO", 500, 500), "LARANJA");
  assert.equal(productivityColor("EM ATENDIMENTO", 526, 500), "VERDE");
  assert.equal(productivityColor("EM ATENDIMENTO", 499, 500), "VERMELHO");
  assert.equal(productivityColor("AGUARDANDO", 600, 500), null);
  assert.equal(productivityColor("EM ATENDIMENTO", 600, null), null);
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
