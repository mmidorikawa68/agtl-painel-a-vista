const fs = require("node:fs/promises");
const path = require("node:path");
const { addDaysToDateKey, businessDateKey } = require("./business-time");
const { uploadDashboardJsonFiles } = require("./firebase-upload");

const checkpointDescription = "ESTOQUE POR SILOS";
const supportedSilos = ["A", "B", "C"];
const movementDescriptions = new Set([
  "CLEAN UP",
  "TRANSILAGEM",
  "TRANSFERENCIA",
  "QUEBRA",
  "VARREDURA",
]);
const defaultOutputDirectory = path.join(__dirname, "public", "data");

function isDateKey(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function normalizeStockProduct(value, context) {
  const product = String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLocaleUpperCase("pt-BR");
  const matches = ["SOJA", "MILHO", "SORGO"].filter((name) => product.includes(name));
  if (matches.length !== 1) {
    throw new Error(`Produto inválido em ${context}: "${value}".`);
  }
  return matches[0];
}

function stockInteger(value, context) {
  if (
    value === null
    || value === undefined
    || (typeof value === "string" && !value.trim())
  ) {
    throw new Error(`Quantidade ausente em ${context}.`);
  }
  const amount = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(amount) || amount < -2147483648 || amount > 2147483647) {
    throw new Error(`Quantidade inválida ou fora do intervalo integer em ${context}.`);
  }
  return amount;
}

function positiveStockInteger(value, context) {
  const amount = stockInteger(value, context);
  if (amount < 1) {
    throw new Error(`Quantidade deve ser positiva em ${context}.`);
  }
  return amount;
}

function nonNegativeStockInteger(value, context) {
  const amount = stockInteger(value, context);
  if (amount < 0) {
    throw new Error(`Quantidade não pode ser negativa em ${context}.`);
  }
  return amount;
}

function timestampText(value, context) {
  const timestamp = String(value || "").replace("T", " ");
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?$/.test(timestamp)) {
    throw new Error(`Data/hora inválida em ${context}.`);
  }
  return timestamp;
}

function associateDescargasWithSilos(descargas, routes) {
  const routesByProduct = new Map();
  for (const route of routes) {
    const product = normalizeStockProduct(route.produto, `rota DESCARGA ${route.idrotamovim}`);
    const timestamp = timestampText(
      route.data_hora_inicio,
      `rota DESCARGA ${route.idrotamovim}`,
    );
    if (!routesByProduct.has(product)) {
      routesByProduct.set(product, []);
    }
    routesByProduct.get(product).push({ ...route, timestamp });
  }
  for (const productRoutes of routesByProduct.values()) {
    productRoutes.sort((first, second) =>
      first.timestamp.localeCompare(second.timestamp)
      || Number(first.idrotamovim) - Number(second.idrotamovim),
    );
  }

  const associated = [];
  for (const descarga of descargas) {
    const context = `descarga ${descarga.iddescarga ?? "sem id"}`;
    const product = normalizeStockProduct(descarga.produto, context);
    const timestamp = timestampText(descarga.datasaida, context);
    const eligibleRoutes = routesByProduct.get(product) || [];
    let low = 0;
    let high = eligibleRoutes.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (eligibleRoutes[middle].timestamp < timestamp) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    const matchingRoute = eligibleRoutes[low - 1] || null;
    if (matchingRoute) {
      associated.push({
        ...descarga,
        produto: product,
        silo: matchingRoute.silo_destino,
      });
    }
  }
  return associated;
}

