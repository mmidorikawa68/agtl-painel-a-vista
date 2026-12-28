const express = require("express");
const os = require("node:os");
const path = require("path");
const { Pool } = require("pg");
const {
  getEligibleSilos,
  getSiloStates,
  PRODUCTS,
  SILOS,
  toPostgresTimestamp,
} = require("./silo-routing");
const {
  DESCRIPTIONS,
  getSupervisorReprocessingTargets,
  parseSupervisorInput,
} = require("./supervisor-routing");
const {
  getEarlierPercEmbarquesDate,
  parsePercEmbarquesInput,
  parsePercEmbarquesSilos,
} = require("./percentuais-embarques");
const { recalculateSiloStock, scheduleSiloStockReprocessing } = require("./estoque-silos");
const {
  recalculateClientStock,
  scheduleClientStockReprocessing,
} = require("./estoque-clientes");

const app = express();
const port = Number(process.env.ROTA_SILO_PORT || 3100);
const host = process.env.ROTA_SILO_HOST || "0.0.0.0";
const localDirectory = path.join(__dirname, "local");
const pool = new Pool({
  user: process.env.PGUSER || "postgres",
  host: process.env.PGHOST || "localhost",
  database: process.env.PGDATABASE || "agtl_painel_a_vista",
  password: process.env.PGPASSWORD,
  port: Number(process.env.PGPORT || 5432),
});

app.disable("x-powered-by");
app.use(express.json({ limit: "10kb" }));

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function triggerSiloStockRecalculation() {
  void recalculateSiloStock(pool)
    .then((result) => {
      console.info(
        `Estoque por silos atualizado desde ${result.dataInicio}; `
        + `${result.registros} registro(s) recalculado(s).`,
      );
    })
    .catch((error) => {
      console.error("Falha ao recalcular o estoque por silos após alteração de rota:", error);
    });
}

function triggerClientStockRecalculation() {
  void recalculateClientStock(pool)
    .then((result) => {
      console.info(
        `Estoque por clientes atualizado desde ${result.dataInicio}; `
        + `${result.registros} registro(s) recalculado(s).`,
      );
    })
    .catch((error) => {
      console.error("Falha ao recalcular o estoque por clientes após SALDO CLIENTE:", error);
    });
}

async function loadSiloStates(client, timestamp, excludedRouteId = null) {
  const result = await client.query(
    `SELECT
       idrotamovim,
       to_char(data_hora_inicio, 'YYYY-MM-DD HH24:MI:SS.US') AS data_hora_inicio,
       to_char(data_hora_termino, 'YYYY-MM-DD HH24:MI:SS.US') AS data_hora_termino,
       descricao,
       produto,
       silo_origem,
       silo_destino,
       qtde
     FROM public.rotamovim
     WHERE (
       (
         UPPER(BTRIM(descricao)) = 'DESCARGA'
         AND data_hora_inicio <= $1::timestamp
       ) OR (
         UPPER(BTRIM(descricao)) = 'CLEAN UP'
         AND data_hora_termino <= $1::timestamp
       ) OR (
         UPPER(BTRIM(descricao)) = 'TRANSILAGEM'
         AND data_hora_inicio <= $1::timestamp
       ) OR (
         UPPER(BTRIM(descricao)) = 'TRANSFERENCIA'
         AND data_hora_inicio <= $1::timestamp
       )
     )
     AND ($2::integer IS NULL OR idrotamovim <> $2::integer)
     ORDER BY
       CASE
         WHEN UPPER(BTRIM(descricao)) = 'CLEAN UP' THEN data_hora_termino
         ELSE data_hora_inicio
       END,
       idrotamovim`,
    [timestamp, excludedRouteId],
  );
  return getSiloStates(result.rows, timestamp);
}

function getTimestampFromRequest(request) {
  try {
    return toPostgresTimestamp(request.query.data_hora);
  } catch (error) {
    throw new RequestError(400, error.message);
  }
}

function getRouteId(value) {
  if (!/^[1-9]\d*$/.test(String(value || ""))) {
    throw new RequestError(400, "Identificador de rota inválido.");
  }
  const id = Number(value);
  if (!Number.isSafeInteger(id)) {
    throw new RequestError(400, "Identificador de rota inválido.");
  }
  return id;
}

function getPercentageId(value) {
  if (!/^[1-9]\d*$/.test(String(value || ""))) {
    throw new RequestError(400, "Identificador de percentual inválido.");
  }
  const id = Number(value);
  if (!Number.isSafeInteger(id)) {
    throw new RequestError(400, "Identificador de percentual inválido.");
  }
  return id;
}

function getRouteInput(body) {
  const { data_hora_inicio: inputDateTime, produto: inputProduct, silo_destino: inputSilo } =
    body || {};
  let timestamp;
  try {
    timestamp = toPostgresTimestamp(inputDateTime);
  } catch (error) {
    throw new RequestError(400, error.message);
  }

  const product = typeof inputProduct === "string" ? inputProduct.trim().toUpperCase() : "";
  const silo = typeof inputSilo === "string" ? inputSilo.trim().toUpperCase() : "";
  if (!PRODUCTS.includes(product)) {
    throw new RequestError(400, "Selecione SOJA, MILHO ou SORGO.");
  }
  if (!SILOS.includes(silo)) {
    throw new RequestError(400, "Selecione o silo A, B ou C.");
  }
  return { inputDateTime, timestamp, product, silo };
}

