const ExcelJS = require("exceljs");
const { Pool } = require("pg");
const { recalculateSiloStock, scheduleSiloStockReprocessing } = require("./estoque-silos");
const {
  recalculateClientStock,
  scheduleClientStockReprocessing,
} = require("./estoque-clientes");

const checkpointDescription = "RELATÓRIO EMBARQUE";
const spreadsheetPath = process.env.EMBARQUES_XLSX_PATH
  || "\\\\srvportal\\painelagtl\\AGTL - Base Relatório Embarque.xlsx";
const targetColumns = [
  "datahorainicio",
  "datahoratermino",
  "navio",
  "produto",
  "berco",
  "agencia",
  "operador",
  "cod_ocorrencia",
  "silo_origem",
  "quantidade",
  "apelido_id",
];
const expectedHeaders = {
  NAVIO: "navio",
  PRODUTO: "produto",
  BERCO: "berco",
  AGENCIA: "agencia",
  OPERADOR: "operador",
  DATA: "data",
  INICIO: "inicio",
  TERMINO: "termino",
  "COD. OCORRENCIA": "cod_ocorrencia",
  EXPORTADOR: "exportador",
  AZ: "az",
  QTDE: "quantidade",
};
const supportedSiloCombinations = new Set([
  "A",
  "B",
  "C",
  "A/B",
  "A/C",
  "B/C",
  "A/B/C",
]);
const timestampFormatter = new Intl.DateTimeFormat("pt-BR", {
  timeZone: "America/Sao_Paulo",
  dateStyle: "short",
  timeStyle: "medium",
});

function timestamped(message) {
  return `[${timestampFormatter.format(new Date())}] ${message}`;
}

function normalizeHeader(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .replace(/\s+/g, " ")
    .toUpperCase();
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
  if (value instanceof Date) {
    return cell.text.trim();
  }
  return String(value).trim();
}

function findColumns(worksheet) {
  for (let rowNumber = 1; rowNumber <= Math.min(10, worksheet.rowCount); rowNumber += 1) {
    const headerRow = worksheet.getRow(rowNumber);
    const columns = new Map();
    headerRow.eachCell((cell, columnNumber) => {
      const header = normalizeHeader(cellText(cell));
      if (header && Object.hasOwn(expectedHeaders, header)) {
        if (columns.has(expectedHeaders[header])) {
          throw new Error(`Cabeçalho duplicado na planilha: ${header}.`);
        }
        columns.set(expectedHeaders[header], columnNumber);
      }
    });
    if (columns.size === Object.keys(expectedHeaders).length) {
      return { headerRowNumber: rowNumber, columns };
    }
  }
  const missing = Object.values(expectedHeaders);
  throw new Error(
    `Não foi encontrada uma linha de cabeçalho com todas as colunas esperadas: ${missing.join(", ")}.`,
  );
}

function dateKeyFromExcelValue(value, date1904, rowNumber) {
  let date;
  if (value instanceof Date) {
    date = value;
  } else if (typeof value === "number" && Number.isFinite(value)) {
    const base = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
    date = new Date(base + Math.floor(value) * 86400000);
  } else if (typeof value === "string") {
    const text = value.trim();
    let match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
    if (match) {
      return `${match[1]}-${match[2]}-${match[3]}`;
    }
    match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
    if (match) {
      return `${match[3]}-${match[2].padStart(2, "0")}-${match[1].padStart(2, "0")}`;
    }
  }
  if (!date || Number.isNaN(date.getTime())) {
    throw new Error(`Data inválida na linha ${rowNumber}.`);
  }
  return [
    String(date.getUTCFullYear()).padStart(4, "0"),
    String(date.getUTCMonth() + 1).padStart(2, "0"),
    String(date.getUTCDate()).padStart(2, "0"),
  ].join("-");
}

