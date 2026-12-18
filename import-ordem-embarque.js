const fs = require("node:fs/promises");
const path = require("node:path");
const ExcelJS = require("exceljs");
const { Pool } = require("pg");
const {
  getExporterAliasId,
  normalizeProduct,
} = require("./import-embarques");
const { uploadDashboardJsonFiles } = require("./firebase-upload");

const checkpointDescription = "ORDEM DE EMBARQUE";
const spreadsheetPath = process.env.EMBARQUES_XLSX_PATH
  || "\\\\srvportal\\painelagtl\\AGTL - Base Relatório Embarque.xlsx";
const outputPath = path.join(__dirname, "public", "data", "ordem_embarque.json");
const targetColumns = [
  "num_ordem",
  "navio",
  "produto",
  "apelido_id",
  "quantidade",
  "data_inicio",
  "data_termino",
  "peso_fita",
  "status",
];
const recordColumns = [
  "numero",
  "navio",
  "produto",
  "apelido_id",
  "qtde",
  "data_inicio",
  "data_termino",
  "peso_fita",
  "status",
];
const requiredHeaders = ["NUMERO", "NAVIO", "PRODUTO", "EXPORTADOR", "QUANTIDADE"];
const statuses = {
  waiting: "AGUARDANDO",
  inProgress: "EM ATENDIMENTO",
  finished: "FINALIZADO",
};

function normalizeHeader(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .replace(/\s+/g, " ")
    .toLocaleUpperCase("pt-BR");
}

function unwrapCellValue(value) {
  if (!value || typeof value !== "object" || value instanceof Date) {
    return value;
  }
  if (Object.hasOwn(value, "result")) {
    return value.result;
  }
  if (Array.isArray(value.richText)) {
    return value.richText.map((item) => item.text || "").join("");
  }
  if (typeof value.text === "string") {
    return value.text;
  }
  return value;
}

function cellText(cell) {
  const value = unwrapCellValue(cell.value);
  if (value === null || value === undefined) {
    return "";
  }
  return String(value).trim();
}

function findColumns(worksheet) {
  for (let rowNumber = 1; rowNumber <= Math.min(10, worksheet.rowCount); rowNumber += 1) {
    const columns = new Map();
    worksheet.getRow(rowNumber).eachCell((cell, columnNumber) => {
      const header = normalizeHeader(cellText(cell));
      if (requiredHeaders.includes(header)) {
        if (columns.has(header)) {
          throw new Error(`Cabeçalho duplicado na planilha: ${header}.`);
        }
        columns.set(header, columnNumber);
      }
    });
    if (requiredHeaders.every((header) => columns.has(header))) {
      return { headerRowNumber: rowNumber, columns };
    }
  }
  throw new Error(
    `A aba Ordem de Embarque deve conter: ${requiredHeaders.join(", ")}.`,
  );
}

function parseOrderNumber(value) {
  const match = /^(\d{4})\/(\d{4})$/.exec(String(value || "").trim());
  if (!match) {
    return null;
  }
  const sequence = Number(match[1]);
  const year = Number(match[2]);
  if (sequence < 1 || year < 2000 || year > 2100) {
    return null;
  }
  return { sequence, year };
}

function compareOrderNumbers(first, second) {
  const firstValue = parseOrderNumber(first);
  const secondValue = parseOrderNumber(second);
  if (!firstValue || !secondValue) {
    throw new Error("Não é possível comparar números de ordem inválidos.");
  }
  return firstValue.year - secondValue.year || firstValue.sequence - secondValue.sequence;
}

function orderNumberAtOrAfter(value, checkpoint) {
  return compareOrderNumbers(value, checkpoint) >= 0;
}

function nextReprocessOrder(orders, checkpoint = null) {
  const pendingNumbers = orders
    .filter((order) =>
      order.status !== statuses.finished
      && parseOrderNumber(order.numero)
      && (!checkpoint || orderNumberAtOrAfter(order.numero, checkpoint)),
    )
    .map(({ numero }) => numero)
    .sort(compareOrderNumbers);
  return pendingNumbers[0] || null;
}

