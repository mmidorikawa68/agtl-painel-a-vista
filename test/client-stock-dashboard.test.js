const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  loadClientStocksForDate,
  loadLatestClientStocks,
  writeAnnualClientStockJson,
} = require("../client-stock-dashboard");

test("writes annual history and serves latest active client balances from JSON", async () => {
  const outputDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "agtl-client-stock-"));
  try {
    const archivedFile = path.join(outputDirectory, "estoque_por_clientes_2024.json");
    const archivedContents = JSON.stringify({
      ano: 2024,
      atualizadoEm: "2026-01-02T12:00:00.000Z",
      dataInicio: null,
      dataFim: null,
      registros: [],
    }) + "\n";
    await fs.writeFile(archivedFile, archivedContents, "utf8");
    const records = [
      {
        data: "2025-12-31",
        apelido_id: 2,
        cliente: "Água",
        produto: "SOJA",
        estoque: 8000,
        retencao: 20,
        disponivel: 7980,
      },
      {
        data: "2026-01-01",
        apelido_id: 2,
        cliente: "Água",
        produto: "MILHO",
        estoque: 6000,
        retencao: 15,
        disponivel: 5985,
      },
      {
        data: "2026-01-01",
        apelido_id: 2,
        cliente: "Água",
        produto: "SOJA",
        estoque: 0,
        retencao: 20,
        disponivel: -20,
      },
      {
        data: "2026-01-02",
        apelido_id: 4,
        cliente: "Beta",
        produto: "SOJA",
        estoque: 9000,
        retencao: 23,
        disponivel: 8977,
      },
    ];
    const updatedAt = new Date("2026-01-02T12:00:00.000Z");
    const files = await writeAnnualClientStockJson(records, {
      outputDirectory,
      updatedAt,
    });

    assert.deepEqual(files, [
      "estoque_por_clientes_2025.json",
      "estoque_por_clientes_2026.json",
      "estoque_por_clientes.json",
      "estoque_por_clientes_anos.json",
    ]);
    const historicalFile = JSON.parse(await fs.readFile(
      path.join(outputDirectory, "estoque_por_clientes_2025.json"),
      "utf8",
    ));
    assert.equal(historicalFile.ano, 2025);
    assert.equal(historicalFile.atualizadoEm, updatedAt.toISOString());
    assert.deepEqual(historicalFile.registros, [records[0]]);
    assert.deepEqual(JSON.parse(await fs.readFile(
      path.join(outputDirectory, "estoque_por_clientes_anos.json"),
      "utf8",
    )), { anos: [2025, 2026] });
    assert.equal(await fs.readFile(archivedFile, "utf8"), archivedContents);

    const latest = await loadLatestClientStocks({ outputDirectory });
    assert.equal(latest.dataReferencia, "2026-01-02");
    assert.deepEqual(
      latest.registros.map(({ cliente, produto }) => [cliente, produto]),
      [
        ["Água", "MILHO"],
        ["Beta", "SOJA"],
      ],
    );
    assert.equal(latest.registros[0].estoque, 6000);
    assert.equal(latest.atualizadoEm, updatedAt.toISOString());

    const historical = await loadClientStocksForDate("2026-01-01", { outputDirectory });
    assert.equal(historical.dataReferencia, "2026-01-01");
    assert.equal(historical.ultimaDataDisponivel, "2026-01-02");
    assert.deepEqual(
      historical.registros.map(({ cliente, produto }) => [cliente, produto]),
      [["Água", "MILHO"]],
    );

    const earlier = await loadClientStocksForDate("2025-12-31", { outputDirectory });
    assert.deepEqual(
      earlier.registros.map(({ cliente, produto }) => [cliente, produto]),
      [["Água", "SOJA"]],
    );
    await assert.rejects(
      loadClientStocksForDate("2026-02-31", { outputDirectory }),
      { code: "INVALID_CLIENT_STOCK_DATE" },
    );
    await assert.rejects(
      loadClientStocksForDate("2026-01-03", { outputDirectory }),
      { code: "CLIENT_STOCK_DATE_OUT_OF_RANGE" },
    );
  } finally {
    await fs.rm(outputDirectory, { recursive: true, force: true });
  }
});

test("fails explicitly if the client stock JSON has not been generated", async () => {
  const outputDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "agtl-client-stock-empty-"));
  try {
    await assert.rejects(
      loadLatestClientStocks({ outputDirectory }),
      { code: "CLIENT_STOCK_JSON_NOT_FOUND" },
    );
  } finally {
    await fs.rm(outputDirectory, { recursive: true, force: true });
  }
});
