const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  associateDescargasWithSilos,
  buildSiloStockRows,
  normalizeStockProduct,
  writeAnnualSiloJson,
} = require("../estoque-silos");

function row(overrides = {}) {
  return {
    iddescarga: 1,
    datasaida: "2026-01-01 08:00:00.000000",
    pesoliquido: 1000,
    produto: "Soja em grãos",
    silo: "A",
    ...overrides,
  };
}

test("associa cada descarga à rota anterior mais recente do mesmo produto", () => {
  const associated = associateDescargasWithSilos([
    row({
      iddescarga: 18046,
      datasaida: "2026-08-22 08:00:00.000000",
    }),
    row({
      iddescarga: 18047,
      datasaida: "2026-08-22 08:30:00.000000",
      produto: "Milho em grãos",
    }),
    row({
      iddescarga: 18048,
      datasaida: "2026-08-18 10:00:00.000000",
    }),
  ], [{
    idrotamovim: 1,
    data_hora_inicio: "2026-08-19 00:00:00.000000",
    produto: "SOJA",
    silo_destino: "B",
  }, {
    idrotamovim: 2,
    data_hora_inicio: "2026-08-21 00:00:00.000000",
    produto: "MILHO",
    silo_destino: "A",
  }]);

  assert.deepEqual(associated.map(({ iddescarga, silo }) => [iddescarga, silo]), [
    [18046, "B"],
    [18047, "A"],
  ]);
});

test("soma descargas, subtrai embarques e carrega o saldo para o dia seguinte", () => {
  const rows = buildSiloStockRows({
    startDate: "2026-01-01",
    endDate: "2026-01-02",
    descargas: [row()],
    embarques: [{
      idembarque: 1,
      cod_ocorrencia: 999,
      datahorainicio: "2026-01-01 18:00:00.000000",
      silo_origem: "A",
      quantidade: 100,
    }, {
      idembarque: 2,
      cod_ocorrencia: 999,
      datahorainicio: "2026-01-02 18:00:00.000000",
      silo_origem: "A",
      quantidade: 200,
    }],
    movements: [],
  });

  assert.deepEqual(rows.filter(({ silo }) => silo === "A"), [
    {
      data: "2026-01-01",
      silo: "A",
      produto: "SOJA",
      sd_anterior: 0,
      descargas: 1000,
      embarques: 100,
      sd_atual: 900,
    },
    {
      data: "2026-01-02",
      silo: "A",
      produto: "SOJA",
      sd_anterior: 900,
      descargas: 0,
      embarques: 200,
      sd_atual: 700,
    },
  ]);
});

test("CLEAN UP usa a hora de término, ajusta o saldo a zero e libera o silo", () => {
  const rows = buildSiloStockRows({
    startDate: "2026-01-01",
    endDate: "2026-01-03",
    descargas: [
      row(),
      row({
        iddescarga: 2,
        datasaida: "2026-01-03 11:00:00.000000",
        pesoliquido: 200,
        produto: "Milho em grãos",
      }),
    ],
    embarques: [{
      idembarque: 1,
      cod_ocorrencia: 999,
      datahorainicio: "2026-01-03 08:00:00.000000",
      silo_origem: "A",
      quantidade: 1100,
    }],
    movements: [{
      idrotamovim: 4,
      descricao: "CLEAN UP",
      data_hora_inicio: "2026-01-02 08:00:00.000000",
      data_hora_termino: "2026-01-03 10:00:00.000000",
      silo_origem: "A",
    }],
  });

  assert.deepEqual(rows.filter(({ silo }) => silo === "A").map((entry) => [
    entry.data,
    entry.produto,
    entry.descargas,
    entry.embarques,
    entry.sd_atual,
  ]), [
    ["2026-01-01", "SOJA", 1000, 0, 1000],
    ["2026-01-02", "SOJA", 0, 0, 1000],
    ["2026-01-03", "MILHO", 300, 1100, 200],
  ]);
});

test("CLEAN UP pode registrar ajuste negativo para zerar saldo positivo", () => {
  const rows = buildSiloStockRows({
    startDate: "2026-01-01",
    endDate: "2026-01-02",
    descargas: [row()],
    embarques: [],
    movements: [{
      idrotamovim: 2,
      descricao: "CLEAN UP",
      data_hora_inicio: "2026-01-01 09:00:00.000000",
      data_hora_termino: "2026-01-02 09:00:00.000000",
      silo_origem: "A",
    }],
  });

  assert.deepEqual(rows.filter(({ silo }) => silo === "A").map((entry) => [
    entry.data,
    entry.descargas,
    entry.sd_atual,
    entry.produto,
  ]), [
    ["2026-01-01", 1000, 1000, "SOJA"],
    ["2026-01-02", -1000, 0, null],
  ]);
});

