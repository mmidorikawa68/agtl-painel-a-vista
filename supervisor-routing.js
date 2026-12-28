const {
  isValidLocalDateTime,
  PRODUCTS,
  SILOS,
  toPostgresTimestamp,
} = require("./silo-routing");

const DESCRIPTIONS = [
  "CLEAN UP",
  "TRANSILAGEM",
  "TRANSFERENCIA",
  "SALDO CLIENTE",
  "TRANSFERENCIA DE PROPRIEDADE",
  "QUEBRA",
  "VARREDURA",
];
const DATE_ONLY_DESCRIPTIONS = new Set(["SALDO CLIENTE", "QUEBRA", "VARREDURA"]);
const FIELDS_BY_DESCRIPTION = {
  "CLEAN UP": new Set([
    "data_hora_inicio",
    "data_hora_termino",
    "produto",
    "silo_origem",
  ]),
  TRANSILAGEM: new Set([
    "data_hora_inicio",
    "produto",
    "silo_origem",
    "silo_destino",
    "qtde",
  ]),
  TRANSFERENCIA: new Set([
    "data_hora_inicio",
    "produto",
    "silo_origem",
    "silo_destino",
    "qtde",
  ]),
  "SALDO CLIENTE": new Set([
    "data_hora_inicio",
    "produto",
    "qtde",
    "retencao_tecnica",
    "apelido_id",
  ]),
  "TRANSFERENCIA DE PROPRIEDADE": new Set([
    "data_hora_inicio",
    "produto",
    "qtde",
    "apelido_id_origem",
    "apelido_id_destino",
  ]),
  QUEBRA: new Set(["data_hora_inicio", "produto", "silo_origem", "qtde"]),
  VARREDURA: new Set(["data_hora_inicio", "produto", "silo_origem", "qtde"]),
};
const OPERATIONAL_FIELDS = [
  "data_hora_termino",
  "silo_origem",
  "silo_destino",
  "qtde",
  "retencao_tecnica",
  "apelido_id",
  "apelido_id_origem",
  "apelido_id_destino",
];

function parseDateOnly(value) {
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value || "");
  if (!match) {
    throw new Error("Informe a data no formato dd/mm/aaaa.");
  }
  const [, day, month, year] = match;
  const isoDate = `${year}-${month}-${day}`;
  if (!isValidLocalDateTime(`${isoDate}T00:00`)) {
    throw new Error("Informe uma data válida no formato dd/mm/aaaa.");
  }
  return `${isoDate} 00:00:00`;
}

function parseInteger(value, field, { required = true, min = 0, max = 2147483647 } = {}) {
  const normalized = typeof value === "string" ? value.trim() : value;
  if (normalized === undefined || normalized === null || normalized === "") {
    if (!required) {
      return null;
    }
    throw new Error(`O campo ${field} é obrigatório.`);
  }
  const parsed = typeof normalized === "number" ? normalized : Number(normalized);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`O campo ${field} deve ser um inteiro entre ${min} e ${max}.`);
  }
  return parsed;
}