function timeSecondsFromCell(cell, rowNumber, required) {
  const value = unwrapCellValue(cell.value);
  if (value === null || value === undefined || value === "") {
    if (required) {
      throw new Error(`Horário de início ausente na linha ${rowNumber}.`);
    }
    return null;
  }

  const text = cellText(cell);
  const match = /^(\d{1,3}):([0-5]\d)(?::([0-5]\d))?$/.exec(text);
  if (match) {
    return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3] || 0);
  }
  if (value instanceof Date) {
    return value.getUTCHours() * 3600
      + value.getUTCMinutes() * 60
      + value.getUTCSeconds();
  }
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.round(value * 86400);
  }
  throw new Error(`Horário inválido na linha ${rowNumber}.`);
}

function formatLocalTimestamp(dateKey, seconds) {
  const [year, month, day] = dateKey.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day) + seconds * 1000);
  return `${date.toISOString().slice(0, 10)} ${date.toISOString().slice(11, 19)}`;
}

function excelDateTime(dateCell, timeCell, date1904, rowNumber, required) {
  const timeSeconds = timeSecondsFromCell(timeCell, rowNumber, required);
  if (timeSeconds === null) {
    return null;
  }
  const dateValue = unwrapCellValue(dateCell.value);
  const dateKey = dateKeyFromExcelValue(dateValue, date1904, rowNumber);
  return formatLocalTimestamp(dateKey, timeSeconds);
}

function nullableText(cell) {
  const text = cellText(cell);
  return text || null;
}

function normalizeProduct(product, rowNumber) {
  const value = typeof product === "string" ? product.trim() : "";
  const normalized = value.toLocaleLowerCase("pt-BR");
  if (normalized.includes("farelo")) {
    return "FARELO";
  }
  const isSoy = normalized.includes("soja");
  const isCorn = normalized.includes("milho");
  if (isSoy === isCorn) {
    throw new Error(`PRODUTO não reconhecido na linha ${rowNumber}: "${value}".`);
  }
  return isSoy ? "SOJA" : "MILHO";
}

function bercoFromCell(cell, rowNumber) {
  const text = cellText(cell);
  if (!text) {
    return null;
  }
  const berco = text.slice(0, 3);
  if (!/^\d{3}$/.test(berco)) {
    throw new Error(`BERÇO não contém três dígitos no início da linha ${rowNumber}.`);
  }
  return berco;
}

function parseSourceRows(worksheet, date1904, checkpointDate) {
  const { headerRowNumber, columns } = findColumns(worksheet);
  const sourceRows = [];
  for (let rowNumber = headerRowNumber + 1; rowNumber <= worksheet.rowCount; rowNumber += 1) {
    const row = worksheet.getRow(rowNumber);
    const cell = (name) => row.getCell(columns.get(name));
    const rawCode = unwrapCellValue(cell("cod_ocorrencia").value);
    if (rawCode === null || rawCode === undefined || rawCode === "") {
      continue;
    }
    const code = Number(rawCode);
    if (!Number.isInteger(code)) {
      throw new Error(`CÓD. OCORRÊNCIA inválido na linha ${rowNumber}.`);
    }
    const dataKey = dateKeyFromExcelValue(
      unwrapCellValue(cell("data").value),
      date1904,
      rowNumber,
    );
    if (dataKey < checkpointDate) {
      continue;
    }
    const datahorainicio = excelDateTime(
      cell("data"),
      cell("inicio"),
      date1904,
      rowNumber,
      true,
    );

    const rawProduct = cellText(cell("produto"));
    const source = {
      rowNumber,
      datahorainicio,
      datahoratermino: null,
      navio: nullableText(cell("navio")),
      produto: (code === 999 || code === 1000)
        ? normalizeProduct(rawProduct, rowNumber)
        : nullableText(cell("produto")),
      berco: bercoFromCell(cell("berco"), rowNumber),
      agencia: null,
      operador: null,
      cod_ocorrencia: code,
      exportador: null,
      az: null,
      quantidade: null,
    };
    if (code !== 1000) {
      const endSeconds = timeSecondsFromCell(cell("termino"), rowNumber, false);
      if (endSeconds !== null) {
        const startSeconds = timeSecondsFromCell(cell("inicio"), rowNumber, true);
        const adjustedEndSeconds = endSeconds < startSeconds
          ? endSeconds + 86400
          : endSeconds;
        source.datahoratermino = excelDateTime(
          cell("data"),
          {
            value: adjustedEndSeconds / 86400,
            text: `${Math.floor(adjustedEndSeconds / 3600)}:${String(
              Math.floor((adjustedEndSeconds % 3600) / 60),
            ).padStart(2, "0")}:${String(adjustedEndSeconds % 60).padStart(2, "0")}`,
          },
          date1904,
          rowNumber,
          true,
        );
      }
      source.agencia = nullableText(cell("agencia"));
      source.operador = nullableText(cell("operador"));
      if (code === 999) {
        source.exportador = nullableText(cell("exportador"));
        source.az = cellText(cell("az")).toUpperCase();
        const quantity = unwrapCellValue(cell("quantidade").value);
        if (
          quantity === null
          || quantity === undefined
          || quantity === ""
          || !Number.isSafeInteger(Number(quantity))
        ) {
          throw new Error(`QTDE deve ser um número inteiro válido na linha ${rowNumber}.`);
        }
        source.quantidade = Number(quantity);
      }
    }
    sourceRows.push(source);
  }
  return sourceRows;
}