function buildSiloStockRows({
  startDate,
  endDate,
  descargas,
  embarques,
  movements,
  previousRows = [],
}) {
  if (!isDateKey(startDate) || !isDateKey(endDate) || startDate > endDate) {
    throw new Error("Período inválido para calcular o estoque por silos.");
  }

  const states = Object.fromEntries(
    supportedSilos.map((silo) => [silo, { stock: 0, product: null }]),
  );
  const previousBySilo = new Map(previousRows.map((row) => [row.silo, row]));
  if (
    previousRows.length > 0
    && (
      previousRows.length !== supportedSilos.length
      || supportedSilos.some((silo) => !previousBySilo.has(silo))
    )
  ) {
    throw new Error("O saldo anterior não contém exatamente um registro para cada silo.");
  }
  for (const silo of supportedSilos) {
    const previous = previousBySilo.get(silo);
    if (previous) {
      states[silo] = {
        stock: stockInteger(previous.sd_atual, `saldo anterior do silo ${silo}`),
        product: previous.produto
          ? normalizeStockProduct(previous.produto, `saldo anterior do silo ${silo}`)
          : null,
      };
    }
  }

  const events = [];
  for (const row of descargas) {
    const context = `descarga ${row.iddescarga ?? "sem id"}`;
    const timestamp = timestampText(row.datasaida, context);
    const silo = String(row.silo || "").trim().toUpperCase();
    if (!supportedSilos.includes(silo)) {
      throw new Error(`Silo inválido em ${context}: "${row.silo}".`);
    }
    events.push({
      timestamp,
      priority: 3,
      id: Number(row.iddescarga) || 0,
      type: "descarga",
      context,
      silo,
      product: normalizeStockProduct(row.produto, context),
      amount: nonNegativeStockInteger(row.pesoliquido, context),
    });
  }

  for (const row of embarques) {
    if (Number(row.cod_ocorrencia) !== 999) {
      continue;
    }
    const context = `embarque ${row.idembarque ?? "sem id"}`;
    const timestamp = timestampText(row.datahorainicio, context);
    const silo = String(row.silo_origem || "").trim().toUpperCase();
    if (!supportedSilos.includes(silo)) {
      throw new Error(`Silo inválido em ${context}: "${row.silo_origem}".`);
    }
    events.push({
      timestamp,
      priority: 4,
      id: Number(row.idembarque) || 0,
      type: "embarque",
      context,
      silo,
      amount: nonNegativeStockInteger(row.quantidade, context),
    });
  }

  for (const row of movements) {
    const description = String(row.descricao || "").trim().toLocaleUpperCase("pt-BR");
    if (!movementDescriptions.has(description)) {
      continue;
    }
    const context = `${description} ${row.idrotamovim}`;
    const effectiveDate = description === "CLEAN UP"
      ? row.data_hora_termino
      : row.data_hora_inicio;
    const timestamp = timestampText(effectiveDate, context);
    if (description === "TRANSFERENCIA") {
      const origin = row.silo_origem
        ? String(row.silo_origem).trim().toUpperCase()
        : null;
      const destination = row.silo_destino
        ? String(row.silo_destino).trim().toUpperCase()
        : null;
      if (
        (!origin && !destination)
        || (origin && !supportedSilos.includes(origin))
        || (destination && !supportedSilos.includes(destination))
        || (origin && destination && origin === destination)
      ) {
        throw new Error(`${context} não tem silos de origem e/ou destino válidos.`);
      }
      events.push({
        timestamp,
        priority: 2,
        id: Number(row.idrotamovim) || 0,
        type: "transferencia",
        context,
        origin,
        destination,
        product: normalizeStockProduct(row.produto, context),
        amount: positiveStockInteger(row.qtde, context),
      });
      continue;
    }
    const origin = String(row.silo_origem || "").trim().toUpperCase();
    if (!supportedSilos.includes(origin)) {
      throw new Error(`${context} não tem um silo_origem válido.`);
    }

    if (description === "CLEAN UP") {
      events.push({
        timestamp,
        priority: 0,
        id: Number(row.idrotamovim) || 0,
        type: "clean-up",
        context,
        silo: origin,
      });
      continue;
    }

    if (description === "TRANSILAGEM") {
      const destination = String(row.silo_destino || "").trim().toUpperCase();
      if (!supportedSilos.includes(destination) || destination === origin) {
        throw new Error(`${context} não tem silos de origem e destino válidos e diferentes.`);
      }
      events.push({
        timestamp,
        priority: 1,
        id: Number(row.idrotamovim) || 0,
        type: "transilagem",
        context,
        origin,
        destination,
        amount: row.qtde == null ? null : positiveStockInteger(row.qtde, context),
      });
      continue;
    }

    events.push({
      timestamp,
      priority: 2,
      id: Number(row.idrotamovim) || 0,
      type: "retirada",
      context,
      silo: origin,
      amount: positiveStockInteger(row.qtde, context),
    });
  }

  events.sort((first, second) =>
    first.timestamp.localeCompare(second.timestamp)
    || first.priority - second.priority
    || first.id - second.id,
  );

  const dailyRows = [];
  let eventIndex = 0;
  for (let date = startDate; date <= endDate; date = addDaysToDateKey(date, 1)) {
    const previousBalances = Object.fromEntries(
      supportedSilos.map((silo) => [silo, states[silo].stock]),
    );
    const dailyDescargas = Object.fromEntries(supportedSilos.map((silo) => [silo, 0]));
    const dailyEmbarques = Object.fromEntries(supportedSilos.map((silo) => [silo, 0]));

    while (eventIndex < events.length && events[eventIndex].timestamp.slice(0, 10) < date) {
      eventIndex += 1;
    }
    while (
      eventIndex < events.length
      && events[eventIndex].timestamp.slice(0, 10) === date
    ) {
      const event = events[eventIndex];
      eventIndex += 1;

      if (event.type === "descarga") {
        const state = states[event.silo];
        if (state.product && state.product !== event.product) {
          throw new Error(
            `${event.context} tenta armazenar ${event.product} no silo ${event.silo} `
            + `sem CLEAN UP concluído (produto atual: ${state.product}).`,
          );
        }
        state.product = event.product;
        state.stock += event.amount;
        dailyDescargas[event.silo] += event.amount;
      } else if (event.type === "embarque") {
        states[event.silo].stock -= event.amount;
        dailyEmbarques[event.silo] += event.amount;
      } else if (event.type === "clean-up") {
        const state = states[event.silo];
        dailyDescargas[event.silo] -= state.stock;
        state.stock = 0;
        state.product = null;
      } else if (event.type === "transilagem") {
        const originState = states[event.origin];
        const destinationState = states[event.destination];
        const amount = event.amount === null ? originState.stock : event.amount;
        if (event.amount === null && amount < 0) {
          throw new Error(`${event.context} não pode transferir um saldo negativo.`);
        }
        if (originState.product === null) {
          throw new Error(`${event.context} não pode retirar produto de um silo sem produto.`);
        }
        if (
          destinationState.product
          && destinationState.product !== originState.product
        ) {
          throw new Error(
            `${event.context} tenta misturar ${originState.product} com `
            + `${destinationState.product} no silo ${event.destination} sem CLEAN UP.`,
          );
        }
        originState.stock -= amount;
        destinationState.stock += amount;
        destinationState.product = originState.product;
        dailyDescargas[event.origin] -= amount;
        dailyDescargas[event.destination] += amount;
      } else if (event.type === "transferencia") {
        if (event.origin) {
          states[event.origin].stock -= event.amount;
          dailyDescargas[event.origin] -= event.amount;
        }
        if (event.destination) {
          const destinationState = states[event.destination];
          if (destinationState.product && destinationState.product !== event.product) {
            throw new Error(
              `${event.context} tenta adicionar ${event.product} ao silo ${event.destination} `
              + `que contém ${destinationState.product}.`,
            );
          }
          destinationState.stock += event.amount;
          destinationState.product = event.product;
          dailyDescargas[event.destination] += event.amount;
        }
      } else {
        states[event.silo].stock -= event.amount;
        dailyDescargas[event.silo] -= event.amount;
      }
    }

    for (const silo of supportedSilos) {
      const state = states[silo];
      const descargasDoDia = stockInteger(dailyDescargas[silo], `descargas do silo ${silo} em ${date}`);
      const embarquesDoDia = stockInteger(dailyEmbarques[silo], `embarques do silo ${silo} em ${date}`);
      const sdAnterior = stockInteger(previousBalances[silo], `sd_anterior do silo ${silo} em ${date}`);
      const sdAtual = stockInteger(state.stock, `sd_atual do silo ${silo} em ${date}`);
      if (sdAtual !== sdAnterior + descargasDoDia - embarquesDoDia) {
        throw new Error(`Inconsistência no cálculo do silo ${silo} em ${date}.`);
      }
      dailyRows.push({
        data: date,
        silo,
        produto: state.product,
        sd_anterior: sdAnterior,
        descargas: descargasDoDia,
        embarques: embarquesDoDia,
        sd_atual: sdAtual,
      });
    }
  }
  return dailyRows;
}

