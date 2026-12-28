const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  buildClientStockRows,
  mapDescargasToClients,
  recalculateClientStock,
} = require("../estoque-clientes");

test("associa matriz e filiais ao cliente pela raiz de oito dígitos do CNPJ", () => {
  const descargas = mapDescargasToClients(
    [{
      iddescarga: 14,
      cnpjexportador: "12.345.678/0002-90",
      produto: "Soja em grãos",
    }],
    [{ tem_no_cnpj: "12345678", apelido_id: 45 }],
  );

  assert.equal(descargas[0].apelido_id, 45);
  assert.equal(descargas[0].produto, "SOJA");
  assert.throws(
    () => mapDescargasToClients(
      [{
        iddescarga: 15,
        cnpjexportador: "12345678000190",
        produto: "SOJA",
      }],
      [
        { tem_no_cnpj: "12345678", apelido_id: 45 },
        { tem_no_cnpj: "12345678/0002", apelido_id: 46 },
      ],
    ),
    /associada a mais de um cliente/,
  );
});

test("mantém farelos separados de soja no estoque do cliente", () => {
  const rows = buildClientStockRows({
    startDate: "2026-01-01",
    endDate: "2026-01-01",
    previousRows: [],
    descargas: [
      {
        iddescarga: 1,
        datasaida: "2026-01-01 08:00:00",
        apelido_id: 45,
        produto: "FARELO DE SOJA",
        pesoliquido: 1000,
      },
      {
        iddescarga: 2,
        datasaida: "2026-01-01 09:00:00",
        apelido_id: 45,
        produto: "SOJA TRANSGÊNICA",
        pesoliquido: 1000,
      },
    ],
    embarques: [],
    saldoClientes: [],
  });

  assert.deepEqual(
    rows.map(({ produto, estoque }) => [produto, estoque]),
    [["FARELO", 997], ["SOJA", 997]],
  );
});

test("calcula estoque líquido, retenção e ajuste SALDO CLIENTE", () => {
  const rows = buildClientStockRows({
    startDate: "2026-01-01",
    endDate: "2026-01-02",
    previousRows: [{
      apelido_id: 45,
      produto: "SOJA",
      estoque: 900,
      retencao: 20,
    }],
    descargas: [
      {
        iddescarga: 1,
        datasaida: "2026-01-01 08:00:00",
        apelido_id: 45,
        produto: "SOJA",
        pesoliquido: 200,
      },
      {
        iddescarga: 2,
        datasaida: "2026-01-01 08:30:00",
        apelido_id: 45,
        produto: "SOJA",
        pesoliquido: 200,
      },
      {
        iddescarga: 3,
        datasaida: "2026-01-02 10:00:00",
        apelido_id: 45,
        produto: "SOJA",
        pesoliquido: 120,
      },
    ],
    embarques: [
      {
        idembarque: 1,
        datahorainicio: "2026-01-01 09:00:00",
        apelido_id: 45,
        produto: "SOJA",
        quantidade: 100,
      },
      {
        idembarque: 2,
        datahorainicio: "2026-01-02 11:00:00",
        apelido_id: 45,
        produto: "SOJA",
        quantidade: 50,
      },
    ],
    saldoClientes: [{
      idrotamovim: 8,
      data_hora_inicio: "2026-01-02 09:00:00",
      apelido_id: 45,
      produto: "SOJA",
      qtde: 500,
      retencao_tecnica: 40,
    }],
  });

  assert.deepEqual(rows, [
    {
      data: "2026-01-01",
      produto: "SOJA",
      apelido_id: 45,
      estoque: 1198,
      retencao: 22,
      disponivel: 1220,
    },
    {
      data: "2026-01-02",
      produto: "SOJA",
      apelido_id: 45,
      estoque: 570,
      retencao: 40,
      disponivel: 610,
    },
  ]);
});

test("omite dias sem movimentação depois de saldo zero e conserva retenção para novos eventos", () => {
  const rows = buildClientStockRows({
    startDate: "2026-01-01",
    endDate: "2026-01-03",
    previousRows: [{
      apelido_id: 45,
      produto: "SOJA",
      estoque: 0,
      retencao: 15,
    }],
    descargas: [{
      iddescarga: 3,
      datasaida: "2026-01-03 10:00:00",
      apelido_id: 45,
      produto: "SOJA",
      pesoliquido: 200,
    }],
    embarques: [],
    saldoClientes: [],
  });

  assert.deepEqual(rows, [{
    data: "2026-01-03",
    produto: "SOJA",
    apelido_id: 45,
    estoque: 199,
    retencao: 16,
    disponivel: 215,
  }]);
});

test("mantém o snapshot do dia do embarque que zera o estoque", () => {
  const rows = buildClientStockRows({
    startDate: "2026-01-01",
    endDate: "2026-01-02",
    previousRows: [{
      apelido_id: 45,
      produto: "SOJA",
      estoque: 100,
      retencao: 10,
    }],
    descargas: [],
    embarques: [{
      idembarque: 1,
      datahorainicio: "2026-01-01 09:00:00",
      apelido_id: 45,
      produto: "SOJA",
      quantidade: 100,
    }],
    saldoClientes: [],
  });

  assert.deepEqual(rows, [{
    data: "2026-01-01",
    produto: "SOJA",
    apelido_id: 45,
    estoque: 0,
    retencao: 10,
    disponivel: 10,
  }]);
});