function exporterMatchKey(value) {
  return String(value || "").trim().toLocaleLowerCase("pt-BR");
}

function getExporterAliasId(exporter, mappings, rowNumber) {
  const normalizedExporter = exporterMatchKey(exporter);
  if (!normalizedExporter) {
    throw new Error(`EXPORTADOR ausente na linha ${rowNumber}.`);
  }
  const matches = mappings.filter(({ tem_no_nome }) => {
    const key = exporterMatchKey(tem_no_nome);
    return key && normalizedExporter.includes(key);
  });
  const aliasIds = matches.map(({ apelido_id }) => Number(apelido_id));
  if (aliasIds.some((aliasId) => !Number.isSafeInteger(aliasId) || aliasId < 1)) {
    throw new Error(`apelido_id inválido no depara_cliente para a linha ${rowNumber}.`);
  }
  const uniqueAliasIds = new Set(aliasIds);
  if (uniqueAliasIds.size !== 1) {
    throw new Error(
      `EXPORTADOR da linha ${rowNumber} encontrou ${matches.length} correspondências em depara_cliente.`,
    );
  }
  return aliasIds[0];
}

function localTimestampMicroseconds(value, context) {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/.exec(
    String(value || ""),
  );
  if (!match) {
    throw new Error(`Data/hora inválida em ${context}.`);
  }
  const timestampMilliseconds = Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
  );
  const fractionalMicroseconds = BigInt((match[7] || "").padEnd(6, "0"));
  return BigInt(timestampMilliseconds) * 1000n + fractionalMicroseconds;
}

function percentageUnits(value, rowNumber) {
  const match = /^(\d{1,3})(?:\.(\d{1,7}))?$/.exec(String(value).trim());
  if (!match) {
    throw new Error(`Percentual inválido em perc_embarques para a linha ${rowNumber}.`);
  }
  const units = BigInt(match[1]) * 10000000n + BigInt((match[2] || "").padEnd(7, "0"));
  if (units > 1000000000n) {
    throw new Error(`Percentual fora do intervalo em perc_embarques para a linha ${rowNumber}.`);
  }
  return units;
}

function latestPercentageRule(rules, silos, startTimestamp, rowNumber) {
  const start = localTimestampMicroseconds(startTimestamp, `embarque da linha ${rowNumber}`);
  let latest = null;
  let latestTimestamp = null;
  let latestId = -Infinity;
  for (const rule of rules) {
    if (rule.silos !== silos) {
      continue;
    }
    const timestamp = localTimestampMicroseconds(
      rule.dataembarque,
      `perc_embarques.id_perc ${rule.id_perc}`,
    );
    const id = Number(rule.id_perc);
    if (
      timestamp <= start
      && (latestTimestamp === null || timestamp > latestTimestamp
        || (timestamp === latestTimestamp && id > latestId))
    ) {
      latest = rule;
      latestTimestamp = timestamp;
      latestId = id;
    }
  }
  if (!latest) {
    throw new Error(
      `Não há percentual vigente para AZ=${silos} no embarque da linha ${rowNumber}.`,
    );
  }
  return latest;
}

