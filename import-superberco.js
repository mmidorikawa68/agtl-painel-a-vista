const { Pool } = require("pg");

const lineUpUrl = "https://www.appaweb.appa.pr.gov.br/appaweb/pesquisa.aspx"
  + "?WCI=relEmitirLineUpCorex&Criterio=PageSize%3D20&sqlFLG_STATUS=0";
const lineUpSections = new Set(["ATRACADOS", "PROGRAMADOS", "LINE UP", "PRE-LINE UP"]);

function normalizeText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleUpperCase("pt-BR");
}

function decodeHtmlEntities(value) {
  const namedEntities = {
    aacute: "á",
    acirc: "â",
    agrave: "à",
    amp: "&",
    apos: "'",
    atilde: "ã",
    ccedil: "ç",
    eacute: "é",
    ecirc: "ê",
    egrave: "è",
    gt: ">",
    iacute: "í",
    igrave: "ì",
    lt: "<",
    nbsp: " ",
    oacute: "ó",
    ocirc: "ô",
    ograve: "ò",
    ordm: "º",
    ordf: "ª",
    otilde: "õ",
    quot: "\"",
    uacute: "ú",
    ucirc: "û",
    ugrave: "ù",
    uuml: "ü",
  };
  return value
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, code) => {
      if (code[0] !== "#") {
        return namedEntities[code.toLowerCase()] || entity;
      }
      const hexadecimal = code[1].toLowerCase() === "x";
      const number = Number.parseInt(code.slice(hexadecimal ? 2 : 1), hexadecimal ? 16 : 10);
      return Number.isInteger(number) && number >= 0 && number <= 0x10ffff
        ? String.fromCodePoint(number)
        : entity;
    });
}

function cellText(html) {
  return decodeHtmlEntities(
    html
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " "),
  ).trim();
}

function cellsFromRow(rowHtml) {
  return [...rowHtml.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)]
    .map((match) => cellText(match[1]));
}

function parseSuperbercoProgramacoes(html) {
  if (typeof html !== "string" || !html.trim()) {
    throw new Error("A resposta do Line Up está vazia ou inválida.");
  }

  const results = new Map();
  let hasSuperbercoColumns = false;
  for (const tableMatch of html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)) {
    const tableRows = [...tableMatch[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)]
      .map((match) => match[1]);
    if (!tableRows.length) {
      continue;
    }

    const section = normalizeText(cellsFromRow(tableRows[0])[0]);
    if (!lineUpSections.has(section)) {
      continue;
    }

    let headerIndex = -1;
    let columns = null;
    for (let index = 0; index < tableRows.length; index += 1) {
      const headers = cellsFromRow(tableRows[index]).map(normalizeText);
      const programacao = headers.indexOf("PN");
      const navio = headers.indexOf("EMBARCACAO");
      const consignacao = headers.indexOf("CONSIGNACAO COREX");
      if (programacao >= 0 && navio >= 0 && consignacao >= 0) {
        headerIndex = index;
        columns = { programacao, navio, consignacao };
        hasSuperbercoColumns = true;
        break;
      }
    }
    if (!columns) {
      continue;
    }

    for (const rowHtml of tableRows.slice(headerIndex + 1)) {
      const cells = cellsFromRow(rowHtml);
      const programacao = cells[columns.programacao] || "";
      const navio = cells[columns.navio] || "";
      const consignacao = cells[columns.consignacao] || "";
      if (!programacao || !navio || !normalizeText(consignacao).includes("SUPER BERCO")) {
        continue;
      }
      const key = normalizeText(programacao);
      if (!results.has(key)) {
        results.set(key, { navio, programacao });
      }
    }
  }
  if (!hasSuperbercoColumns) {
    throw new Error("O Line Up não contém as colunas PN, EMBARCAÇÃO e Consignação Corex.");
  }
  return [...results.values()];
}

async function fetchLineUpHtml(fetchImpl = global.fetch) {
  const response = await fetchImpl(lineUpUrl, {
    headers: { Accept: "text/html" },
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) {
    throw new Error(`Não foi possível consultar o Line Up (HTTP ${response.status}).`);
  }
  return response.text();
}

async function saveSuperbercoProgramacoes(pool, programacoes) {
  const client = await pool.connect();
  let transactionStarted = false;
  let inseridos = 0;
  try {
    await client.query("BEGIN");
    transactionStarted = true;
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext('agtl_superberco'), 0)",
    );
    for (const { navio, programacao } of programacoes) {
      const existing = await client.query(
        `SELECT 1
         FROM public.superberco
         WHERE BTRIM(programacao::text) = BTRIM($1)
         LIMIT 1`,
        [programacao],
      );
      if (existing.rowCount === 0) {
        const inserted = await client.query(
          "INSERT INTO public.superberco (navio, programacao) VALUES ($1, $2)",
          [navio, programacao],
        );
        inseridos += inserted.rowCount;
      }
    }
    await client.query("COMMIT");
    transactionStarted = false;
    return { encontrados: programacoes.length, inseridos };
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Falha ao reverter a sincronização de superberco:", rollbackError);
      }
    }
    throw error;
  } finally {
    client.release();
  }
}

async function importSuperbercoProgramacoes(pool, fetchImpl = global.fetch) {
  const html = await fetchLineUpHtml(fetchImpl);
  const programacoes = parseSuperbercoProgramacoes(html);
  return saveSuperbercoProgramacoes(pool, programacoes);
}

async function main() {
  const pool = new Pool({
    user: process.env.PGUSER || "postgres",
    host: process.env.PGHOST || "localhost",
    database: process.env.PGDATABASE || "agtl_painel_a_vista",
    password: process.env.PGPASSWORD,
    port: Number(process.env.PGPORT || 5432),
  });
  try {
    const result = await importSuperbercoProgramacoes(pool);
    console.info(
      `Superberço sincronizado: ${result.inseridos} registro(s) novo(s) `
      + `de ${result.encontrados} encontrado(s).`,
    );
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error("Falha ao sincronizar superberco:", error);
    process.exitCode = 1;
  });
}

module.exports = {
  fetchLineUpHtml,
  importSuperbercoProgramacoes,
  parseSuperbercoProgramacoes,
  saveSuperbercoProgramacoes,
};