async function findDescarga(client, id, lock = false) {
  const result = await client.query(
    `SELECT
       idrotamovim,
       to_char(data_hora_inicio, 'YYYY-MM-DD"T"HH24:MI') AS data_hora_inicio,
       data_hora_inicio::date::text AS data_operacional,
       produto,
       silo_destino
     FROM public.rotamovim
     WHERE idrotamovim = $1
       AND UPPER(BTRIM(descricao)) = 'DESCARGA'
     ${lock ? "FOR UPDATE" : ""}`,
    [id],
  );
  return result.rows[0] || null;
}

async function scheduleStockReprocessing(client, target) {
  const checkpoints = await client.query(
    `SELECT reprocessar_desde::text AS reprocessar_desde
     FROM public.controle_estoque
     WHERE descricao = $1
       AND silo IS NOT DISTINCT FROM $2
       AND apelido_id IS NOT DISTINCT FROM $3`,
    [target.descricao, target.silo, target.apelido_id],
  );
  if (checkpoints.rowCount > 1) {
    const entity = target.silo === null
      ? `apelido_id ${target.apelido_id}`
      : `silo ${target.silo}`;
    throw new Error(
      `Há mais de um checkpoint ${target.descricao} para ${entity} em controle_estoque.`,
    );
  }

  if (checkpoints.rowCount === 1) {
    const updated = await client.query(
      `UPDATE public.controle_estoque
       SET reprocessar_desde = CASE
         WHEN reprocessar_desde IS NULL OR reprocessar_desde > $4::date THEN $4::date
         ELSE reprocessar_desde
       END
       WHERE descricao = $1
         AND silo IS NOT DISTINCT FROM $2
         AND apelido_id IS NOT DISTINCT FROM $3
       RETURNING reprocessar_desde::text AS reprocessar_desde`,
      [target.descricao, target.silo, target.apelido_id, target.reprocessar_desde],
    );
    return updated.rows[0].reprocessar_desde;
  }

  const inserted = await client.query(
    `INSERT INTO public.controle_estoque (
       descricao, silo, apelido_id, reprocessar_desde
     )
     VALUES ($1, $2, $3, $4::date)
     RETURNING reprocessar_desde::text AS reprocessar_desde`,
    [target.descricao, target.silo, target.apelido_id, target.reprocessar_desde],
  );
  return inserted.rows[0].reprocessar_desde;
}

async function scheduleSupervisorReprocessing(client, ...operations) {
  const targets = new Map();
  for (const operation of operations) {
    for (const target of getSupervisorReprocessingTargets(operation)) {
      const key = JSON.stringify([target.descricao, target.silo, target.apelido_id]);
      const previous = targets.get(key);
      if (!previous || target.reprocessar_desde < previous.reprocessar_desde) {
        targets.set(key, target);
      }
    }
  }

  const scheduled = [];
  let clientStockCheckpointDate = null;
  for (const target of targets.values()) {
    const reprocessarDesde = await scheduleStockReprocessing(client, target);
    scheduled.push({
      silo: target.silo,
      apelido_id: target.apelido_id,
      reprocessar_desde: reprocessarDesde,
    });
  }
  for (const operation of operations) {
    if (
      operation.descricao === "SALDO CLIENTE"
      || operation.descricao === "TRANSFERENCIA DE PROPRIEDADE"
    ) {
      clientStockCheckpointDate = await scheduleClientStockReprocessing(
        client,
        operation.data_hora_inicio.slice(0, 10),
      );
      continue;
    }
    const effectiveDate = operation.descricao === "CLEAN UP"
      ? operation.data_hora_termino
      : operation.data_hora_inicio;
    if (typeof effectiveDate !== "string" || !effectiveDate) {
      throw new Error(`A operação ${operation.descricao} não tem data válida para o estoque por silos.`);
    }
    const reprocessarDesde = await scheduleSiloStockReprocessing(
      client,
      effectiveDate.slice(0, 10),
    );
    if (operation.descricao === "TRANSFERENCIA") {
      scheduled.push({
        descricao: "ESTOQUE POR SILOS",
        silo: null,
        apelido_id: null,
        reprocessar_desde: reprocessarDesde,
      });
    }
  }
  if (clientStockCheckpointDate !== null) {
    scheduled.push({
      descricao: "ESTOQUE POR CLIENTES",
      silo: null,
      apelido_id: null,
      reprocessar_desde: clientStockCheckpointDate,
    });
  }
  return scheduled;
}

async function validateRouteSilo(
  client,
  timestamp,
  product,
  silo,
  excludedRouteId = null,
  existingRoute = null,
) {
  const states = await loadSiloStates(client, timestamp, excludedRouteId);
  const eligibleSilos = getEligibleSilos(states, product);
  const keepingExistingAssignment = existingRoute
    && existingRoute.produto === product
    && existingRoute.silo_destino === silo;
  if (!eligibleSilos.includes(silo) && !keepingExistingAssignment) {
    const state = states[silo];
    const reason = !state.conhecido
      ? `Não há histórico suficiente para confirmar que o silo ${silo} está vazio ou contém um produto.`
      : `O silo ${silo} está ocupado com ${state.produto}.`;
    throw new RequestError(409, reason);
  }
}

function getSupervisorDescription(value) {
  const description = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (!DESCRIPTIONS.includes(description)) {
    throw new RequestError(400, "Selecione um tipo de operação válido.");
  }
  return description;
}

