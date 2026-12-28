const path = require("node:path");
const { addDaysToDateKey, businessDateKey } = require("./business-time");
const { uploadDashboardJsonFiles } = require("./firebase-upload");
const {
  defaultOutputDirectory,
  writeAnnualClientStockJson,
} = require("./client-stock-dashboard");

const checkpointDescription = "ESTOQUE POR CLIENTES";
const stockTable = "public.estoque_por_clientes";
const checkpointTable = "public.controle_estoque";

function isDateKey(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function timestampText(value, context) {
  const timestamp = String(value || "").replace("T", " ");
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?$/.test(timestamp)) {
    throw new Error(`Data/hora inválida em ${context}.`);
  }
  return timestamp;
}

function stockInteger(value, context, { minimum = -2147483648 } = {}) {
  if (
    value === null
    || value === undefined
    || (typeof value === "string" && !value.trim())
  ) {
    throw new Error(`Valor ausente em ${context}.`);
  }
  const amount = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(amount) || amount < minimum || amount > 2147483647) {
    throw new Error(`Valor inválido ou fora do intervalo integer em ${context}.`);
  }
  return amount;
}

function nonNegativeStockInteger(value, context) {
  return stockInteger(value, context, { minimum: 0 });
}

function retentionForLoad(amount) {
  return Math.floor((amount + 200) / 400);
}

function normalizeClientProduct(value, context) {
  const product = String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLocaleUpperCase("pt-BR");
  if (!product || product.length > 50) {
    throw new Error(`Produto inválido em ${context}: "${value}".`);
  }
  if (product.includes("FARELO")) {
    return "FARELO";
  }
  for (const commodity of ["SOJA", "MILHO", "SORGO"]) {
    if (product.includes(commodity)) {
      return commodity;
    }
  }
  return product;
}

function cnpjRoot(value, context) {
  const digits = String(value || "").replace(/\D/g, "");
  if (digits.length < 8) {
    throw new Error(`CNPJ sem raiz válida em ${context}.`);
  }
  return digits.slice(0, 8);
}

function buildCnpjRootMap(mappings) {
  const roots = new Map();
  for (const mapping of mappings) {
    const root = cnpjRoot(mapping.tem_no_cnpj, "depara_cliente.tem_no_cnpj");
    const aliasId = nonNegativeStockInteger(
      mapping.apelido_id,
      `depara_cliente.apelido_id para a raiz ${root}`,
    );
    if (aliasId === 0) {
      throw new Error(`apelido_id inválido no mapeamento da raiz de CNPJ ${root}.`);
    }
    const existing = roots.get(root);
    if (existing !== undefined && existing !== aliasId) {
      throw new Error(`A raiz de CNPJ ${root} está associada a mais de um cliente.`);
    }
    roots.set(root, aliasId);
  }
  return roots;
}

function mapDescargasToClients(descargas, mappings) {
  const roots = buildCnpjRootMap(mappings);
  return descargas.map((row) => {
    const context = `descarga ${row.iddescarga ?? "sem id"}`;
    const root = cnpjRoot(row.cnpjexportador, context);
    const aliasId = roots.get(root);
    if (aliasId === undefined) {
      throw new Error(`Não há cliente cadastrado para a raiz de CNPJ ${root} (${context}).`);
    }
    return {
      ...row,
      apelido_id: aliasId,
      produto: normalizeClientProduct(row.produto, context),
    };
  });
}

function stateKey(apelidoId, product) {
  return `${apelidoId}\u0000${product}`;
}