function splitQuantity(quantity, percentageValues, rowNumber) {
  const percentages = percentageValues.map((value) => percentageUnits(value, rowNumber));
  const totalPercentage = percentages.reduce((sum, value) => sum + value, 0n);
  if (totalPercentage !== 1000000000n) {
    throw new Error(`Percentuais não totalizam 100,00% na linha ${rowNumber}.`);
  }
  const allocations = Array(percentages.length).fill(0);
  for (let index = 1; index < percentages.length; index += 1) {
    const product = BigInt(quantity) * BigInt(percentages[index]);
    const magnitude = product < 0n ? -product : product;
    const rounded = (magnitude + 500000000n) / 1000000000n;
    allocations[index] = Number(product < 0n ? -rounded : rounded);
  }
  allocations[0] = quantity
    - allocations.slice(1).reduce((sum, amount) => sum + amount, 0);
  return allocations;
}

function buildEmbarqueRows(sourceRows, mappings, percentageRules) {
  const embarques = [];
  for (const source of sourceRows) {
    const base = {
      datahorainicio: source.datahorainicio,
      datahoratermino: source.datahoratermino,
      navio: source.navio,
      produto: source.produto,
      berco: source.berco,
      agencia: source.agencia,
      operador: source.operador,
      cod_ocorrencia: source.cod_ocorrencia,
      silo_origem: null,
      quantidade: null,
      apelido_id: null,
    };
    if (source.cod_ocorrencia === 1000) {
      embarques.push({
        ...base,
        datahoratermino: null,
        agencia: null,
        operador: null,
        silo_origem: null,
        quantidade: null,
        apelido_id: null,
      });
      continue;
    }

    if (source.cod_ocorrencia !== 999) {
      embarques.push(base);
      continue;
    }

    try {
      const aliasId = getExporterAliasId(source.exportador, mappings, source.rowNumber);
      if (!supportedSiloCombinations.has(source.az)) {
        throw new Error(`AZ inválido na linha ${source.rowNumber}: "${source.az}".`);
      }
      const silos = source.az.split("/");
      if (silos.length === 1) {
        embarques.push({
          ...base,
          silo_origem: silos[0],
          quantidade: source.quantidade,
          apelido_id: aliasId,
        });
        continue;
      }
      const rule = latestPercentageRule(
        percentageRules,
        source.az,
        source.datahorainicio,
        source.rowNumber,
      );
      if (!Array.isArray(rule.percentual) || rule.percentual.length !== silos.length) {
        throw new Error(
          `Quantidade de percentuais incompatível com AZ=${source.az} na linha ${source.rowNumber}.`,
        );
      }
      const quantities = splitQuantity(source.quantidade, rule.percentual, source.rowNumber);
      for (const [index, silo] of silos.entries()) {
        embarques.push({
          ...base,
          silo_origem: silo,
          quantidade: quantities[index],
          apelido_id: aliasId,
        });
      }
    } catch (error) {
      throw new Error(`Falha ao preparar o embarque da linha ${source.rowNumber}: ${error.message}`, {
        cause: error,
      });
    }
  }
  return embarques;
}

async function loadLookupData(client) {
  const [mappings, percentageRules] = await Promise.all([
    client.query(
      `SELECT tem_no_nome, apelido_id
       FROM public.depara_cliente
       WHERE NULLIF(BTRIM(tem_no_nome), '') IS NOT NULL`,
    ),
    client.query(
      `SELECT
         id_perc,
         to_char(dataembarque, 'YYYY-MM-DD HH24:MI:SS.US') AS dataembarque,
         silos,
         percentual
       FROM public.perc_embarques`,
    ),
  ]);
  return { mappings: mappings.rows, percentageRules: percentageRules.rows };
}