async function findSupervisorOperation(client, id, lock = false) {
  const result = await client.query(
    `SELECT
       r.idrotamovim,
       UPPER(BTRIM(r.descricao)) AS descricao,
       to_char(r.data_hora_inicio, 'YYYY-MM-DD"T"HH24:MI') AS data_hora_inicio,
       to_char(r.data_hora_inicio, 'DD/MM/YYYY') AS data_hora_inicio_data,
       to_char(r.data_hora_termino, 'YYYY-MM-DD"T"HH24:MI') AS data_hora_termino,
       r.produto,
       r.silo_origem,
       r.silo_destino,
       CASE
         WHEN UPPER(BTRIM(r.descricao)) = 'TRANSFERENCIA DE PROPRIEDADE' THEN ABS(r.qtde)
         ELSE r.qtde
       END AS qtde,
       r.retencao_tecnica,
       r.apelido_id,
       CASE
         WHEN UPPER(BTRIM(r.descricao)) = 'TRANSFERENCIA DE PROPRIEDADE'
           THEN CASE WHEN r.qtde < 0 THEN r.apelido_id ELSE paired.apelido_id END
         ELSE r.apelido_id
       END AS apelido_id_origem,
       CASE
         WHEN UPPER(BTRIM(r.descricao)) = 'TRANSFERENCIA DE PROPRIEDADE'
           THEN CASE WHEN r.qtde > 0 THEN r.apelido_id ELSE paired.apelido_id END
         ELSE NULL
       END AS apelido_id_destino,
       CASE
         WHEN UPPER(BTRIM(r.descricao)) = 'TRANSFERENCIA DE PROPRIEDADE'
           THEN CASE WHEN r.qtde < 0 THEN r.idrotamovim ELSE paired.idrotamovim END
         ELSE r.idrotamovim
       END AS idrotamovim_origem,
       CASE
         WHEN UPPER(BTRIM(r.descricao)) = 'TRANSFERENCIA DE PROPRIEDADE'
           THEN CASE WHEN r.qtde > 0 THEN r.idrotamovim ELSE paired.idrotamovim END
         ELSE r.idrotamovim
       END AS idrotamovim_destino
     FROM public.rotamovim r
     LEFT JOIN LATERAL (
       SELECT counterpart.idrotamovim, counterpart.apelido_id
       FROM public.rotamovim counterpart
       WHERE UPPER(BTRIM(counterpart.descricao)) = 'TRANSFERENCIA DE PROPRIEDADE'
         AND counterpart.data_hora_inicio = r.data_hora_inicio
         AND counterpart.produto = r.produto
         AND counterpart.qtde = -r.qtde
         AND counterpart.apelido_id <> r.apelido_id
       ORDER BY ABS(counterpart.idrotamovim - r.idrotamovim), counterpart.idrotamovim
       LIMIT 1
     ) paired ON UPPER(BTRIM(r.descricao)) = 'TRANSFERENCIA DE PROPRIEDADE'
     WHERE r.idrotamovim = $1
       AND UPPER(BTRIM(r.descricao)) = ANY($2::text[])
     ${lock ? "FOR UPDATE OF r" : ""}`,
    [id, DESCRIPTIONS],
  );
  return result.rows[0] || null;
}

async function validateSupervisorTransfer(client, route, excludedId = null, existing = null) {
  const states = await loadSiloStates(client, route.data_hora_inicio, excludedId);
  const originState = states[route.silo_origem];
  const sameOriginalTransfer = existing
    && existing.descricao === "TRANSILAGEM"
    && existing.data_hora_inicio === route.data_hora_inicio.replace(" ", "T").slice(0, 16)
    && existing.produto === route.produto
    && existing.silo_origem === route.silo_origem
    && existing.silo_destino === route.silo_destino;

  const validOrigin = originState.situacao === "ocupado"
    && originState.produto === route.produto;
  const validDestination = getEligibleSilos(states, route.produto)
    .includes(route.silo_destino);
  if ((!validOrigin || !validDestination) && !sameOriginalTransfer) {
    throw new RequestError(
      409,
      !validOrigin
        ? `O silo de origem ${route.silo_origem} não está registrado com ${route.produto} neste horário.`
        : `O silo de destino ${route.silo_destino} não está vazio nem contém ${route.produto}.`,
    );
  }
}

async function validateSupervisorAlias(client, aliasId) {
  if (aliasId === null) {
    return;
  }
  const result = await client.query(
    "SELECT 1 FROM public.apelidos WHERE id = $1",
    [aliasId],
  );
  if (result.rowCount !== 1) {
    throw new RequestError(400, "O apelido selecionado não existe na tabela apelidos.");
  }
}

function supervisorRouteMatches(existing, route) {
  const start = route.data_hora_inicio.replace(" ", "T").slice(0, 16);
  const end = route.data_hora_termino
    ? route.data_hora_termino.replace(" ", "T").slice(0, 16)
    : null;
  return existing.data_hora_inicio === start
    && existing.data_hora_termino === end
    && existing.produto === route.produto
    && existing.silo_origem === route.silo_origem
    && existing.silo_destino === route.silo_destino
    && existing.qtde === route.qtde
    && existing.retencao_tecnica === route.retencao_tecnica
    && (
      route.descricao === "TRANSFERENCIA DE PROPRIEDADE"
      || existing.apelido_id === route.apelido_id
    )
    && existing.apelido_id_origem === route.apelido_id_origem
    && (
      route.descricao !== "TRANSFERENCIA DE PROPRIEDADE"
      || (
        existing.apelido_id_origem === route.apelido_id_origem
        && existing.apelido_id_destino === route.apelido_id_destino
      )
    );
}

app.get("/", (request, response) => {
  response.sendFile(path.join(localDirectory, "rota-descarga-silo.html"));
});