test("SALDO CLIENTE substitui estoque e retenção mesmo quando ambos são zerados", () => {
  const rows = buildClientStockRows({
    startDate: "2026-01-01",
    endDate: "2026-01-01",
    previousRows: [{
      apelido_id: 45,
      produto: "SOJA",
      estoque: 800,
      retencao: 12,
    }],
    descargas: [],
    embarques: [],
    saldoClientes: [{
      idrotamovim: 12,
      data_hora_inicio: "2026-01-01 09:00:00",
      apelido_id: 45,
      produto: "SOJA",
      qtde: 0,
      retencao_tecnica: 0,
    }],
  });

  assert.deepEqual(rows, [{
    data: "2026-01-01",
    produto: "SOJA",
    apelido_id: 45,
    estoque: 0,
    retencao: 0,
    disponivel: 0,
  }]);
});

test("aplica transferências de propriedade com quantidade assinada por cliente", () => {
  const rows = buildClientStockRows({
    startDate: "2026-01-01",
    endDate: "2026-01-01",
    descargas: [],
    embarques: [],
    saldoClientes: [],
    transferenciasPropriedade: [
      {
        idrotamovim: 10,
        data_hora_inicio: "2026-01-01 10:00:00",
        apelido_id: 45,
        produto: "SOJA",
        qtde: -250,
      },
      {
        idrotamovim: 11,
        data_hora_inicio: "2026-01-01 10:00:00",
        apelido_id: 46,
        produto: "SOJA",
        qtde: 250,
      },
    ],
    previousRows: [
      { apelido_id: 45, produto: "SOJA", estoque: 1000, retencao: 12 },
      { apelido_id: 46, produto: "SOJA", estoque: 500, retencao: 4 },
    ],
  });

  assert.deepEqual(rows, [
    {
      data: "2026-01-01",
      produto: "SOJA",
      apelido_id: 45,
      estoque: 750,
      retencao: 12,
      disponivel: 762,
    },
    {
      data: "2026-01-01",
      produto: "SOJA",
      apelido_id: 46,
      estoque: 750,
      retencao: 4,
      disponivel: 754,
    },
  ]);
});

test("reprocessa do checkpoint, persiste os saldos e avança o controle", async () => {
  const outputDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "agtl-client-stock-reprocess-"));
  const insertedValues = [];
  const checkpointValues = [];
  let activeQueries = 0;
  let maxConcurrentQueries = 0;
  const client = {
    async query(sql, values = []) {
      activeQueries += 1;
      maxConcurrentQueries = Math.max(maxConcurrentQueries, activeQueries);
      try {
        await new Promise((resolve) => setImmediate(resolve));
        if (sql.includes("SELECT reprocessar_desde::text") && sql.includes("FOR UPDATE")) {
          return { rowCount: 1, rows: [{ reprocessar_desde: "2026-01-01" }] };
        }
        if (sql.includes("FROM public.estoque_por_clientes stock")) {
          return {
            rows: [{
              data: "2026-01-01",
              produto: "SOJA",
              apelido_id: 45,
              cliente: "Cliente 45",
              estoque: 499,
              retencao: 1,
              disponivel: 500,
            }],
          };
        }
        if (sql.includes("SELECT DISTINCT ON (apelido_id, produto)")) {
          assert.match(sql, /DISTINCT ON \(apelido_id, produto\)/);
          assert.deepEqual(values, ["2026-01-01"]);
          return { rows: [] };
        }
        if (sql.includes("FROM public.depara_cliente")) {
          return { rows: [{ tem_no_cnpj: "12345678", apelido_id: 45 }] };
        }
        if (sql.includes("FROM public.descargas")) {
          return {
            rows: [{
              iddescarga: 1,
              datasaida: "2026-01-01 08:00:00.000000",
              cnpjexportador: "12345678000190",
              pesoliquido: 500,
              produto: "SOJA",
            }],
          };
        }
        if (sql.includes("FROM public.embarques")) {
          return { rows: [] };
        }
        if (sql.includes("FROM public.rotamovim")) {
          return { rows: [] };
        }
        if (sql.includes("INSERT INTO public.estoque_por_clientes")) {
          insertedValues.push(...values);
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes("UPDATE public.controle_estoque")) {
          checkpointValues.push(...values);
          return { rowCount: 1, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      } finally {
        activeQueries -= 1;
      }
    },
    release() {},
  };
  const pool = { async connect() { return client; } };

  try {
    const result = await recalculateClientStock(pool, {
      now: new Date("2026-01-01T12:00:00.000Z"),
      outputDirectory,
      publishFiles: async () => [],
    });
    const output = JSON.parse(await fs.readFile(
      path.join(outputDirectory, "estoque_por_clientes_2026.json"),
      "utf8",
    ));

    assert.deepEqual(result, {
      dataInicio: "2026-01-01",
      dataFim: "2026-01-01",
      registros: 1,
      arquivos: [
        "estoque_por_clientes_2026.json",
        "estoque_por_clientes.json",
        "estoque_por_clientes_anos.json",
      ],
    });
    assert.deepEqual(insertedValues, ["2026-01-01", "SOJA", 45, 499, 1, 500]);
    assert.deepEqual(checkpointValues, ["ESTOQUE POR CLIENTES", "2026-01-01"]);
    assert.deepEqual(output.registros, [{
      data: "2026-01-01",
      produto: "SOJA",
      apelido_id: 45,
      cliente: "Cliente 45",
      estoque: 499,
      retencao: 1,
      disponivel: 500,
    }]);
    const currentOutput = JSON.parse(await fs.readFile(
      path.join(outputDirectory, "estoque_por_clientes.json"),
      "utf8",
    ));
    assert.equal(currentOutput.dataReferencia, "2026-01-01");
    assert.deepEqual(currentOutput.registros, output.registros);
    assert.equal(maxConcurrentQueries, 1);
  } finally {
    await fs.rm(outputDirectory, { recursive: true, force: true });
  }
});
