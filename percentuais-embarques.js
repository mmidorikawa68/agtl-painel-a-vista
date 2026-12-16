const { toPostgresTimestamp } = require("./silo-routing");

const SILO_CONFIGURATIONS = ["A", "B", "C", "A/B", "A/C", "B/C", "A/B/C"];

function parsePercEmbarquesSilos(value) {
  const silos = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (!SILO_CONFIGURATIONS.includes(silos)) {
    throw new Error("Selecione uma combinação válida de silos.");
  }
  return silos;
}

function getEarlierPercEmbarquesDate(previousDate, nextDate) {
  return previousDate && previousDate < nextDate ? previousDate : nextDate;
}

function parsePercentage(value) {
  const text = typeof value === "number" && Number.isFinite(value)
    ? String(value)
    : typeof value === "string" ? value.trim() : "";
  const match = /^(\d{1,3})(?:\.(\d{1,7}))?$/.exec(text);
  if (!match) {
    throw new Error("Informe cada percentual com até sete casas decimais.");
  }

  const whole = Number(match[1]);
  const fraction = (match[2] || "").padEnd(7, "0");
  const units = whole * 10000000 + Number(fraction);
  if (units > 1000000000) {
    throw new Error("Cada percentual deve estar entre 0,0000000 e 100,0000000.");
  }
  return {
    units,
    value: `${whole}.${fraction}`,
  };
}

function parsePercEmbarquesInput(body) {
  const {
    dataembarque: inputDateTime,
    silos: inputSilos,
    percentual: inputPercentages,
  } = body || {};
  const dataembarque = toPostgresTimestamp(inputDateTime);
  const silos = parsePercEmbarquesSilos(inputSilos);

  const siloCount = silos.split("/").length;
  if (!Array.isArray(inputPercentages) || inputPercentages.length !== siloCount) {
    throw new Error("Informe um percentual para cada silo selecionado.");
  }

  const parsedPercentages = inputPercentages.map(parsePercentage);
  const total = parsedPercentages.reduce((sum, item) => sum + item.units, 0);
  if (total !== 1000000000) {
    throw new Error("A soma dos percentuais deve ser exatamente 100,0000000%.");
  }

  return {
    dataembarque,
    silos,
    percentual: parsedPercentages.map((item) => item.value),
  };
}

module.exports = {
  getEarlierPercEmbarquesDate,
  parsePercEmbarquesInput,
  parsePercEmbarquesSilos,
};