app.get("/supervisor", (request, response) => {
  response.sendFile(path.join(localDirectory, "supervisor.html"));
});

app.use("/assets", express.static(path.join(localDirectory, "assets")));
app.use("/supervisor/assets", express.static(path.join(localDirectory, "assets")));

app.get("/api/rotas", async (request, response, next) => {
  try {
    const result = await pool.query(
      `SELECT
         idrotamovim,
         to_char(data_hora_inicio, 'YYYY-MM-DD"T"HH24:MI') AS data_hora_inicio,
         produto,
         silo_destino
       FROM public.rotamovim
       WHERE UPPER(BTRIM(descricao)) = 'DESCARGA'
       ORDER BY data_hora_inicio DESC NULLS LAST, idrotamovim DESC`,
    );
    return response.json({ rotas: result.rows });
  } catch (error) {
    return next(error);
  }
});

app.get("/api/perc-embarques", async (request, response, next) => {
  let silos;
  try {
    silos = parsePercEmbarquesSilos(request.query.silos);
  } catch (error) {
    return next(new RequestError(400, error.message));
  }

  try {
    const result = await pool.query(
      `SELECT
         p.id_perc,
         to_char(p.dataembarque, 'YYYY-MM-DD"T"HH24:MI') AS dataembarque,
         p.silos,
         p.percentual
       FROM public.perc_embarques p
       WHERE p.silos = $1
       ORDER BY p.dataembarque DESC, p.id_perc DESC`,
      [silos],
    );
    return response.json({ registros: result.rows });
  } catch (error) {
    return next(error);
  }
});

app.post("/api/perc-embarques", async (request, response, next) => {
  let entry;
  try {
    entry = parsePercEmbarquesInput(request.body);
  } catch (error) {
    return next(new RequestError(400, error.message));
  }

  const client = await pool.connect().catch(next);
  if (!client) {
    return;
  }

  let transactionStarted = false;
  try {
    await client.query("BEGIN");
    transactionStarted = true;
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext('agtl_perc_embarques'), 0)",
    );
    const result = await client.query(
      `INSERT INTO public.perc_embarques (dataembarque, silos, percentual)
       VALUES ($1::timestamp, $2, $3::numeric(10,7)[])
       RETURNING id_perc,
         to_char(dataembarque, 'YYYY-MM-DD"T"HH24:MI') AS dataembarque`,
      [entry.dataembarque, entry.silos, entry.percentual],
    );
    const reprocessarDesde = await scheduleStockReprocessing(client, {
      descricao: "RELATÓRIO EMBARQUE",
      silo: null,
      apelido_id: null,
      reprocessar_desde: entry.dataembarque.slice(0, 10),
    });
    await client.query("COMMIT");
    transactionStarted = false;
    return response.status(201).json({
      id_perc: result.rows[0].id_perc,
      dataembarque: result.rows[0].dataembarque,
      silos: entry.silos,
      percentual: entry.percentual,
      reprocessar_desde: reprocessarDesde,
    });
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Falha ao reverter a transação de inclusão dos percentuais:", rollbackError);
      }
    }
    return next(error);
  } finally {
    client.release();
  }
});

app.put("/api/perc-embarques/:id", async (request, response, next) => {
  let id;
  let entry;
  try {
    id = getPercentageId(request.params.id);
    entry = parsePercEmbarquesInput(request.body);
  } catch (error) {
    return next(error instanceof RequestError ? error : new RequestError(400, error.message));
  }

  const client = await pool.connect().catch(next);
  if (!client) {
    return;
  }

  let transactionStarted = false;
  try {
    await client.query("BEGIN");
    transactionStarted = true;
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext('agtl_perc_embarques'), 0)",
    );
    const existing = await client.query(
      `SELECT dataembarque::date::text AS data_operacional
       FROM public.perc_embarques
       WHERE id_perc = $1
       FOR UPDATE`,
      [id],
    );
    if (existing.rowCount !== 1) {
      throw new RequestError(404, "O registro de percentuais não foi encontrado.");
    }

    await client.query(
      `UPDATE public.perc_embarques
       SET dataembarque = $2::timestamp,
           silos = $3,
           percentual = $4::numeric(10,7)[]
       WHERE id_perc = $1`,
      [id, entry.dataembarque, entry.silos, entry.percentual],
    );
    const dataAfetada = getEarlierPercEmbarquesDate(
      existing.rows[0].data_operacional,
      entry.dataembarque.slice(0, 10),
    );
    const reprocessarDesde = await scheduleStockReprocessing(client, {
      descricao: "RELATÓRIO EMBARQUE",
      silo: null,
      apelido_id: null,
      reprocessar_desde: dataAfetada,
    });
    await client.query("COMMIT");
    transactionStarted = false;
    return response.json({
      id_perc: id,
      dataembarque: entry.dataembarque.replace(" ", "T").slice(0, 16),
      silos: entry.silos,
      percentual: entry.percentual,
      reprocessar_desde: reprocessarDesde,
    });
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Falha ao reverter a transação de alteração dos percentuais:", rollbackError);
      }
    }
    return next(error);
  } finally {
    client.release();
  }
});

app.get("/api/supervisor/apelidos", async (request, response, next) => {
  try {
    const result = await pool.query(
      "SELECT id, apelido FROM public.apelidos ORDER BY apelido, id",
    );
    return response.json({ apelidos: result.rows });
  } catch (error) {
    return next(error);
  }
});

