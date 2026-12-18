const fs = require("node:fs/promises");
const path = require("node:path");

const defaultOutputDirectory = path.join(__dirname, "public", "data");
const clientCollator = new Intl.Collator("pt-BR", { sensitivity: "base" });

function productPriority(product) {
  const normalized = String(product || "").trim().toLocaleUpperCase("pt-BR");
  if (normalized === "SOJA") {
    return 0;
  }
  if (normalized === "MILHO") {
    return 1;
  }
  return 2;
}

function compareClientStocks(first, second) {
  return clientCollator.compare(first.cliente, second.cliente)
    || Number(first.apelido_id) - Number(second.apelido_id)
    || productPriority(first.produto) - productPriority(second.produto)
    || clientCollator.compare(first.produto, second.produto);
}

function compareDatedClientStocks(first, second) {
  return first.data.localeCompare(second.data) || compareClientStocks(first, second);
}

function isDateKey(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

async function writeAnnualClientStockJson(
  rows,
  {
    outputDirectory = defaultOutputDirectory,
    updatedAt = new Date(),
  } = {},
) {
  const byYear = new Map();
  for (const row of rows) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(row.data)) {
      throw new Error(`Data inválida ao gerar JSON do estoque por clientes: "${row.data}".`);
    }
    const year = row.data.slice(0, 4);
    if (!byYear.has(year)) {
      byYear.set(year, []);
    }
    byYear.get(year).push(row);
  }

  await fs.mkdir(outputDirectory, { recursive: true });
  const fileNames = [];
  for (const [year, records] of byYear) {
    records.sort(compareDatedClientStocks);
    const dashboard = {
      ano: Number(year),
      atualizadoEm: updatedAt.toISOString(),
      dataInicio: records[0].data,
      dataFim: records[records.length - 1].data,
      registros: records,
    };
    const fileName = `estoque_por_clientes_${year}.json`;
    const filePath = path.join(outputDirectory, fileName);
    await writeJsonAtomically(filePath, dashboard);
    fileNames.push(fileName);
  }

  const currentDashboard = buildCurrentClientStock(rows, updatedAt);
  const currentFileName = "estoque_por_clientes.json";
  await writeJsonAtomically(path.join(outputDirectory, currentFileName), currentDashboard);
  fileNames.push(currentFileName);

  const years = Array.from(byYear.keys())
    .map(Number)
    .sort((first, second) => first - second);
  const yearsFileName = "estoque_por_clientes_anos.json";
  await writeJsonAtomically(
    path.join(outputDirectory, yearsFileName),
    { anos: years },
  );
  fileNames.push(yearsFileName);
  return fileNames;
}

