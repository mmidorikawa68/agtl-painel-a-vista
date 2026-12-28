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

function elapsedMilliseconds(start, end, context) {
  if (!start || !end) {
    return null;
  }
  const startMilliseconds = Date.parse(`${String(start).replace(" ", "T")}Z`);
  const endMilliseconds = Date.parse(`${String(end).replace(" ", "T")}Z`);
  if (!Number.isFinite(startMilliseconds) || !Number.isFinite(endMilliseconds)) {
    throw new Error(`Data/hora inválida em ${context}.`);
  }
  if (endMilliseconds < startMilliseconds) {
    throw new Error(`Término anterior ao início em ${context}.`);
  }
  return endMilliseconds - startMilliseconds;
}

function expurgoMilliseconds(value, context) {
  if (value === null || value === undefined || String(value).trim() === "") {
    return 0;
  }
  const normalized = String(value).trim().toLocaleUpperCase("pt-BR");
  if (normalized === "TOTAL") {
    return Infinity;
  }
  const match = /^(\d{1,3}):([0-5]\d)(?::([0-5]\d))?$/.exec(normalized);
  if (!match) {
    throw new Error(
      `Expurgo inválido em codigos_operacao para ${context}: "${value}". Use TOTAL, vazio ou H:MM[:SS].`,
    );
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3] || 0);
  return ((hours * 60 + minutes) * 60 + seconds) * 1000;
}

function operationCodeMap(operationCodes) {
  const codes = new Map();
  for (const operation of operationCodes) {
    const code = Number(operation.codigo);
    if (!Number.isInteger(code)) {
      throw new Error(`Código inválido em codigos_operacao: "${operation.codigo}".`);
    }
    if (codes.has(code)) {
      throw new Error(`Código ${code} duplicado em codigos_operacao.`);
    }
    codes.set(code, operation);
  }
  return codes;
}

function normalizeBerth(value) {
  const berth = String(value || "").trim();
  const number = Number(berth);
  return Number.isInteger(number) ? String(number) : normalizeHeader(berth);
}

function minimumRateCategory(product) {
  const normalized = normalizeHeader(product);
  if (!normalized) {
    return null;
  }
  return normalized.includes("FARELO") ? "FARELOS" : "GRAOS";
}

function findMinimumHourlyRate(berth, product, timestamp, minimumRates) {
  const normalizedBerth = normalizeBerth(berth);
  const category = minimumRateCategory(product);
  const effectiveDate = String(timestamp || "").slice(0, 10);
  if (!normalizedBerth || !category || !/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate)) {
    return null;
  }

  const eligibleRates = minimumRates.filter((rate) => {
    const startDate = String(rate.data_inicial || "").slice(0, 10);
    const endDate = rate.data_final == null
      ? null
      : String(rate.data_final).slice(0, 10);
    return normalizeBerth(rate.berco) === normalizedBerth
      && normalizeHeader(rate.produto) === category
      && /^\d{4}-\d{2}-\d{2}$/.test(startDate)
      && startDate <= effectiveDate
      && (!endDate || endDate >= effectiveDate);
  }).sort((first, second) =>
    String(second.data_inicial).localeCompare(String(first.data_inicial)),
  );
  if (!eligibleRates.length) {
    return null;
  }
  if (
    eligibleRates.length > 1
    && String(eligibleRates[0].data_inicial).slice(0, 10)
      === String(eligibleRates[1].data_inicial).slice(0, 10)
  ) {
    throw new Error(
      `Há mais de uma prancha mínima vigente para o berço ${berth} e produto ${category} em ${effectiveDate}.`,
    );
  }
  const amount = Number(eligibleRates[0].prancha_hora);
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error(
      `Prancha mínima inválida para o berço ${berth} e produto ${category} em ${effectiveDate}.`,
    );
  }
  return amount;
}