app.get("/api/supervisor/rotas", async (request, response, next) => {
  let description;
  try {
    description = getSupervisorDescription(request.query.descricao);
  } catch (error) {
    return next(error);
  }

  try {
    const result = await pool.query(
      `SELECT
         r.idrotamovim,
         UPPER(BTRIM(r.descricao)) AS descricao,
         to_char(r.data_hora_inicio, 'YYYY-MM-DD"T"HH24:MI') AS data_hora_inicio,
         to_char(r.data_hora_inicio, 'DD/MM/YYYY') AS data_hora_inicio_data,
         to_char(r.data_hora_termino, 'YYYY-MM-DD"T"HH24:MI') AS data_hora_termino,
         r.produto,
         r.silo_origem,
         r.silo_destino,
         CASE
           WHEN UPPER(BTRIM(r.descricao)) = 'TRANSFERENCIA DE PROPRIEDADE'
             THEN ABS(r.qtde)
           ELSE r.qtde
         END AS qtde,
         r.retencao_tecnica,
         r.apelido_id,
         CASE
           WHEN UPPER(BTRIM(r.descricao)) = 'TRANSFERENCIA DE PROPRIEDADE'
             THEN CASE WHEN r.qtde < 0 THEN r.apelido_id ELSE paired.apelido_id END
           ELSE r.apelido_id
         END AS apelido_id_origem,
         CASE
           WHEN UPPER(BTRIM(r.descricao)) = 'TRANSFERENCIA DE PROPRIEDADE'
             THEN CASE WHEN r.qtde > 0 THEN r.apelido_id ELSE paired.apelido_id END
           ELSE NULL
         END AS apelido_id_destino,
         CASE
           WHEN UPPER(BTRIM(r.descricao)) = 'TRANSFERENCIA DE PROPRIEDADE'
             THEN CASE WHEN r.qtde < 0 THEN r.idrotamovim ELSE paired.idrotamovim END
           ELSE r.idrotamovim
         END AS idrotamovim_origem,
         CASE
           WHEN UPPER(BTRIM(r.descricao)) = 'TRANSFERENCIA DE PROPRIEDADE'
             THEN CASE WHEN r.qtde > 0 THEN r.idrotamovim ELSE paired.idrotamovim END
           ELSE r.idrotamovim
         END AS idrotamovim_destino,
         a.apelido AS apelido,
         a.apelido AS apelido_origem,
         destino.apelido AS apelido_destino
       FROM public.rotamovim r
       LEFT JOIN LATERAL (
         SELECT counterpart.idrotamovim, counterpart.apelido_id
         FROM public.rotamovim counterpart
         WHERE UPPER(BTRIM(counterpart.descricao)) = 'TRANSFERENCIA DE PROPRIEDADE'
           AND counterpart.data_hora_inicio = r.data_hora_inicio
           AND counterpart.produto = r.produto
           AND counterpart.qtde = -r.qtde
           AND counterpart.apelido_id <> r.apelido_id
         ORDER BY ABS(counterpart.idrotamovim - r.idrotamovim), counterpart.idrotamovim
         LIMIT 1
       ) paired ON UPPER(BTRIM(r.descricao)) = 'TRANSFERENCIA DE PROPRIEDADE'
       LEFT JOIN public.apelidos a ON a.id = CASE
         WHEN UPPER(BTRIM(r.descricao)) = 'TRANSFERENCIA DE PROPRIEDADE'
           THEN CASE WHEN r.qtde < 0 THEN r.apelido_id ELSE paired.apelido_id END
         ELSE r.apelido_id
       END
       LEFT JOIN public.apelidos destino ON destino.id = CASE
         WHEN UPPER(BTRIM(r.descricao)) = 'TRANSFERENCIA DE PROPRIEDADE'
           THEN CASE WHEN r.qtde > 0 THEN r.apelido_id ELSE paired.apelido_id END
         ELSE NULL
       END
       WHERE UPPER(BTRIM(r.descricao)) = $1
         AND (
           UPPER(BTRIM(r.descricao)) <> 'TRANSFERENCIA DE PROPRIEDADE'
           OR r.qtde > 0
         )
       ORDER BY r.data_hora_inicio DESC NULLS LAST, r.idrotamovim DESC`,
      [description],
    );
    return response.json({ rotas: result.rows });
  } catch (error) {
    return next(error);
  }
});

app.get("/api/silos", async (request, response, next) => {
  let timestamp;
  let excludedRouteId = null;
  try {
    timestamp = getTimestampFromRequest(request);
    if (request.query.exclude_id) {
      excludedRouteId = getRouteId(request.query.exclude_id);
    }
  } catch (error) {
    return next(error);
  }

  try {
    const client = await pool.connect();
    try {
      const states = await loadSiloStates(client, timestamp, excludedRouteId);
      return response.json({
        silos: SILOS.map((silo) => ({
          silo,
          conhecido: states[silo].conhecido,
          situacao: states[silo].situacao,
          produto: states[silo].produto,
          esvaziadoPor: states[silo].esvaziadoPor,
        })),
      });
    } finally {
      client.release();
    }
  } catch (error) {
    return next(error);
  }
});