async function scheduleSiloStockReprocessing(client, date) {
  if (!isDateKey(date)) {
    throw new Error("Data inválida para reprocessar o estoque por silos.");
  }
  await client.query("SELECT pg_advisory_xact_lock(hashtext('agtl_estoque_por_silos'), 0)");
  const existing = await client.query(
    `SELECT reprocessar_desde::text AS reprocessar_desde
     FROM public.controle_estoque
     WHERE descricao = $1
       AND silo IS NULL
       AND apelido_id IS NULL`,
    [checkpointDescription],
  );
  if (existing.rowCount > 1) {
    throw new Error("Há mais de um checkpoint ESTOQUE POR SILOS em controle_estoque.");
  }
  if (existing.rowCount === 1) {
    const result = await client.query(
      `UPDATE public.controle_estoque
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
    return result.rows[0].reprocessar_desde;
  }
  const result = await client.query(
    `INSERT INTO public.controle_estoque (descricao, silo, apelido_id, reprocessar_desde)
     VALUES ($1, NULL, NULL, $2::date)
     RETURNING reprocessar_desde::text AS reprocessar_desde`,
    [checkpointDescription, date],
  );
  return result.rows[0].reprocessar_desde;
}

async function readSiloStockRows(client) {
  const result = await client.query(
    `SELECT
       to_char(data, 'YYYY-MM-DD') AS data,
       silo,
       produto,
       sd_anterior,
       descargas,
       embarques,
       sd_atual
     FROM public.estoque_por_silos
     ORDER BY data, silo`,
  );
  return result.rows;
}

async function readCleanings(client) {
  const result = await client.query(
    `SELECT
       silo_origem AS silo,
       to_char(data_hora_termino::date, 'YYYY-MM-DD') AS data
     FROM public.rotamovim
     WHERE UPPER(BTRIM(descricao)) = 'CLEAN UP'
       AND data_hora_termino IS NOT NULL
     ORDER BY data_hora_termino, idrotamovim`,
  );
  return result.rows;
}

async function writeAnnualSiloJson(
  rows,
  cleanings,
  {
    outputDirectory = defaultOutputDirectory,
    updatedAt = new Date(),
  } = {},
) {
  const byYear = new Map();
  const cleaningsBySilo = new Map();
  for (const cleaning of cleanings) {
    if (!cleaningsBySilo.has(cleaning.silo)) {
      cleaningsBySilo.set(cleaning.silo, []);
    }
    cleaningsBySilo.get(cleaning.silo).push(cleaning.data);
  }
  for (const row of rows) {
    const year = row.data.slice(0, 4);
    if (!byYear.has(year)) {
      byYear.set(year, []);
    }
    byYear.get(year).push(row);
  }

  await fs.mkdir(outputDirectory, { recursive: true });
  for (const [year, records] of byYear) {
    const silos = {};
    for (const record of records) {
      const lastCleaning = (cleaningsBySilo.get(record.silo) || [])
        .filter((date) => date <= record.data)
        .at(-1) || null;
      silos[record.silo] = {
        ...record,
        ultima_limpeza: lastCleaning,
      };
    }
    const dashboard = {
      ano: Number(year),
      atualizadoEm: updatedAt.toISOString(),
      dataInicio: records[0].data,
      dataFim: records[records.length - 1].data,
      silos,
      registros: records,
    };
    const filePath = path.join(outputDirectory, `estoque_por_silos_${year}.json`);
    const temporaryPath = `${filePath}.${process.pid}.tmp`;
    let temporaryFileExists = false;
    try {
      await fs.writeFile(temporaryPath, `${JSON.stringify(dashboard, null, 2)}\n`, "utf8");
      temporaryFileExists = true;
      await fs.rename(temporaryPath, filePath);
      temporaryFileExists = false;
    } finally {
      if (temporaryFileExists) {
        await fs.unlink(temporaryPath);
      }
    }
  }

  const years = Array.from(byYear.keys())
    .map(Number)
    .sort((first, second) => first - second);
  const yearsFileName = "estoque_por_silos_anos.json";
  const yearsFilePath = path.join(outputDirectory, yearsFileName);
  const yearsTemporaryPath = `${yearsFilePath}.${process.pid}.tmp`;
  let yearsTemporaryFileExists = false;
  try {
    await fs.writeFile(
      yearsTemporaryPath,
      `${JSON.stringify({ anos: years }, null, 2)}\n`,
      "utf8",
    );
    yearsTemporaryFileExists = true;
    await fs.rename(yearsTemporaryPath, yearsFilePath);
    yearsTemporaryFileExists = false;
  } finally {
    if (yearsTemporaryFileExists) {
      await fs.unlink(yearsTemporaryPath);
    }
  }

  const existingFiles = await fs.readdir(outputDirectory);
  const writtenYears = new Set(byYear.keys());
  for (const fileName of existingFiles) {
    const match = /^estoque_por_silos_(\d{4})\.json$/.exec(fileName);
    if (match && !writtenYears.has(match[1])) {
      await fs.unlink(path.join(outputDirectory, fileName));
    }
  }
  return [
    ...Array.from(byYear.keys()).map((year) => `estoque_por_silos_${year}.json`),
    yearsFileName,
  ];
}

async function readEarliestSiloRouteDate(client) {
  const result = await client.query(
    `SELECT MIN(data_hora_inicio::date)::text AS data_inicio
     FROM public.rotamovim
     WHERE UPPER(BTRIM(descricao)) IN ('DESCARGA', 'TRANSFERENCIA')
       AND data_hora_inicio IS NOT NULL`,
  );
  const date = result.rows[0]?.data_inicio;
  if (!isDateKey(date)) {
    throw new Error("Não há eventos válidos para iniciar o cálculo do estoque por silos.");
  }
  return date;
}

async function readCheckpointForUpdate(client, earliestDate) {
  const result = await client.query(
    `SELECT reprocessar_desde::text AS reprocessar_desde
     FROM public.controle_estoque
     WHERE descricao = $1
       AND silo IS NULL
       AND apelido_id IS NULL
     FOR UPDATE`,
    [checkpointDescription],
  );
  if (result.rowCount > 1) {
    throw new Error("Há mais de um checkpoint ESTOQUE POR SILOS em controle_estoque.");
  }
  if (result.rowCount === 1) {
    const checkpoint = result.rows[0].reprocessar_desde;
    if (checkpoint !== null && !isDateKey(checkpoint)) {
      throw new Error("Data inválida no checkpoint ESTOQUE POR SILOS.");
    }
    if (checkpoint !== null) {
      return checkpoint;
    }
    await client.query(
      `UPDATE public.controle_estoque
       SET reprocessar_desde = $2::date
       WHERE descricao = $1
         AND silo IS NULL
         AND apelido_id IS NULL`,
      [checkpointDescription, earliestDate],
    );
    return earliestDate;
  }
  await client.query(
    `INSERT INTO public.controle_estoque (descricao, silo, apelido_id, reprocessar_desde)
     VALUES ($1, NULL, NULL, $2::date)`,
    [checkpointDescription, earliestDate],
  );
  return earliestDate;
}

async function loadStockInputs(client, startDate, endDate) {
  const previous = await client.query(
    `SELECT silo, produto, sd_atual
     FROM public.estoque_por_silos
     WHERE data = $1::date - 1`,
    [startDate],
  );
  const incoming = await client.query(
    `SELECT
       d.iddescarga,
       to_char(d.datasaida, 'YYYY-MM-DD HH24:MI:SS.US') AS datasaida,
       d.pesoliquido,
       COALESCE(NULLIF(BTRIM(n.produto), ''), d.produto::text) AS produto
     FROM public.descargas d
     LEFT JOIN public.ncm n ON n.codigo::text = d.produto::text
     WHERE d.datasaida >= $1::date
       AND d.datasaida < ($2::date + 1)`,
    [startDate, endDate],
  );
  const routes = await client.query(
    `SELECT
       idrotamovim,
       to_char(data_hora_inicio, 'YYYY-MM-DD HH24:MI:SS.US') AS data_hora_inicio,
       produto,
       silo_destino
     FROM public.rotamovim
     WHERE UPPER(BTRIM(descricao)) = 'DESCARGA'
       AND data_hora_inicio < ($1::date + 1)
     ORDER BY data_hora_inicio, idrotamovim`,
    [endDate],
  );
  const outbound = await client.query(
    `SELECT
       idembarque,
       to_char(datahorainicio, 'YYYY-MM-DD HH24:MI:SS.US') AS datahorainicio,
       silo_origem,
       quantidade,
       cod_ocorrencia
     FROM public.embarques
     WHERE datahorainicio >= $1::date
       AND datahorainicio < ($2::date + 1)
       AND cod_ocorrencia = 999`,
    [startDate, endDate],
  );
  const movements = await client.query(
    `SELECT
       idrotamovim,
       to_char(data_hora_inicio, 'YYYY-MM-DD HH24:MI:SS.US') AS data_hora_inicio,
       to_char(data_hora_termino, 'YYYY-MM-DD HH24:MI:SS.US') AS data_hora_termino,
       UPPER(BTRIM(descricao)) AS descricao,
       produto,
       silo_origem,
       silo_destino,
       qtde
     FROM public.rotamovim
     WHERE (
       (
         UPPER(BTRIM(descricao)) = 'CLEAN UP'
         AND data_hora_termino >= $1::date
         AND data_hora_termino < ($2::date + 1)
       ) OR (
         UPPER(BTRIM(descricao)) IN ('TRANSILAGEM', 'TRANSFERENCIA', 'QUEBRA', 'VARREDURA')
         AND data_hora_inicio >= $1::date
         AND data_hora_inicio < ($2::date + 1)
       )
     )
     ORDER BY data_hora_inicio, idrotamovim`,
    [startDate, endDate],
  );
  return {
    previousRows: previous.rows,
    descargas: associateDescargasWithSilos(incoming.rows, routes.rows),
    embarques: outbound.rows,
    movements: movements.rows,
  };
}

async function insertSiloStockRows(client, rows) {
  const batchSize = 400;
  for (let start = 0; start < rows.length; start += batchSize) {
    const batch = rows.slice(start, start + batchSize);
    const values = [];
    const tuples = batch.map((row, rowIndex) => {
      const offset = rowIndex * 7;
      values.push(
        row.data,
        row.silo,
        row.produto,
        row.sd_anterior,
        row.descargas,
        row.embarques,
        row.sd_atual,
      );
      return `($${offset + 1}::date, $${offset + 2}, $${offset + 3}, $${offset + 4}, `
        + `$${offset + 5}, $${offset + 6}, $${offset + 7})`;
    });
    await client.query(
      `INSERT INTO public.estoque_por_silos (
         data, silo, produto, sd_anterior, descargas, embarques, sd_atual
       ) VALUES ${tuples.join(", ")}`,
      values,
    );
  }
}

async function recalculateSiloStock(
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
    await client.query("SELECT pg_advisory_lock(hashtext('agtl_estoque_por_silos'), 0)");
    sessionLockAcquired = true;
    await client.query("BEGIN");
    transactionStarted = true;
    const endDate = businessDateKey(now);
    const earliestDate = await readEarliestSiloRouteDate(client);
    const checkpointDate = await readCheckpointForUpdate(client, earliestDate);
    const deleteFrom = checkpointDate > endDate ? endDate : checkpointDate;
    const startDate = deleteFrom < earliestDate ? earliestDate : deleteFrom;
    let rows = [];

    if (startDate <= endDate) {
      const inputs = await loadStockInputs(client, startDate, endDate);
      rows = buildSiloStockRows({
        startDate,
        endDate,
        ...inputs,
        previousRows: startDate === deleteFrom ? inputs.previousRows : [],
      });
      await client.query(
        "DELETE FROM public.estoque_por_silos WHERE data >= $1::date",
        [deleteFrom],
      );
      await insertSiloStockRows(client, rows);
    } else {
      await client.query(
        "DELETE FROM public.estoque_por_silos WHERE data >= $1::date",
        [deleteFrom],
      );
    }
    await client.query("COMMIT");
    transactionStarted = false;

    const allRows = await readSiloStockRows(client);
    const cleanings = await readCleanings(client);
    const files = await writeAnnualSiloJson(allRows, cleanings, {
      outputDirectory,
      updatedAt: now,
    });
    const uploads = await publishFiles(
      files.map((fileName) => path.join(outputDirectory, fileName)),
    );
    for (const upload of uploads) {
      console.info(`${upload.fileName} enviado ao Firebase em ${upload.databasePath}.`);
    }

    await client.query("BEGIN");
    transactionStarted = true;
    const checkpointUpdate = await client.query(
      `UPDATE public.controle_estoque
       SET reprocessar_desde = $2::date
       WHERE descricao = $1
         AND silo IS NULL
         AND apelido_id IS NULL`,
      [checkpointDescription, endDate],
    );
    if (checkpointUpdate.rowCount !== 1) {
      throw new Error("Não foi possível atualizar unicamente o checkpoint ESTOQUE POR SILOS.");
    }
    await client.query("COMMIT");
    transactionStarted = false;

    return {
      dataInicio: startDate,
      dataFim: endDate,
      registros: rows.length,
      arquivos: files,
    };
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Falha ao reverter o recálculo do estoque por silos:", rollbackError);
      }
    }
    throw error;
  } finally {
    try {
      if (sessionLockAcquired) {
        await client.query("SELECT pg_advisory_unlock(hashtext('agtl_estoque_por_silos'), 0)");
      }
    } finally {
      client.release();
    }
  }
}

module.exports = {
  associateDescargasWithSilos,
  buildSiloStockRows,
  normalizeStockProduct,
  recalculateSiloStock,
  scheduleSiloStockReprocessing,
  writeAnnualSiloJson,
};