function buildClientStockRows({
  startDate,
  endDate,
  descargas,
  embarques,
  saldoClientes,
  transferenciasPropriedade = [],
  previousRows = [],
}) {
  if (!isDateKey(startDate) || !isDateKey(endDate) || startDate > endDate) {
    throw new Error("Período inválido para calcular o estoque por clientes.");
  }

  const states = new Map();
  for (const row of previousRows) {
    const context = `saldo anterior do cliente ${row.apelido_id}`;
    const aliasId = nonNegativeStockInteger(row.apelido_id, `${context} apelido_id`);
    if (aliasId === 0) {
      throw new Error(`apelido_id inválido em ${context}.`);
    }
    const product = normalizeClientProduct(row.produto, context);
    const key = stateKey(aliasId, product);
    if (states.has(key)) {
      throw new Error(`Há saldos anteriores duplicados para ${context}, produto ${product}.`);
    }
    const stock = stockInteger(row.estoque, `${context} estoque`);
    const retention = nonNegativeStockInteger(row.retencao, `${context} retenção`);
    states.set(key, { apelido_id: aliasId, produto: product, estoque: stock, retencao: retention });
  }

  const events = [];
  for (const row of descargas) {
    const context = `descarga ${row.iddescarga ?? "sem id"}`;
    const timestamp = timestampText(row.datasaida, context);
    const aliasId = nonNegativeStockInteger(row.apelido_id, `${context} apelido_id`);
    if (aliasId === 0) {
      throw new Error(`apelido_id inválido em ${context}.`);
    }
    const product = normalizeClientProduct(row.produto, context);
    const amount = nonNegativeStockInteger(row.pesoliquido, `${context} pesoliquido`);
    events.push({
      timestamp,
      priority: 0,
      id: Number(row.iddescarga) || 0,
      type: "descarga",
      context,
      apelido_id: aliasId,
      produto: product,
      amount,
      retention: retentionForLoad(amount),
    });
  }

  for (const row of transferenciasPropriedade) {
    const context = `TRANSFERENCIA DE PROPRIEDADE ${row.idrotamovim ?? ""}`.trim();
    const timestamp = timestampText(row.data_hora_inicio, context);
    const aliasId = nonNegativeStockInteger(row.apelido_id, `${context} apelido_id`);
    if (aliasId === 0) {
      throw new Error(`apelido_id inválido em ${context}.`);
    }
    events.push({
      timestamp,
      priority: 2,
      id: Number(row.idrotamovim) || 0,
      type: "transferencia-propriedade",
      context,
      apelido_id: aliasId,
      produto: normalizeClientProduct(row.produto, context),
      amount: stockInteger(row.qtde, `${context} quantidade`),
    });
  }

  for (const row of embarques) {
    const context = `embarque ${row.idembarque ?? "sem id"}`;
    const timestamp = timestampText(row.datahorainicio, context);
    const aliasId = nonNegativeStockInteger(row.apelido_id, `${context} apelido_id`);
    if (aliasId === 0) {
      throw new Error(`apelido_id inválido em ${context}.`);
    }
    events.push({
      timestamp,
      priority: 1,
      id: Number(row.idembarque) || 0,
      type: "embarque",
      context,
      apelido_id: aliasId,
      produto: normalizeClientProduct(row.produto, context),
      amount: nonNegativeStockInteger(row.quantidade, `${context} quantidade`),
    });
  }

  for (const row of saldoClientes) {
    const context = `SALDO CLIENTE ${row.idrotamovim ?? ""}`.trim();
    const timestamp = timestampText(row.data_hora_inicio, context);
    const aliasId = nonNegativeStockInteger(row.apelido_id, `${context} apelido_id`);
    if (aliasId === 0) {
      throw new Error(`apelido_id inválido em ${context}.`);
    }
    events.push({
      timestamp,
      priority: 3,
      id: Number(row.idrotamovim) || 0,
      type: "saldo-cliente",
      context,
      apelido_id: aliasId,
      produto: normalizeClientProduct(row.produto, context),
      amount: nonNegativeStockInteger(row.qtde, `${context} estoque`),
      retention: nonNegativeStockInteger(row.retencao_tecnica, `${context} retenção`),
    });
  }

  events.sort((first, second) =>
    first.timestamp.localeCompare(second.timestamp)
    || first.priority - second.priority
    || first.id - second.id,
  );

  const rows = [];
  let eventIndex = 0;
  for (let date = startDate; date <= endDate; date = addDaysToDateKey(date, 1)) {
    const dailyActivity = new Set();
    while (eventIndex < events.length && events[eventIndex].timestamp.slice(0, 10) < date) {
      eventIndex += 1;
    }
    while (
      eventIndex < events.length
      && events[eventIndex].timestamp.slice(0, 10) === date
    ) {
      const event = events[eventIndex];
      eventIndex += 1;
      const key = stateKey(event.apelido_id, event.produto);
      dailyActivity.add(key);
      const state = states.get(key) || {
        apelido_id: event.apelido_id,
        produto: event.produto,
        estoque: 0,
        retencao: 0,
      };

      if (event.type === "descarga") {
        const netAmount = stockInteger(
          event.amount - event.retention,
          `${event.context} estoque líquido`,
        );
        state.estoque = stockInteger(
          state.estoque + netAmount,
          `${event.context} estoque do cliente`,
        );
        state.retencao = nonNegativeStockInteger(
          state.retencao + event.retention,
          `${event.context} retenção do cliente`,
        );
      } else if (event.type === "embarque") {
        state.estoque = stockInteger(
          state.estoque - event.amount,
          `${event.context} estoque do cliente`,
        );
      } else if (event.type === "transferencia-propriedade") {
        state.estoque = stockInteger(
          state.estoque + event.amount,
          `${event.context} estoque do cliente`,
        );
      } else {
        state.estoque = event.amount;
        state.retencao = event.retention;
      }
      states.set(key, state);
    }

    for (const state of states.values()) {
      const key = stateKey(state.apelido_id, state.produto);
      if (state.estoque === 0 && !dailyActivity.has(key)) {
        continue;
      }
      const disponivel = stockInteger(
        state.estoque + state.retencao,
        `disponível do cliente ${state.apelido_id} em ${date}`,
      );
      rows.push({
        data: date,
        produto: state.produto,
        apelido_id: state.apelido_id,
        estoque: state.estoque,
        retencao: state.retencao,
        disponivel,
      });
    }
  }
  return rows;
}