function checkpointAfterImport(orders, checkpoint, lastImportedOrder) {
  return nextReprocessOrder(orders, checkpoint)
    || lastImportedOrder
    || checkpoint
    || null;
}

function preserveEarlierOrders(rows, checkpoint) {
  if (!checkpoint) {
    return [];
  }
  const previousByNumber = new Map();
  for (const row of rows) {
    const numero = String(row.numero || "").trim();
    if (!parseOrderNumber(numero) || orderNumberAtOrAfter(numero, checkpoint)) {
      continue;
    }
    const existing = previousByNumber.get(numero);
    if (!existing || Number(row.id_ordem) > Number(existing.id_ordem)) {
      previousByNumber.set(numero, { ...row, numero });
    }
  }
  return [...previousByNumber.values()].map(({ id_ordem, ...order }) => order);
}

function toOrderTableRow(order) {
  return {
    num_ordem: order.numero,
    navio: order.navio,
    produto: order.produto,
    apelido_id: order.apelido_id,
    quantidade: order.qtde,
    data_inicio: order.data_inicio,
    data_termino: order.data_termino,
    peso_fita: order.peso_fita,
    status: order.status,
  };
}

function parseQuantity(value, rowNumber) {
  const raw = unwrapCellValue(value);
  const text = String(raw ?? "").trim();
  if (!text) {
    throw new Error(`QUANTIDADE ausente na linha ${rowNumber}.`);
  }
  const normalized = /^\d{1,3}(?:\.\d{3})+$/.test(text)
    ? text.replace(/\./g, "")
    : text;
  const amount = typeof raw === "number" ? raw : Number(normalized);
  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw new Error(`QUANTIDADE inválida na linha ${rowNumber}.`);
  }
  return amount;
}

function parseSourceRows(worksheet, mappings, checkpoint) {
  const { headerRowNumber, columns } = findColumns(worksheet);
  const sourceRows = [];
  let ignoredNumbers = 0;
  for (let rowNumber = headerRowNumber + 1; rowNumber <= worksheet.rowCount; rowNumber += 1) {
    const row = worksheet.getRow(rowNumber);
    const cell = (name) => row.getCell(columns.get(name));
    const numero = cellText(cell("NUMERO"));
    const navio = cellText(cell("NAVIO"));
    const produto = cellText(cell("PRODUTO"));
    const exportador = cellText(cell("EXPORTADOR"));
    const rawQuantity = unwrapCellValue(cell("QUANTIDADE").value);
    if (!numero && !navio && !produto && !exportador && (rawQuantity === null || rawQuantity === "")) {
      continue;
    }

    const orderNumber = parseOrderNumber(numero);
    if (!orderNumber) {
      ignoredNumbers += 1;
      continue;
    }
    if (checkpoint && !orderNumberAtOrAfter(numero, checkpoint)) {
      continue;
    }
    if (!navio) {
      throw new Error(`NAVIO ausente na linha ${rowNumber}.`);
    }
    sourceRows.push({
      numero,
      navio,
      produto: normalizeProduct(produto, rowNumber),
      apelido_id: getExporterAliasId(exportador, mappings, rowNumber),
      qtde: parseQuantity(rawQuantity, rowNumber),
    });
  }
  sourceRows.sort((first, second) =>
    compareOrderNumbers(first.numero, second.numero)
    || first.numero.localeCompare(second.numero, "pt-BR"),
  );
  return { rows: sourceRows, ignoredNumbers };
}

function compareTimestamp(first, second) {
  return String(first || "").localeCompare(String(second || ""));
}

function nonNegativeInteger(value, context) {
  const amount = Number(value);
  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw new Error(`Quantidade inválida em ${context}.`);
  }
  return amount;
}