async function writeJsonAtomically(filePath, data) {
  const temporaryPath = `${filePath}.${process.pid}.tmp`;
  let temporaryFileExists = false;
  try {
    await fs.writeFile(temporaryPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    temporaryFileExists = true;
    await fs.rename(temporaryPath, filePath);
    temporaryFileExists = false;
  } finally {
    if (temporaryFileExists) {
      await fs.unlink(temporaryPath);
    }
  }
}

function getLatestClientStocks(rows) {
  const latestStocks = new Map();
  let dataReferencia = null;
  for (const row of rows) {
    if (!dataReferencia || row.data > dataReferencia) {
      dataReferencia = row.data;
    }
    const key = `${row.apelido_id}\u0000${row.produto}`;
    const previous = latestStocks.get(key);
    if (!previous || row.data >= previous.data) {
      latestStocks.set(key, row);
    }
  }
  return {
    dataReferencia,
    registros: Array.from(latestStocks.values())
      .filter((row) => row.estoque !== 0)
      .sort(compareClientStocks)
      .map(({ data, produto, apelido_id, cliente, estoque, retencao, disponivel }) => ({
        data,
        produto,
        apelido_id,
        cliente,
        estoque,
        retencao,
        disponivel,
      })),
  };
}

function buildCurrentClientStock(rows, updatedAt) {
  const latest = getLatestClientStocks(rows);
  return {
    atualizadoEm: updatedAt.toISOString(),
    ...latest,
    ultimaDataDisponivel: latest.dataReferencia,
  };
}

function validateClientStockRecord(row, fileName) {
  if (
    !isDateKey(row.data)
    || !Number.isInteger(row.apelido_id)
    || typeof row.cliente !== "string"
    || !row.cliente.trim()
    || typeof row.produto !== "string"
    || !Number.isSafeInteger(row.estoque)
    || !Number.isSafeInteger(row.retencao)
    || !Number.isSafeInteger(row.disponivel)
  ) {
    throw new Error(`Registro inválido no JSON de estoque por clientes: ${fileName}.`);
  }
}

async function loadLatestClientStocks({ outputDirectory = defaultOutputDirectory } = {}) {
  const fileName = "estoque_por_clientes.json";
  const filePath = path.join(outputDirectory, fileName);
  let contents;
  try {
    contents = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
    const missingError = new Error(
      "O JSON do estoque por clientes ainda não foi gerado.",
    );
    missingError.code = "CLIENT_STOCK_JSON_NOT_FOUND";
    throw missingError;
  }

  let data;
  try {
    data = JSON.parse(contents);
  } catch (error) {
    throw new Error(`JSON do estoque por clientes inválido: ${filePath}.`, { cause: error });
  }
  if (
    !data
    || typeof data.atualizadoEm !== "string"
    || (data.dataReferencia !== null && !isDateKey(data.dataReferencia))
    || (data.ultimaDataDisponivel !== null && !isDateKey(data.ultimaDataDisponivel))
    || data.ultimaDataDisponivel !== data.dataReferencia
    || !Array.isArray(data.registros)
  ) {
    throw new Error(`Estrutura inválida no JSON de estoque por clientes: ${filePath}.`);
  }
  for (const row of data.registros) {
    validateClientStockRecord(row, fileName);
  }
  return {
    ...data,
    registros: [...data.registros].sort(compareClientStocks),
  };
}

async function loadClientStocksForDate(date, { outputDirectory = defaultOutputDirectory } = {}) {
  if (!isDateKey(date)) {
    const error = new Error("Data inválida para consultar o estoque por clientes.");
    error.code = "INVALID_CLIENT_STOCK_DATE";
    throw error;
  }
  const current = await loadLatestClientStocks({ outputDirectory });
  if (current.ultimaDataDisponivel && date > current.ultimaDataDisponivel) {
    const error = new Error("A data selecionada é posterior ao último estoque disponível.");
    error.code = "CLIENT_STOCK_DATE_OUT_OF_RANGE";
    throw error;
  }

  const files = await fs.readdir(outputDirectory);
  const annualFiles = files
    .map((fileName) => ({
      fileName,
      year: /^estoque_por_clientes_(\d{4})\.json$/.exec(fileName)?.[1],
    }))
    .filter(({ year }) => year && year <= date.slice(0, 4))
    .sort((first, second) => first.year.localeCompare(second.year));
  const latestStocks = new Map();
  for (const { fileName, year } of annualFiles) {
    const filePath = path.join(outputDirectory, fileName);
    let data;
    try {
      data = JSON.parse(await fs.readFile(filePath, "utf8"));
    } catch (error) {
      throw new Error(`JSON anual de estoque por clientes inválido: ${filePath}.`, {
        cause: error,
      });
    }
    if (
      data?.ano !== Number(year)
      || !Array.isArray(data.registros)
      || typeof data.atualizadoEm !== "string"
    ) {
      throw new Error(`Estrutura inválida no JSON anual de estoque por clientes: ${fileName}.`);
    }
    for (const row of data.registros) {
      validateClientStockRecord(row, fileName);
      if (row.data.slice(0, 4) !== year) {
        throw new Error(`Registro inválido no JSON anual de estoque por clientes: ${fileName}.`);
      }
      if (row.data > date) {
        continue;
      }
      const key = `${row.apelido_id}\u0000${row.produto}`;
      const previous = latestStocks.get(key);
      if (!previous || row.data >= previous.data) {
        latestStocks.set(key, row);
      }
    }
  }

  return {
    atualizadoEm: current.atualizadoEm,
    dataReferencia: date,
    ultimaDataDisponivel: current.ultimaDataDisponivel,
    registros: Array.from(latestStocks.values())
      .filter((row) => row.estoque !== 0)
      .sort(compareClientStocks)
      .map(({ data, produto, apelido_id, cliente, estoque, retencao, disponivel }) => ({
        data,
        produto,
        apelido_id,
        cliente,
        estoque,
        retencao,
        disponivel,
      })),
  };
}

module.exports = {
  defaultOutputDirectory,
  isDateKey,
  loadClientStocksForDate,
  loadLatestClientStocks,
  writeAnnualClientStockJson,
};