async function scheduleClientStockReprocessing(client, date) {
  if (!isDateKey(date)) {
    throw new Error("Data inválida para reprocessar o estoque por clientes.");
  }
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtext('agtl_estoque_por_clientes'), 0)",
  );
  const existing = await client.query(
    `SELECT reprocessar_desde::text AS reprocessar_desde
     FROM ${checkpointTable}
     WHERE descricao = $1
       AND silo IS NULL
       AND apelido_id IS NULL
     FOR UPDATE`,
    [checkpointDescription],
  );
  if (existing.rowCount > 1) {
    throw new Error("Há mais de um checkpoint ESTOQUE POR CLIENTES em controle_estoque.");
  }
  if (existing.rowCount === 1) {
    const updated = await client.query(
      `UPDATE ${checkpointTable}
       SET reprocessar_desde = CASE
         WHEN reprocessar_desde IS NULL OR reprocessar_desde > $2::date THEN $2::date
         ELSE reprocessar_desde
       END
       WHERE descricao = $1
         AND silo IS NULL
         AND apelido_id IS NULL
       RETURNING reprocessar_desde::text AS reprocessar_desde`,
      [checkpointDescription, date],
    );
    return updated.rows[0].reprocessar_desde;
  }
  const inserted = await client.query(
    `INSERT INTO ${checkpointTable} (descricao, silo, apelido_id, reprocessar_desde)
     VALUES ($1, NULL, NULL, $2::date)
     RETURNING reprocessar_desde::text AS reprocessar_desde`,
    [checkpointDescription, date],
  );
  return inserted.rows[0].reprocessar_desde;
}

async function readClientStockCheckpoint(client) {
  const result = await client.query(
    `SELECT reprocessar_desde::text AS reprocessar_desde
     FROM ${checkpointTable}
     WHERE descricao = $1
       AND silo IS NULL
       AND apelido_id IS NULL
     FOR UPDATE`,
    [checkpointDescription],
  );
  const date = result.rows[0]?.reprocessar_desde;
  if (result.rowCount !== 1 || !isDateKey(date)) {
    throw new Error(
      "O checkpoint ESTOQUE POR CLIENTES está ausente, duplicado ou contém uma data inválida.",
    );
  }
  return date;
}