app.post("/api/supervisor/rotas", async (request, response, next) => {
  let route;
  try {
    route = parseSupervisorInput(request.body);
  } catch (error) {
    return next(new RequestError(400, error.message));
  }

  const client = await pool.connect().catch(next);
  if (!client) {
    return;
  }

  let transactionStarted = false;
  try {
    await client.query("BEGIN");
    transactionStarted = true;
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext('agtl_rotamovim'), 0)",
    );
    await validateSupervisorAlias(client, route.apelido_id);
    await validateSupervisorAlias(client, route.apelido_id_origem);
    await validateSupervisorAlias(client, route.apelido_id_destino);
    if (route.descricao === "TRANSILAGEM") {
      await validateSupervisorTransfer(client, route);
    }

    let inserted;
    if (route.descricao === "TRANSFERENCIA DE PROPRIEDADE") {
      inserted = await client.query(
        `INSERT INTO public.rotamovim (
           data_hora_inicio, descricao, produto, qtde, apelido_id
         )
         VALUES
           ($1::timestamp, $2, $3, -$4, $5),
           ($1::timestamp, $2, $3, $4, $6)
         RETURNING idrotamovim, qtde`,
        [
          route.data_hora_inicio,
          route.descricao,
          route.produto,
          route.qtde,
          route.apelido_id_origem,
          route.apelido_id_destino,
        ],
      );
    } else {
      inserted = await client.query(
        `INSERT INTO public.rotamovim (
           data_hora_inicio, data_hora_termino, descricao, produto,
           silo_origem, silo_destino, qtde, retencao_tecnica, apelido_id
         )
         VALUES ($1::timestamp, $2::timestamp, $3, $4, $5, $6, $7, $8, $9)
         RETURNING idrotamovim`,
        [
          route.data_hora_inicio,
          route.data_hora_termino,
          route.descricao,
          route.produto,
          route.silo_origem,
          route.silo_destino,
          route.qtde,
          route.retencao_tecnica,
          route.apelido_id,
        ],
      );
    }
    const reprocessar = await scheduleSupervisorReprocessing(client, route);
    const operationId = route.descricao === "TRANSFERENCIA DE PROPRIEDADE"
      ? inserted.rows.find((row) => row.qtde > 0)?.idrotamovim
      : inserted.rows[0].idrotamovim;
    if (!operationId) {
      throw new Error("Não foi possível identificar a transferência de propriedade gravada.");
    }
    await client.query("COMMIT");
    transactionStarted = false;
    if (
      route.descricao === "SALDO CLIENTE"
      || route.descricao === "TRANSFERENCIA DE PROPRIEDADE"
    ) {
      triggerClientStockRecalculation();
    } else {
      triggerSiloStockRecalculation();
    }
    return response.status(201).json({
      idrotamovim: operationId,
      reprocessar,
    });
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Falha ao reverter a transação de inclusão do Supervisor:", rollbackError);
      }
    }
    return next(error);
  } finally {
    client.release();
  }
});

app.put("/api/supervisor/rotas/:id", async (request, response, next) => {
  let id;
  let route;
  try {
    id = getRouteId(request.params.id);
    route = parseSupervisorInput(request.body);
  } catch (error) {
    return next(new RequestError(400, error.message));
  }

  const client = await pool.connect().catch(next);
  if (!client) {
    return;
  }

  let transactionStarted = false;
  try {
    await client.query("BEGIN");
    transactionStarted = true;
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext('agtl_rotamovim'), 0)",
    );
    const existing = await findSupervisorOperation(client, id, true);
    if (!existing) {
      throw new RequestError(404, "A operação do Supervisor não foi encontrada.");
    }
    if (existing.descricao !== route.descricao) {
      throw new RequestError(409, "O tipo da operação não pode ser alterado.");
    }
    if (supervisorRouteMatches(existing, route)) {
      throw new RequestError(400, "Nenhuma alteração foi informada.");
    }
    await validateSupervisorAlias(client, route.apelido_id);
    await validateSupervisorAlias(client, route.apelido_id_origem);
    await validateSupervisorAlias(client, route.apelido_id_destino);
    if (route.descricao === "TRANSILAGEM") {
      await validateSupervisorTransfer(client, route, id, existing);
    }

    if (route.descricao === "TRANSFERENCIA DE PROPRIEDADE") {
      if (!existing.idrotamovim_origem || !existing.idrotamovim_destino) {
        throw new RequestError(409, "A transferência não possui os dois lançamentos de clientes.");
      }
      for (const entry of [
        {
          id: existing.idrotamovim_origem,
          aliasId: route.apelido_id_origem,
          quantity: -route.qtde,
        },
        {
          id: existing.idrotamovim_destino,
          aliasId: route.apelido_id_destino,
          quantity: route.qtde,
        },
      ]) {
        await client.query(
          `UPDATE public.rotamovim
           SET data_hora_inicio = $2::timestamp,
               produto = $3,
               qtde = $4,
               apelido_id = $5
           WHERE idrotamovim = $1
             AND UPPER(BTRIM(descricao)) = $6`,
          [
            entry.id,
            route.data_hora_inicio,
            route.produto,
            entry.quantity,
            entry.aliasId,
            route.descricao,
          ],
        );
      }
    } else {
      await client.query(
        `UPDATE public.rotamovim
         SET data_hora_inicio = $2::timestamp,
             data_hora_termino = $3::timestamp,
             produto = $4,
             silo_origem = $5,
             silo_destino = $6,
             qtde = $7,
             retencao_tecnica = $8,
             apelido_id = $9
         WHERE idrotamovim = $1
           AND UPPER(BTRIM(descricao)) = $10`,
        [
          id,
          route.data_hora_inicio,
          route.data_hora_termino,
          route.produto,
          route.silo_origem,
          route.silo_destino,
          route.qtde,
          route.retencao_tecnica,
          route.apelido_id,
          route.descricao,
        ],
      );
    }
    const reprocessar = await scheduleSupervisorReprocessing(client, existing, route);
    await client.query("COMMIT");
    transactionStarted = false;
    if (
      route.descricao === "SALDO CLIENTE"
      || route.descricao === "TRANSFERENCIA DE PROPRIEDADE"
    ) {
      triggerClientStockRecalculation();
    } else {
      triggerSiloStockRecalculation();
    }
    return response.json({ idrotamovim: id, reprocessar });
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Falha ao reverter a transação de alteração do Supervisor:", rollbackError);
      }
    }
    return next(error);
  } finally {
    client.release();
  }
});