function enrichOrderRows(orderRows, shipmentRows) {
  const vessels = new Map();
  const exporterShipments = new Map();
  for (const shipment of shipmentRows) {
    const vesselName = String(shipment.navio || "").trim();
    if (!vesselName) {
      continue;
    }
    let vessel = vessels.get(vesselName);
    if (!vessel) {
      vessel = { has999: false, has1000: false, berco: null, bercoTimestamp: null };
      vessels.set(vesselName, vessel);
    }
    const code = Number(shipment.cod_ocorrencia);
    if (code === 999) {
      vessel.has999 = true;
    } else if (code === 1000) {
      vessel.has1000 = true;
    }

    const berco = String(shipment.berco || "").trim();
    const timestamp = String(shipment.datahorainicio || "");
    if (
      berco
      && (
        !vessel.bercoTimestamp
        || compareTimestamp(timestamp, vessel.bercoTimestamp) > 0
      )
    ) {
      vessel.berco = berco;
      vessel.bercoTimestamp = timestamp;
    }

    if (code !== 999) {
      continue;
    }
    const apelidoId = Number(shipment.apelido_id);
    if (!Number.isSafeInteger(apelidoId) || apelidoId < 1) {
      continue;
    }
    const key = `${vesselName}\u0000${apelidoId}`;
    let exporter = exporterShipments.get(key);
    if (!exporter) {
      exporter = { dataInicio: null, dataTermino: null, pesoFita: 0 };
      exporterShipments.set(key, exporter);
    }
    const start = shipment.datahorainicio || null;
    const end = shipment.datahoratermino || start;
    if (start && (!exporter.dataInicio || compareTimestamp(start, exporter.dataInicio) < 0)) {
      exporter.dataInicio = start;
    }
    if (end && (!exporter.dataTermino || compareTimestamp(end, exporter.dataTermino) > 0)) {
      exporter.dataTermino = end;
    }
    exporter.pesoFita += nonNegativeInteger(
      shipment.quantidade,
      `embarque ${vesselName}/${apelidoId}`,
    );
  }

  return orderRows.map((order) => {
    const vessel = vessels.get(order.navio);
    const exporter = exporterShipments.get(`${order.navio}\u0000${order.apelido_id}`);
    return {
      ...order,
      berco: vessel?.berco || null,
      data_inicio: exporter?.dataInicio || null,
      data_termino: exporter?.dataTermino || null,
      peso_fita: exporter?.pesoFita || 0,
      status: vessel?.has1000
        ? statuses.finished
        : vessel?.has999
          ? statuses.inProgress
          : statuses.waiting,
    };
  });
}

function checkpointPoolOptions() {
  return {
    user: process.env.PGUSER || "postgres",
    host: process.env.PGHOST || "localhost",
    database: process.env.PGDATABASE || "agtl_painel_a_vista",
    password: process.env.PGPASSWORD,
    port: Number(process.env.PGPORT || 5432),
  };
}

async function readWorkbook(filePath) {
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.readFile(filePath);
  } catch (error) {
    throw new Error(`Não foi possível ler a planilha ${filePath}.`, { cause: error });
  }
  const worksheet = workbook.getWorksheet("Ordem de Embarque");
  if (!worksheet) {
    throw new Error('A planilha não contém a aba "Ordem de Embarque".');
  }
  return worksheet;
}

async function readCheckpoint(client) {
  const result = await client.query(
    `SELECT reprocessar_ordem
     FROM public.controle_estoque
     WHERE descricao = $1
       AND silo IS NULL
       AND apelido_id IS NULL
     FOR UPDATE`,
    [checkpointDescription],
  );
  if (result.rowCount !== 1) {
    throw new Error(
      `O checkpoint ${checkpointDescription} está ausente ou duplicado em controle_estoque.`,
    );
  }
  const checkpoint = result.rows[0].reprocessar_ordem;
  if (checkpoint !== null && !parseOrderNumber(checkpoint)) {
    throw new Error(`O checkpoint ${checkpointDescription} deve estar no formato 0001/2026.`);
  }
  return checkpoint;
}