async function loadClientStockInputs(client, startDate, endDate) {
  const previous = await client.query(
    `SELECT DISTINCT ON (apelido_id, produto)
       produto,
       apelido_id,
       estoque,
       retencao
     FROM ${stockTable}
     WHERE data < $1::date
     ORDER BY apelido_id, produto, data DESC, idestoqueclientes DESC`,
    [startDate],
  );
  const mappings = await client.query(
    `SELECT tem_no_cnpj, apelido_id
     FROM public.depara_cliente
     WHERE NULLIF(BTRIM(tem_no_cnpj::text), '') IS NOT NULL
       AND apelido_id IS NOT NULL`,
  );
  const descargas = await client.query(
    `SELECT
       d.iddescarga,
       to_char(d.datasaida, 'YYYY-MM-DD HH24:MI:SS.US') AS datasaida,
       d.cnpjexportador::text AS cnpjexportador,
       d.pesoliquido,
       COALESCE(NULLIF(BTRIM(n.produto), ''), d.produto::text) AS produto
     FROM public.descargas d
     LEFT JOIN public.ncm n ON n.codigo::text = d.produto::text
     WHERE d.datasaida >= $1::date
       AND d.datasaida < ($2::date + 1)
     ORDER BY d.datasaida, d.iddescarga`,
    [startDate, endDate],
  );
  const embarques = await client.query(
    `SELECT
       idembarque,
       to_char(datahorainicio, 'YYYY-MM-DD HH24:MI:SS.US') AS datahorainicio,
       produto,
       quantidade,
       apelido_id
     FROM public.embarques
     WHERE datahorainicio >= $1::date
       AND datahorainicio < ($2::date + 1)
       AND apelido_id IS NOT NULL
     ORDER BY datahorainicio, idembarque`,
    [startDate, endDate],
  );
  const saldoClientes = await client.query(
    `SELECT
       idrotamovim,
       to_char(data_hora_inicio, 'YYYY-MM-DD HH24:MI:SS.US') AS data_hora_inicio,
       produto,
       qtde,
       retencao_tecnica,
       apelido_id
     FROM public.rotamovim
     WHERE UPPER(BTRIM(descricao)) = 'SALDO CLIENTE'
       AND data_hora_inicio >= $1::date
       AND data_hora_inicio < ($2::date + 1)
     ORDER BY data_hora_inicio, idrotamovim`,
    [startDate, endDate],
  );
  const transferenciasPropriedade = await client.query(
    `SELECT
       idrotamovim,
       to_char(data_hora_inicio, 'YYYY-MM-DD HH24:MI:SS.US') AS data_hora_inicio,
       produto,
       qtde,
       apelido_id
     FROM public.rotamovim
     WHERE UPPER(BTRIM(descricao)) = 'TRANSFERENCIA DE PROPRIEDADE'
       AND data_hora_inicio >= $1::date
       AND data_hora_inicio < ($2::date + 1)
     ORDER BY data_hora_inicio, idrotamovim`,
    [startDate, endDate],
  );
  return {
    previousRows: previous.rows,
    descargas: mapDescargasToClients(descargas.rows, mappings.rows),
    embarques: embarques.rows,
    saldoClientes: saldoClientes.rows,
    transferenciasPropriedade: transferenciasPropriedade.rows,
  };
}

async function insertClientStockRows(client, rows) {
  const batchSize = 500;
  for (let start = 0; start < rows.length; start += batchSize) {
    const batch = rows.slice(start, start + batchSize);
    const values = [];
    const tuples = batch.map((row, rowIndex) => {
      const offset = rowIndex * 6;
      values.push(row.data, row.produto, row.apelido_id, row.estoque, row.retencao, row.disponivel);
      return `($${offset + 1}::date, $${offset + 2}, $${offset + 3}, `
        + `$${offset + 4}, $${offset + 5}, $${offset + 6})`;
    });
    await client.query(
      `INSERT INTO ${stockTable} (data, produto, apelido_id, estoque, retencao, disponivel)
       VALUES ${tuples.join(", ")}`,
      values,
    );
  }
}