test("transfere saldo total e contabiliza QUEBRA e VARREDURA como saídas", () => {
  const rows = buildSiloStockRows({
    startDate: "2026-01-01",
    endDate: "2026-01-02",
    descargas: [row()],
    embarques: [],
    movements: [{
      idrotamovim: 2,
      descricao: "TRANSILAGEM",
      data_hora_inicio: "2026-01-02 08:00:00.000000",
      silo_origem: "A",
      silo_destino: "B",
      qtde: null,
    }, {
      idrotamovim: 3,
      descricao: "QUEBRA",
      data_hora_inicio: "2026-01-02 09:00:00.000000",
      silo_origem: "B",
      qtde: 100,
    }, {
      idrotamovim: 4,
      descricao: "VARREDURA",
      data_hora_inicio: "2026-01-02 10:00:00.000000",
      silo_origem: "B",
      qtde: 50,
    }],
  });

  assert.deepEqual(rows.filter(({ data }) => data === "2026-01-02").map((entry) => [
    entry.silo,
    entry.produto,
    entry.descargas,
    entry.sd_atual,
  ]), [
    ["A", "SOJA", -1000, 0],
    ["B", "SOJA", 850, 850],
    ["C", null, 0, 0],
  ]);
});

test("TRANSFERENCIA debits the origin, credits the destination, and supports one silo", () => {
  const rows = buildSiloStockRows({
    startDate: "2026-01-01",
    endDate: "2026-01-02",
    descargas: [row()],
    embarques: [],
    movements: [{
      idrotamovim: 1,
      descricao: "TRANSFERENCIA",
      data_hora_inicio: "2026-01-02 08:00:00.000000",
      produto: "SOJA",
      silo_origem: "A",
      silo_destino: "B",
      qtde: 300,
    }, {
      idrotamovim: 2,
      descricao: "TRANSFERENCIA",
      data_hora_inicio: "2026-01-02 09:00:00.000000",
      produto: "MILHO",
      silo_destino: "C",
      qtde: 125,
    }, {
      idrotamovim: 3,
      descricao: "TRANSFERENCIA",
      data_hora_inicio: "2026-01-02 10:00:00.000000",
      produto: "SOJA",
      silo_origem: "B",
      qtde: 50,
    }],
  });

  assert.deepEqual(rows.filter(({ data }) => data === "2026-01-02").map((entry) => [
    entry.silo,
    entry.produto,
    entry.descargas,
    entry.sd_atual,
  ]), [
    ["A", "SOJA", -300, 700],
    ["B", "SOJA", 250, 250],
    ["C", "MILHO", 125, 125],
  ]);
});

test("TRANSFERENCIA cannot add a different product to an occupied silo", () => {
  assert.throws(() => buildSiloStockRows({
    startDate: "2026-01-01",
    endDate: "2026-01-02",
    descargas: [row()],
    embarques: [],
    movements: [{
      idrotamovim: 1,
      descricao: "TRANSFERENCIA",
      data_hora_inicio: "2026-01-02 08:00:00.000000",
      produto: "MILHO",
      silo_destino: "A",
      qtde: 100,
    }],
  }), /tenta adicionar MILHO ao silo A/);
});

test("rejects a product change before a completed CLEAN UP", () => {
  assert.throws(() => buildSiloStockRows({
    startDate: "2026-01-01",
    endDate: "2026-01-02",
    descargas: [
      row(),
      row({
        iddescarga: 2,
        datasaida: "2026-01-02 08:00:00.000000",
        produto: "Milho",
      }),
    ],
    embarques: [],
    movements: [],
  }), /sem CLEAN UP concluído/);
});

test("requires CLEAN UP before changing product even after the balance reaches zero", () => {
  assert.throws(() => buildSiloStockRows({
    startDate: "2026-01-01",
    endDate: "2026-01-02",
    descargas: [
      row(),
      row({
        iddescarga: 2,
        datasaida: "2026-01-02 08:00:00.000000",
        produto: "Milho",
        pesoliquido: 500,
      }),
    ],
    embarques: [{
      idembarque: 1,
      cod_ocorrencia: 999,
      datahorainicio: "2026-01-01 09:00:00.000000",
      silo_origem: "A",
      quantidade: 1000,
    }],
    movements: [],
  }), /sem CLEAN UP concluído/);
});

test("writes annual JSON with daily records and cleanup date", async () => {
  const outputDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "agtl-estoque-silos-"));
  try {
    const updatedAt = new Date("2026-01-03T12:00:00.000Z");
    const records = [{
      data: "2026-01-03",
      silo: "A",
      produto: "MILHO",
      sd_anterior: 0,
      descargas: 1200,
      embarques: 0,
      sd_atual: 1200,
    }];
    const files = await writeAnnualSiloJson(
      records,
      [{ silo: "A", data: "2026-01-02" }],
      { outputDirectory, updatedAt },
    );
    const output = JSON.parse(await fs.readFile(
      path.join(outputDirectory, "estoque_por_silos_2026.json"),
      "utf8",
    ));

    assert.deepEqual(files, [
      "estoque_por_silos_2026.json",
      "estoque_por_silos_anos.json",
    ]);
    assert.deepEqual(JSON.parse(await fs.readFile(
      path.join(outputDirectory, "estoque_por_silos_anos.json"),
      "utf8",
    )), { anos: [2026] });
    assert.equal(output.ano, 2026);
    assert.equal(output.silos.A.ultima_limpeza, "2026-01-02");
    assert.deepEqual(output.registros, records);
  } finally {
    await fs.rm(outputDirectory, { recursive: true, force: true });
  }
});

test("normalizes the mapped product text from descargas", () => {
  assert.equal(normalizeStockProduct("Soja em grãos", "test"), "SOJA");
  assert.equal(normalizeStockProduct("MILHO ÚMIDO", "test"), "MILHO");
});