async function readPreviousOrders(client, checkpoint) {
  const result = await client.query(
    `SELECT id_ordem, num_ordem::text AS numero, navio, produto, apelido_id, quantidade AS qtde
     FROM public.ordem_embarque
     ORDER BY id_ordem`,
  );
  return preserveEarlierOrders(result.rows, checkpoint);
}

async function readMappings(client) {
  const result = await client.query(
    `SELECT tem_no_nome, apelido_id
     FROM public.depara_cliente
     WHERE NULLIF(BTRIM(tem_no_nome), '') IS NOT NULL`,
  );
  return result.rows;
}

async function readShipments(client, orderRows) {
  const vessels = [...new Set(orderRows.map(({ navio }) => navio))];
  if (!vessels.length) {
    return [];
  }
  const result = await client.query(
    `SELECT
       navio,
       berco,
       apelido_id,
       cod_ocorrencia,
       to_char(datahorainicio, 'YYYY-MM-DD HH24:MI:SS.US') AS datahorainicio,
       to_char(datahoratermino, 'YYYY-MM-DD HH24:MI:SS.US') AS datahoratermino,
       quantidade
     FROM public.embarques
     WHERE navio = ANY($1::text[])
       AND cod_ocorrencia IN (999, 1000)`,
    [vessels],
  );
  return result.rows;
}

async function readExporterNames(client, orderRows) {
  const aliasIds = [...new Set(orderRows.map(({ apelido_id }) => apelido_id))];
  if (!aliasIds.length) {
    return new Map();
  }
  const result = await client.query(
    `SELECT id, apelido
     FROM public.apelidos
     WHERE id = ANY($1::integer[])`,
    [aliasIds],
  );
  const names = new Map(result.rows.map((row) => [Number(row.id), row.apelido]));
  const missing = aliasIds.filter((id) => !names.has(id));
  if (missing.length) {
    throw new Error(`Não há apelido cadastrado para apelido_id ${missing.join(", ")}.`);
  }
  return names;
}

async function writeDashboardJson(records, filePath = outputPath) {
  const directory = path.dirname(filePath);
  const temporaryPath = `${filePath}.${process.pid}.tmp`;
  await fs.mkdir(directory, { recursive: true });
  try {
    await fs.writeFile(
      temporaryPath,
      `${JSON.stringify({ atualizadoEm: new Date().toISOString(), registros: records }, null, 2)}\n`,
      "utf8",
    );
    await fs.rename(temporaryPath, filePath);
  } catch (error) {
    await fs.rm(temporaryPath, { force: true });
    throw error;
  }
}

async function updateCheckpoint(client, checkpoint) {
  const result = await client.query(
    `UPDATE public.controle_estoque
     SET reprocessar_ordem = $2
     WHERE descricao = $1
       AND silo IS NULL
       AND apelido_id IS NULL`,
    [checkpointDescription, checkpoint],
  );
  if (result.rowCount !== 1) {
    throw new Error(`Não foi possível atualizar unicamente o checkpoint ${checkpointDescription}.`);
  }
}

async function replaceOrders(client, orders) {
  await client.query("DELETE FROM public.ordem_embarque");
  const batchSize = 500;
  for (let start = 0; start < orders.length; start += batchSize) {
    const batch = orders.slice(start, start + batchSize);
    const values = [];
    const tuples = batch.map((order, rowIndex) => {
      const databaseRow = toOrderTableRow(order);
      const placeholders = targetColumns.map((column, columnIndex) => {
        values.push(databaseRow[column]);
        const index = rowIndex * targetColumns.length + columnIndex + 1;
        return column === "data_inicio" || column === "data_termino"
          ? `$${index}::timestamp`
          : `$${index}`;
      });
      return `(${placeholders.join(", ")})`;
    });
    await client.query(
      `INSERT INTO public.ordem_embarque (${targetColumns.join(", ")})
       VALUES ${tuples.join(", ")}`,
      values,
    );
  }
}