function parseSupervisorInput(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Informe os dados da operação.");
  }
  const descricao = typeof body.descricao === "string" ? body.descricao.trim().toUpperCase() : "";
  if (!DESCRIPTIONS.includes(descricao)) {
    throw new Error("Selecione um tipo de operação válido.");
  }

  const allowedFields = FIELDS_BY_DESCRIPTION[descricao];
  for (const field of OPERATIONAL_FIELDS) {
    const value = body[field];
    if (!allowedFields.has(field) && value !== undefined && value !== null && value !== "") {
      throw new Error(`O campo ${field} não se aplica à operação ${descricao}.`);
    }
  }

  if (typeof body.produto !== "string" || !PRODUCTS.includes(body.produto.trim().toUpperCase())) {
    throw new Error("Selecione SOJA, MILHO ou SORGO.");
  }
  const produto = body.produto.trim().toUpperCase();
  let data_hora_inicio;
  if (DATE_ONLY_DESCRIPTIONS.has(descricao)) {
    data_hora_inicio = parseDateOnly(body.data_hora_inicio);
  } else {
    data_hora_inicio = toPostgresTimestamp(body.data_hora_inicio);
  }

  let data_hora_termino = null;
  if (descricao === "CLEAN UP") {
    data_hora_termino = toPostgresTimestamp(body.data_hora_termino);
    if (data_hora_termino < data_hora_inicio) {
      throw new Error("A data/hora de término não pode ser anterior ao início.");
    }
  }

  let silo_origem = null;
  if (allowedFields.has("silo_origem")) {
    const inputSilo = typeof body.silo_origem === "string"
      ? body.silo_origem.trim().toUpperCase()
      : body.silo_origem === undefined || body.silo_origem === null
        ? ""
        : null;
    if (descricao === "TRANSFERENCIA" && inputSilo === "") {
      silo_origem = null;
    } else if (SILOS.includes(inputSilo)) {
      silo_origem = inputSilo;
    } else {
      throw new Error("Selecione o silo de origem A, B ou C.");
    }
  }

  let silo_destino = null;
  if (descricao === "TRANSILAGEM" || descricao === "TRANSFERENCIA") {
    const inputSilo = typeof body.silo_destino === "string"
      ? body.silo_destino.trim().toUpperCase()
      : body.silo_destino === undefined || body.silo_destino === null
        ? ""
        : null;
    if (descricao === "TRANSFERENCIA" && inputSilo === "") {
      silo_destino = null;
    } else if (SILOS.includes(inputSilo)) {
      silo_destino = inputSilo;
    } else {
      throw new Error("Selecione o silo de destino A, B ou C.");
    }
    if (descricao === "TRANSILAGEM" && silo_origem === silo_destino) {
      throw new Error("Os silos de origem e destino devem ser diferentes.");
    }
    if (descricao === "TRANSFERENCIA" && !silo_origem && !silo_destino) {
      throw new Error("Informe o silo de origem, o silo de destino ou ambos.");
    }
    if (descricao === "TRANSFERENCIA" && silo_origem === silo_destino) {
      throw new Error("Os silos de origem e destino devem ser diferentes.");
    }
  }

  let qtde = null;
  if (descricao === "TRANSILAGEM") {
    qtde = parseInteger(body.qtde, "qtde", { required: false, min: 1 });
  } else if (descricao === "TRANSFERENCIA") {
    qtde = parseInteger(body.qtde, "qtde", { min: 1 });
  } else if (descricao === "SALDO CLIENTE") {
    qtde = parseInteger(body.qtde, "qtde", { min: 0 });
  } else if (descricao === "TRANSFERENCIA DE PROPRIEDADE") {
    qtde = parseInteger(body.qtde, "qtde", { min: 1 });
  } else if (descricao === "QUEBRA" || descricao === "VARREDURA") {
    qtde = parseInteger(body.qtde, "qtde", { min: 1 });
  }

  let retencao_tecnica = null;
  let apelido_id = null;
  let apelido_id_origem = null;
  let apelido_id_destino = null;
  if (descricao === "SALDO CLIENTE") {
    retencao_tecnica = parseInteger(body.retencao_tecnica, "retencao_tecnica", { min: 0 });
    apelido_id = parseInteger(body.apelido_id, "apelido_id", { min: 1, max: 32767 });
  } else if (descricao === "TRANSFERENCIA DE PROPRIEDADE") {
    apelido_id_origem = parseInteger(
      body.apelido_id_origem,
      "apelido_id_origem",
      { min: 1, max: 32767 },
    );
    apelido_id_destino = parseInteger(
      body.apelido_id_destino,
      "apelido_id_destino",
      { min: 1, max: 32767 },
    );
    if (apelido_id_origem === apelido_id_destino) {
      throw new Error("Os clientes de origem e destino devem ser diferentes.");
    }
  }

  return {
    descricao,
    data_hora_inicio,
    data_hora_termino,
    produto,
    silo_origem,
    silo_destino,
    qtde,
    retencao_tecnica,
    apelido_id,
    apelido_id_origem,
    apelido_id_destino,
  };
}

function getSupervisorReprocessingTargets(operation) {
  if (!operation || !DESCRIPTIONS.includes(operation.descricao)) {
    throw new Error("Não foi possível definir o reprocessamento para esta operação.");
  }
  const reprocessarDesde = typeof operation.data_hora_inicio === "string"
    ? operation.data_hora_inicio.slice(0, 10)
    : "";
  if (!isValidLocalDateTime(`${reprocessarDesde}T00:00`)) {
    throw new Error(`A operação ${operation.descricao} não tem uma data válida para reprocessar.`);
  }
  if (operation.descricao === "SALDO CLIENTE"
      || operation.descricao === "TRANSFERENCIA DE PROPRIEDADE") {
    const aliases = operation.descricao === "SALDO CLIENTE"
      ? [operation.apelido_id]
      : [operation.apelido_id_origem, operation.apelido_id_destino];
    if (aliases.some((aliasId) => !Number.isInteger(aliasId) || aliasId < 1)
        || new Set(aliases).size !== aliases.length) {
      throw new Error(`A operação ${operation.descricao} não tem clientes válidos para reprocessar.`);
    }
    return [];
  }
  if (operation.descricao === "TRANSFERENCIA") {
    return [];
  }

  const silos = operation.descricao === "TRANSILAGEM"
    ? [operation.silo_origem, operation.silo_destino]
    : [operation.silo_origem];
  if (silos.some((silo) => !SILOS.includes(silo))
      || (operation.descricao === "TRANSILAGEM" && silos[0] === silos[1])) {
    throw new Error(`A operação ${operation.descricao} não tem um silo válido para reprocessar.`);
  }

  return [...new Set(silos)].map((silo) => ({
    descricao: "DESCARGA",
    silo,
    apelido_id: null,
    reprocessar_desde: reprocessarDesde,
  }));
}

module.exports = {
  DATE_ONLY_DESCRIPTIONS,
  DESCRIPTIONS,
  getSupervisorReprocessingTargets,
  parseDateOnly,
  parseSupervisorInput,
};