app.delete("/api/supervisor/rotas/:id", async (request, response, next) => {
  let id;
  try {
    id = getRouteId(request.params.id);
  } catch (error) {
    return next(error);
  }

  const client = await pool.connect().catch(next);
  if (!client) {
    return;
  }

  let transactionStarted = false;
  try {
    await client.query("BEGIN");
    transactionStarted = true;
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext('agtl_rotamovim'), 0)",
    );
    const existing = await findSupervisorOperation(client, id, true);
    if (!existing) {
      throw new RequestError(404, "A operação do Supervisor não foi encontrada.");
    }
    const operationIds = existing.descricao === "TRANSFERENCIA DE PROPRIEDADE"
      ? [...new Set([existing.idrotamovim_origem, existing.idrotamovim_destino].filter(Boolean))]
      : [id];
    await client.query(
      `DELETE FROM public.rotamovim
       WHERE idrotamovim = ANY($1::integer[])
         AND UPPER(BTRIM(descricao)) = ANY($2::text[])`,
      [operationIds, DESCRIPTIONS],
    );
    const reprocessar = await scheduleSupervisorReprocessing(client, existing);
    await client.query("COMMIT");
    transactionStarted = false;
    if (
      existing.descricao === "SALDO CLIENTE"
      || existing.descricao === "TRANSFERENCIA DE PROPRIEDADE"
    ) {
      triggerClientStockRecalculation();
    } else {
      triggerSiloStockRecalculation();
    }
    return response.json({ idrotamovim: id, reprocessar });
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Falha ao reverter a transação de exclusão do Supervisor:", rollbackError);
      }
    }
    return next(error);
  } finally {
    client.release();
  }
});

app.post("/api/rotas", async (request, response, next) => {
  let routeInput;
  try {
    routeInput = getRouteInput(request.body);
  } catch (error) {
    return next(error);
  }

  const client = await pool.connect().catch(next);
  if (!client) {
    return;
  }

  let transactionStarted = false;
  try {
    await client.query("BEGIN");
    transactionStarted = true;
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext('agtl_rotamovim'), 0)",
    );

    await validateRouteSilo(
      client,
      routeInput.timestamp,
      routeInput.product,
      routeInput.silo,
    );

    const inserted = await client.query(
      `INSERT INTO public.rotamovim (
         data_hora_inicio, descricao, produto, silo_destino
       )
       VALUES ($1::timestamp, 'DESCARGA', $2, $3)
       RETURNING idrotamovim`,
      [routeInput.timestamp, routeInput.product, routeInput.silo],
    );
    const startDate = routeInput.timestamp.slice(0, 10);
    const checkpointDate = await scheduleStockReprocessing(client, {
      descricao: "DESCARGA",
      silo: routeInput.silo,
      apelido_id: null,
      reprocessar_desde: startDate,
    });
    await scheduleSiloStockReprocessing(client, startDate);

    await client.query("COMMIT");
    transactionStarted = false;
    triggerSiloStockRecalculation();
    return response.status(201).json({
      idrotamovim: inserted.rows[0].idrotamovim,
      data_hora_inicio: routeInput.inputDateTime,
      descricao: "DESCARGA",
      produto: routeInput.product,
      silo_destino: routeInput.silo,
      reprocessar_desde: checkpointDate,
    });
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Falha ao reverter a transação de inclusão da rota:", rollbackError);
      }
    }
    return next(error);
  } finally {
    client.release();
  }
});