async function writeClientStockFiles(client, outputDirectory, updatedAt) {
  const result = await client.query(
    `SELECT
       stock.data::text AS data,
       stock.produto,
       stock.apelido_id,
       COALESCE(
         NULLIF(BTRIM(aliases.apelido), ''),
         'Apelido ' || stock.apelido_id::text
       ) AS cliente,
       stock.estoque,
       stock.retencao,
       stock.disponivel
     FROM ${stockTable} stock
     LEFT JOIN public.apelidos aliases ON aliases.id = stock.apelido_id
     ORDER BY stock.data, stock.apelido_id, stock.produto, stock.idestoqueclientes`,
  );
  return writeAnnualClientStockJson(result.rows, { outputDirectory, updatedAt });
}

async function publishClientStockFiles(files, outputDirectory, publishFiles) {
  const uploads = await publishFiles(files.map((fileName) => path.join(outputDirectory, fileName)));
  for (const upload of uploads) {
    console.info(`${upload.fileName} enviado ao Firebase em ${upload.databasePath}.`);
  }
}

async function recalculateClientStock(
  pool,
  {
    now = new Date(),
    outputDirectory = defaultOutputDirectory,
    publishFiles = uploadDashboardJsonFiles,
  } = {},
) {
  const client = await pool.connect();
  let sessionLockAcquired = false;
  let transactionStarted = false;
  try {
    await client.query(
      "SELECT pg_advisory_lock(hashtext('agtl_estoque_por_clientes'), 0)",
    );
    sessionLockAcquired = true;
    await client.query("BEGIN");
    transactionStarted = true;
    const endDate = businessDateKey(now);
    const startDate = await readClientStockCheckpoint(client);
    if (startDate > endDate) {
      await client.query("COMMIT");
      transactionStarted = false;
      const arquivos = await writeClientStockFiles(client, outputDirectory, now);
      await publishClientStockFiles(arquivos, outputDirectory, publishFiles);
      return { dataInicio: startDate, dataFim: endDate, registros: 0, arquivos };
    }

    const inputs = await loadClientStockInputs(client, startDate, endDate);
    const rows = buildClientStockRows({
      startDate,
      endDate,
      ...inputs,
    });
    await client.query(
      `DELETE FROM ${stockTable}
       WHERE data >= $1::date`,
      [startDate],
    );
    await insertClientStockRows(client, rows);
    await client.query("COMMIT");
    transactionStarted = false;

    const arquivos = await writeClientStockFiles(client, outputDirectory, now);
    await publishClientStockFiles(arquivos, outputDirectory, publishFiles);

    await client.query("BEGIN");
    transactionStarted = true;
    const checkpoint = await client.query(
      `UPDATE ${checkpointTable}
       SET reprocessar_desde = $2::date
       WHERE descricao = $1
         AND silo IS NULL
         AND apelido_id IS NULL`,
      [checkpointDescription, endDate],
    );
    if (checkpoint.rowCount !== 1) {
      throw new Error("Não foi possível atualizar unicamente o checkpoint ESTOQUE POR CLIENTES.");
    }
    await client.query("COMMIT");
    transactionStarted = false;
    return { dataInicio: startDate, dataFim: endDate, registros: rows.length, arquivos };
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Falha ao reverter o recálculo do estoque por clientes:", rollbackError);
      }
    }
    throw error;
  } finally {
    try {
      if (sessionLockAcquired) {
        await client.query(
          "SELECT pg_advisory_unlock(hashtext('agtl_estoque_por_clientes'), 0)",
        );
      }
    } finally {
      client.release();
    }
  }
}

module.exports = {
  buildCnpjRootMap,
  buildClientStockRows,
  mapDescargasToClients,
  normalizeClientProduct,
  recalculateClientStock,
  scheduleClientStockReprocessing,
};