function formatDashboardRows(orders, exporterNames) {
  return orders.map((order) => ({
    ...order,
    apelido_id: Number(order.apelido_id),
    exportador: exporterNames.get(Number(order.apelido_id)),
    qtde: Number(order.qtde),
    peso_fita: Number(order.peso_fita),
  }));
}

async function importOrderEmbarkFromWorkbook(filePath = spreadsheetPath, pool) {
  if (!pool) {
    throw new Error("A conexão PostgreSQL é obrigatória para importar ordens de embarque.");
  }
  const worksheet = await readWorkbook(filePath);
  const client = await pool.connect();
  let transactionStarted = false;
  try {
    await client.query("BEGIN");
    transactionStarted = true;
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext('agtl_ordem_embarque'), 0)",
    );
    await client.query("LOCK TABLE public.ordem_embarque IN SHARE ROW EXCLUSIVE MODE");
    const checkpoint = await readCheckpoint(client);
    const mappings = await readMappings(client);
    const parsedOrders = parseSourceRows(worksheet, mappings, checkpoint);
    const sourceOrders = parsedOrders.rows;
    if (parsedOrders.ignoredNumbers > 0) {
      console.warn(
        `Programação de embarque: ${parsedOrders.ignoredNumbers} linha(s) ignorada(s) `
        + "por não conterem número sequencial válido.",
      );
    }
    const previousOrders = await readPreviousOrders(client, checkpoint);
    const orderRows = [...previousOrders, ...sourceOrders];
    const duplicateNumbers = new Set();
    for (const order of orderRows) {
      if (!parseOrderNumber(order.numero)) {
        continue;
      }
      if (duplicateNumbers.has(order.numero)) {
        throw new Error(`Número de ordem duplicado na tabela: ${order.numero}.`);
      }
      duplicateNumbers.add(order.numero);
    }
    const shipments = await readShipments(client, orderRows);
    const enrichedOrders = enrichOrderRows(orderRows, shipments);
    const exporterNames = await readExporterNames(client, enrichedOrders);
    const dashboardRows = formatDashboardRows(enrichedOrders, exporterNames);
    await replaceOrders(client, enrichedOrders);

    const lastImportedOrder = sourceOrders[sourceOrders.length - 1]?.numero || null;
    const nextCheckpoint = checkpointAfterImport(
      enrichedOrders,
      checkpoint,
      lastImportedOrder,
    );
    await updateCheckpoint(client, nextCheckpoint);
    await client.query("COMMIT");
    transactionStarted = false;
    await writeDashboardJson(dashboardRows);
    return {
      checkpointAnterior: checkpoint,
      checkpointAtual: nextCheckpoint,
      registros: dashboardRows.length,
      atualizados: sourceOrders.length,
      ignorados: parsedOrders.ignoredNumbers,
    };
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Falha ao reverter a sincronização das ordens de embarque:", rollbackError);
      }
    }
    throw error;
  } finally {
    client.release();
  }
}

async function main() {
  const pool = new Pool(checkpointPoolOptions());
  try {
    const result = await importOrderEmbarkFromWorkbook(spreadsheetPath, pool);
    const [upload] = await uploadDashboardJsonFiles([outputPath]);
    console.info(
      `Ordens de embarque atualizadas: ${result.atualizados} ordem(ns); `
      + `${result.ignorados} linha(s) ignorada(s); `
      + `${result.registros} registro(s) na tabela; `
      + `checkpoint ${result.checkpointAnterior || "(vazio)"} -> ${result.checkpointAtual || "(vazio)"}.`,
    );
    console.info(`${upload.fileName} enviado ao Firebase em ${upload.databasePath}.`);
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error("Falha ao atualizar ordens de embarque:", error);
    process.exitCode = 1;
  });
}

module.exports = {
  compareOrderNumbers,
  checkpointAfterImport,
  enrichOrderRows,
  findColumns,
  nextReprocessOrder,
  orderNumberAtOrAfter,
  parseOrderNumber,
  parseSourceRows,
  preserveEarlierOrders,
  toOrderTableRow,
  writeDashboardJson,
};