async function readCheckpoint(client) {
  const result = await client.query(
    `SELECT reprocessar_desde::text AS reprocessar_desde
     FROM public.controle_estoque
     WHERE descricao = $1
       AND silo IS NULL
       AND apelido_id IS NULL
     FOR UPDATE`,
    [checkpointDescription],
  );
  const date = result.rows[0]?.reprocessar_desde;
  if (result.rowCount !== 1 || !/^\d{4}-\d{2}-\d{2}$/.test(date || "")) {
    throw new Error(
      `O checkpoint ${checkpointDescription} está ausente, duplicado ou contém uma data inválida.`,
    );
  }
  return date;
}

async function synchronizeEmbarqueSequence(client) {
  await client.query(`
    DO $$
    DECLARE
      sequence_name text;
      sequence_last_value bigint;
      sequence_is_called boolean;
      max_id bigint;
    BEGIN
      sequence_name := pg_get_serial_sequence('public.embarques', 'idembarque');
      IF sequence_name IS NULL THEN
        RAISE EXCEPTION 'Não foi encontrada uma sequência associada a embarques.idembarque.';
      END IF;

      EXECUTE format(
        'SELECT last_value, is_called FROM %s',
        sequence_name::regclass
      ) INTO sequence_last_value, sequence_is_called;
      SELECT COALESCE(MAX(idembarque), 0) INTO max_id FROM public.embarques;

      IF max_id > sequence_last_value
        OR (max_id = sequence_last_value AND NOT sequence_is_called) THEN
        PERFORM setval(sequence_name::regclass, max_id, true);
      END IF;
    END $$;
  `);
}

async function insertEmbarques(client, embarques) {
  const batchSize = 500;
  let inserted = 0;
  for (let start = 0; start < embarques.length; start += batchSize) {
    const batch = embarques.slice(start, start + batchSize);
    const values = [];
    const tuples = batch.map((embarque, rowIndex) => {
      const fields = targetColumns.map((column, columnIndex) => {
        values.push(embarque[column]);
        const placeholder = `$${rowIndex * targetColumns.length + columnIndex + 1}`;
        return column === "datahorainicio" || column === "datahoratermino"
          ? `${placeholder}::timestamp`
          : placeholder;
      });
      return `(${fields.join(", ")})`;
    });
    await client.query(
      `INSERT INTO public.embarques (${targetColumns.join(", ")})
       VALUES ${tuples.join(", ")}`,
      values,
    );
    inserted += batch.length;
  }
  return inserted;
}

async function readExistingEmbarques(client, startDate) {
  const result = await client.query(
    `SELECT
       to_char(datahorainicio, 'YYYY-MM-DD HH24:MI:SS') AS datahorainicio,
       to_char(datahoratermino, 'YYYY-MM-DD HH24:MI:SS') AS datahoratermino,
       navio,
       produto,
       berco,
       agencia,
       operador,
       cod_ocorrencia,
       silo_origem,
       quantidade,
       apelido_id
     FROM public.embarques
     WHERE datahorainicio >= $1::date`,
    [startDate],
  );
  return result.rows;
}

function sameEmbarques(first, second) {
  const recordKey = (record) => JSON.stringify(targetColumns.map((column) => {
    const value = record[column];
    if (value === null || value === undefined) {
      return null;
    }
    return ["cod_ocorrencia", "quantidade", "apelido_id"].includes(column)
      ? Number(value)
      : String(value);
  }));
  const firstKeys = first.map(recordKey).sort();
  const secondKeys = second.map(recordKey).sort();
  return firstKeys.length === secondKeys.length
    && firstKeys.every((key, index) => key === secondKeys[index]);
}