app.put("/api/rotas/:id", async (request, response, next) => {
  let id;
  let routeInput;
  try {
    id = getRouteId(request.params.id);
    routeInput = getRouteInput(request.body);
  } catch (error) {
    return next(error);
  }

  const client = await pool.connect().catch(next);
  if (!client) {
    return;
  }

  let transactionStarted = false;
  try {
    await client.query("BEGIN");
    transactionStarted = true;
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext('agtl_rotamovim'), 0)",
    );

    const existingRoute = await findDescarga(client, id, true);
    if (!existingRoute) {
      throw new RequestError(404, "A descarga selecionada não foi encontrada.");
    }
    if (
      existingRoute.data_hora_inicio === routeInput.inputDateTime
      && existingRoute.produto === routeInput.product
      && existingRoute.silo_destino === routeInput.silo
    ) {
      throw new RequestError(400, "Nenhuma alteração foi informada.");
    }
    if (!existingRoute.data_operacional || !SILOS.includes(existingRoute.silo_destino)) {
      throw new RequestError(409, "A descarga selecionada não tem data ou silo válidos para reprocessar.");
    }

    await validateRouteSilo(
      client,
      routeInput.timestamp,
      routeInput.product,
      routeInput.silo,
      id,
      existingRoute,
    );
    await client.query(
      `UPDATE public.rotamovim
       SET data_hora_inicio = $2::timestamp,
           produto = $3,
           silo_destino = $4
       WHERE idrotamovim = $1
         AND UPPER(BTRIM(descricao)) = 'DESCARGA'`,
      [id, routeInput.timestamp, routeInput.product, routeInput.silo],
    );

    const oldCheckpoint = await scheduleStockReprocessing(client, {
      descricao: "DESCARGA",
      silo: existingRoute.silo_destino,
      apelido_id: null,
      reprocessar_desde: existingRoute.data_operacional,
    });
    const newCheckpoint = await scheduleStockReprocessing(client, {
      descricao: "DESCARGA",
      silo: routeInput.silo,
      apelido_id: null,
      reprocessar_desde: routeInput.timestamp.slice(0, 10),
    });
    await scheduleSiloStockReprocessing(client, existingRoute.data_operacional);
    await scheduleSiloStockReprocessing(client, routeInput.timestamp.slice(0, 10));
    await client.query("COMMIT");
    transactionStarted = false;
    triggerSiloStockRecalculation();
    const reprocessing = new Map([
      [existingRoute.silo_destino, oldCheckpoint],
      [routeInput.silo, newCheckpoint],
    ]);
    return response.json({
      idrotamovim: id,
      data_hora_inicio: routeInput.inputDateTime,
      produto: routeInput.product,
      silo_destino: routeInput.silo,
      reprocessar: Array.from(reprocessing, ([affectedSilo, checkpoint]) => ({
        silo: affectedSilo,
        reprocessar_desde: checkpoint,
      })),
    });
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Falha ao reverter a transação de alteração da rota:", rollbackError);
      }
    }
    return next(error);
  } finally {
    client.release();
  }
});

app.delete("/api/rotas/:id", async (request, response, next) => {
  let id;
  try {
    id = getRouteId(request.params.id);
  } catch (error) {
    return next(error);
  }

  const client = await pool.connect().catch(next);
  if (!client) {
    return;
  }

  let transactionStarted = false;
  try {
    await client.query("BEGIN");
    transactionStarted = true;
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext('agtl_rotamovim'), 0)",
    );

    const route = await findDescarga(client, id, true);
    if (!route) {
      throw new RequestError(404, "A descarga selecionada não foi encontrada.");
    }
    if (!route.data_operacional || !SILOS.includes(route.silo_destino)) {
      throw new RequestError(409, "A descarga selecionada não tem data ou silo válidos para reprocessar.");
    }

    await client.query(
      `DELETE FROM public.rotamovim
       WHERE idrotamovim = $1
         AND UPPER(BTRIM(descricao)) = 'DESCARGA'`,
      [id],
    );
    const checkpointDate = await scheduleStockReprocessing(client, {
      descricao: "DESCARGA",
      silo: route.silo_destino,
      apelido_id: null,
      reprocessar_desde: route.data_operacional,
    });
    await scheduleSiloStockReprocessing(client, route.data_operacional);
    await client.query("COMMIT");
    transactionStarted = false;
    triggerSiloStockRecalculation();
    return response.json({
      idrotamovim: id,
      silo_destino: route.silo_destino,
      reprocessar_desde: checkpointDate,
    });
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Falha ao reverter a transação de exclusão da rota:", rollbackError);
      }
    }
    return next(error);
  } finally {
    client.release();
  }
});

app.use((error, request, response, next) => {
  if (response.headersSent) {
    return next(error);
  }
  if (error.type === "entity.parse.failed") {
    return response.status(400).json({ erro: "O conteúdo enviado não é um JSON válido." });
  }
  if (error instanceof RequestError) {
    return response.status(error.status).json({ erro: error.message });
  }
  console.error("Falha na aplicação local de rota por silo:", error);
  const databaseDiagnostic = error.code
    ? `PostgreSQL ${error.code}: ${error.message}`
    : error.message;
  const action = request.path === "/api/supervisor/apelidos"
    ? "carregar os apelidos"
    : request.path === "/api/supervisor/rotas"
      ? request.method === "GET" ? "carregar as operações" : "salvar a operação"
      : request.path === "/api/perc-embarques"
        ? request.method === "GET"
          ? "carregar o histórico de percentuais"
          : "salvar os percentuais de embarque"
        : request.path.startsWith("/api/perc-embarques/")
          ? "alterar os percentuais de embarque"
          : request.path.startsWith("/api/supervisor/rotas/")
            ? request.method === "DELETE" ? "excluir a operação" : "alterar a operação"
            : request.method === "GET" && request.path === "/api/rotas"
              ? "carregar a lista de descargas"
              : request.method === "DELETE"
                ? "excluir a rota"
                : request.method === "PUT"
                  ? "alterar a rota"
                  : request.path === "/api/silos"
                    ? "consultar os silos"
                    : "salvar a rota";
  return response.status(500).json({
    erro: `Não foi possível ${action}. ${databaseDiagnostic}`,
  });
});

app.listen(port, host, () => {
  const addresses = Object.values(os.networkInterfaces())
    .flatMap((networkInterface) => networkInterface || [])
    .filter((entry) =>
      (entry.family === "IPv4" || entry.family === 4)
      && !entry.internal,
    )
    .map((entry) => entry.address);
  const urls = host === "0.0.0.0"
    ? [...new Set(["127.0.0.1", ...addresses])].map((address) => `http://${address}:${port}`)
    : [`http://${host}:${port}`];
  console.info(`Rota Descarga por Silo disponível em ${urls.join(", ")}.`);
});

process.on("SIGINT", () => {
  void pool.end().finally(() => process.exit(0));
});

process.on("SIGTERM", () => {
  void pool.end().finally(() => process.exit(0));
});