function productivityColor(status, rate, minimumRate) {
  if (
    !Number.isFinite(rate)
    || !Number.isFinite(minimumRate)
    || minimumRate <= 0
  ) {
    return null;
  }
  const ratio = rate / minimumRate;
  if (status === statuses.finished) {
    return ratio >= 1 ? "VERDE" : "VERMELHO";
  }
  if (status === statuses.inProgress) {
    if (ratio > 1.05) {
      return "VERDE";
    }
    return ratio >= 1 ? "LARANJA" : "VERMELHO";
  }
  return null;
}

function enrichOrderRows(
  orderRows,
  shipmentRows,
  {
    superbercoRows = [],
    minimumRates = [],
    operationCodes = [],
  } = {},
) {
  const vessels = new Map();
  const exporterShipments = new Map();
  const superbercoByVessel = new Map();
  const superbercoByProgramacao = new Map();
  const codesByNumber = operationCodeMap(operationCodes);
  for (const programacao of superbercoRows) {
    const key = normalizeHeader(programacao.navio);
    const number = String(programacao.programacao || "").trim();
    if (key && !superbercoByVessel.has(key)) {
      superbercoByVessel.set(key, String(programacao.programacao || ""));
    }
    if (number && !superbercoByProgramacao.has(number)) {
      superbercoByProgramacao.set(number, number);
    }
  }
  for (const shipment of shipmentRows) {
    const vesselName = String(shipment.navio || "").trim();
    if (!vesselName) {
      continue;
    }
    let vessel = vessels.get(vesselName);
    if (!vessel) {
      vessel = {
        has999: false,
        has1000: false,
        berco: null,
        bercoTimestamp: null,
        horasTrabalhadasMs: 0,
        horasParadasMs: 0,
        horasExpurgadasMs: 0,
        quantidadeOperadaKg: 0,
        duracoesCalculadas: new Set(),
        duracaoIncompleta: false,
      };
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

    if (code === 1000) {
      continue;
    }

    const durationEnd = shipment.datahoratermino || null;
    const durationKey = JSON.stringify([
      code,
      shipment.datahorainicio || null,
      durationEnd,
      shipment.produto || null,
    ]);
    const durationIsNew = !vessel.duracoesCalculadas.has(durationKey);
    const operation = code === 999 ? null : codesByNumber.get(code);
    if (code !== 999 && !operation) {
      throw new Error(`O código ${code} não está cadastrado em codigos_operacao.`);
    }
    const expurgoMs = operation
      ? expurgoMilliseconds(operation.expurgo, `código ${code}`)
      : 0;
    const durationMs = elapsedMilliseconds(
      shipment.datahorainicio,
      durationEnd,
      `embarque ${vesselName}/${code}`,
    );
    if (durationMs === null) {
      vessel.duracaoIncompleta = true;
    } else if (durationIsNew) {
      vessel.duracoesCalculadas.add(durationKey);
      if (code === 999) {
        vessel.horasTrabalhadasMs += durationMs;
      } else {
        vessel.horasParadasMs += durationMs;
        vessel.horasExpurgadasMs += Math.min(durationMs, expurgoMs);
      }
    }

    if (code !== 999) {
      continue;
    }

    vessel.quantidadeOperadaKg += nonNegativeInteger(
      shipment.quantidade,
      `embarque ${vesselName}`,
    );
    if (
      shipment.datahorainicio
      && (
        !vessel.pranchaTimestamp
        || compareTimestamp(shipment.datahorainicio, vessel.pranchaTimestamp) > 0
      )
    ) {
      vessel.pranchaTimestamp = String(shipment.datahorainicio);
      vessel.pranchaBerco = berco || vessel.berco;
      vessel.pranchaProduto = shipment.produto || null;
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
    const vesselName = normalizeHeader(order.navio);
    const programacaoNumber = /(?:^|\s-\s)(\d+)$/.exec(String(order.navio || "").trim())?.[1];
    const programacao = superbercoByVessel.get(vesselName)
      || (programacaoNumber && superbercoByProgramacao.get(programacaoNumber))
      || null;
    const status = vessel?.has1000
      ? statuses.finished
      : vessel?.has999
        ? statuses.inProgress
        : statuses.waiting;
    const pranchaHora = findMinimumHourlyRate(
      vessel?.pranchaBerco,
      vessel?.pranchaProduto,
      vessel?.pranchaTimestamp,
      minimumRates,
    );
    const horasTrabalhadas = vessel ? vessel.horasTrabalhadasMs / 3600000 : 0;
    const horasParadas = vessel ? vessel.horasParadasMs / 3600000 : 0;
    const horasExpurgadas = vessel ? vessel.horasExpurgadasMs / 3600000 : 0;
    const horasProdutivas = vessel && !vessel.duracaoIncompleta
      ? horasTrabalhadas + horasParadas - horasExpurgadas
      : null;
    const produtividade = horasProdutivas > 0
      ? (vessel.quantidadeOperadaKg / 1000) / horasProdutivas
      : null;
    const corProdutividade = productivityColor(
      status,
      produtividade,
      pranchaHora,
    );
    return {
      ...order,
      berco: vessel?.berco || null,
      programacao_superberco: programacao,
      prancha_hora: pranchaHora,
      horas_trabalhadas: horasTrabalhadas,
      horas_paradas: horasParadas,
      horas_expurgadas: horasExpurgadas,
      horas_produtivas: horasProdutivas,
      duracao_incompleta: Boolean(vessel?.duracaoIncompleta),
      produtividade_tph: produtividade,
      produtividade_cor: corProdutividade,
      data_inicio: exporter?.dataInicio || null,
      data_termino: exporter?.dataTermino || null,
      peso_fita: exporter?.pesoFita || 0,
      status,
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
       produto,
       apelido_id,
       cod_ocorrencia,
       to_char(datahorainicio, 'YYYY-MM-DD HH24:MI:SS.US') AS datahorainicio,
       to_char(datahoratermino, 'YYYY-MM-DD HH24:MI:SS.US') AS datahoratermino,
       quantidade
     FROM public.embarques
     WHERE navio = ANY($1::text[])
     ORDER BY datahorainicio, idembarque`,
    [vessels],
  );
  return result.rows;
}

async function readOperationCodes(client) {
  const result = await client.query(
    `SELECT codigo::text AS codigo, expurgo
     FROM public.codigos_operacao`,
  );
  return result.rows;
}

async function readSuperbercoProgramacoes(client) {
  const result = await client.query(
    `SELECT navio, programacao::text AS programacao
     FROM public.superberco
     WHERE NULLIF(BTRIM(navio), '') IS NOT NULL
       AND NULLIF(BTRIM(programacao::text), '') IS NOT NULL`,
  );
  return result.rows;
}

async function readMinimumRates(client) {
  const result = await client.query(
    `SELECT
       to_char(data_inicial, 'YYYY-MM-DD') AS data_inicial,
       to_char(data_final, 'YYYY-MM-DD') AS data_final,
       berco::text AS berco,
       produto,
       prancha_hora
     FROM public.prancha_minima
     WHERE data_inicial IS NOT NULL
       AND berco IS NOT NULL
       AND NULLIF(BTRIM(produto), '') IS NOT NULL`,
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
    const [superbercoRows, minimumRates, operationCodes] = await Promise.all([
      readSuperbercoProgramacoes(client),
      readMinimumRates(client),
      readOperationCodes(client),
    ]);
    const enrichedOrders = enrichOrderRows(orderRows, shipments, {
      superbercoRows,
      minimumRates,
      operationCodes,
    });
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
  findMinimumHourlyRate,
  findColumns,
  nextReprocessOrder,
  orderNumberAtOrAfter,
  expurgoMilliseconds,
  parseOrderNumber,
  parseSourceRows,
  preserveEarlierOrders,
  productivityColor,
  toOrderTableRow,
  writeDashboardJson,
};