async function importEmbarquesFromWorkbook(filePath = spreadsheetPath) {
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.readFile(filePath);
  } catch (error) {
    throw new Error(`Não foi possível ler a planilha ${filePath}.`, { cause: error });
  }
  const worksheet = workbook.getWorksheet("Rel. Embarque");
  if (!worksheet) {
    throw new Error('A planilha não contém a aba "Rel. Embarque".');
  }

  const pool = new Pool({
    user: process.env.PGUSER || "postgres",
    host: process.env.PGHOST || "localhost",
    database: process.env.PGDATABASE || "agtl_painel_a_vista",
    password: process.env.PGPASSWORD,
    port: Number(process.env.PGPORT || 5432),
  });
  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      let transactionStarted = true;
      try {
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtext('agtl_perc_embarques'), 0)",
        );
        await client.query("LOCK TABLE public.embarques IN SHARE ROW EXCLUSIVE MODE");
        const checkpointDate = await readCheckpoint(client);
        const { mappings, percentageRules } = await loadLookupData(client);
        const sourceRows = parseSourceRows(
          worksheet,
          Boolean(workbook.properties.date1904),
          checkpointDate,
        );
        const embarques = buildEmbarqueRows(sourceRows, mappings, percentageRules);
        const existingEmbarques = await readExistingEmbarques(client, checkpointDate);
        const changed = !sameEmbarques(existingEmbarques, embarques);

        await synchronizeEmbarqueSequence(client);
        const deleted = changed
          ? await client.query(
            `DELETE FROM public.embarques
             WHERE datahorainicio >= $1::date`,
            [checkpointDate],
          )
          : { rowCount: 0 };
        const inserted = changed ? await insertEmbarques(client, embarques) : 0;
        await scheduleSiloStockReprocessing(client, checkpointDate);
        await scheduleClientStockReprocessing(client, checkpointDate);
        const latest = await client.query(
          `SELECT MAX(datahorainicio::date)::text AS ultima_data
           FROM public.embarques`,
        );
        const lastDate = latest.rows[0]?.ultima_data;
        if (!lastDate || !/^\d{4}-\d{2}-\d{2}$/.test(lastDate)) {
          throw new Error("Não há registros elegíveis para atualizar o checkpoint de embarques.");
        }
        const checkpointUpdate = await client.query(
          `UPDATE public.controle_estoque
           SET reprocessar_desde = $2::date
           WHERE descricao = $1
             AND silo IS NULL
             AND apelido_id IS NULL
           RETURNING reprocessar_desde::text AS reprocessar_desde`,
          [checkpointDescription, lastDate],
        );
        if (checkpointUpdate.rowCount !== 1) {
          throw new Error(
            `Não foi possível atualizar unicamente o checkpoint ${checkpointDescription}.`,
          );
        }
        await client.query("COMMIT");
        transactionStarted = false;
        if (process.env.AGTL_SKIP_STOCK_RECALC !== "1") {
          await Promise.all([
            recalculateSiloStock(pool),
            recalculateClientStock(pool),
          ]);
        }
        return {
          checkpointAnterior: checkpointDate,
          checkpointAtual: checkpointUpdate.rows[0].reprocessar_desde,
          linhasOrigem: sourceRows.length,
          excluidos: deleted.rowCount,
          inseridos: inserted,
        };
      } catch (error) {
        if (transactionStarted) {
          try {
            await client.query("ROLLBACK");
          } catch (rollbackError) {
            console.error(timestamped("Falha ao reverter a sincronização de embarques:"), rollbackError);
          }
        }
        throw error;
      }
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  importEmbarquesFromWorkbook()
    .then((result) => {
      console.info(timestamped(
        `Planilha ${spreadsheetPath}; embarques sincronizados: `
        + `${result.inseridos} inseridos, ${result.excluidos} excluídos; `
        + `checkpoint ${result.checkpointAnterior} -> ${result.checkpointAtual}.`,
      ));
    })
    .catch((error) => {
      console.error(timestamped("Falha na importação de embarques:"), error);
      process.exitCode = 1;
    });
}

module.exports = {
  buildEmbarqueRows,
  dateKeyFromExcelValue,
  excelDateTime,
  exporterMatchKey,
  getExporterAliasId,
  localTimestampMicroseconds,
  normalizeProduct,
  parseSourceRows,
  splitQuantity,
};
