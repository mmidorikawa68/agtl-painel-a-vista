const SILOS = ["A", "B", "C"];
const PRODUCTS = ["SOJA", "MILHO", "SORGO"];

function isValidLocalDateTime(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value || "");
  if (!match) {
    return false;
  }
  const [, yearText, monthText, dayText, hourText, minuteText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute));
  return year >= 1000
    && check.getUTCFullYear() === year
    && check.getUTCMonth() === month - 1
    && check.getUTCDate() === day
    && check.getUTCHours() === hour
    && check.getUTCMinutes() === minute;
}

function toPostgresTimestamp(localDateTime) {
  if (!isValidLocalDateTime(localDateTime)) {
    throw new Error("Informe uma data e hora válida.");
  }
  return `${localDateTime.replace("T", " ")}:00`;
}

function getSiloStates(events, asOfTimestamp) {
  const states = Object.fromEntries(
    SILOS.map((silo) => [
      silo,
      { conhecido: false, situacao: "desconhecido", produto: null, esvaziadoPor: null },
    ]),
  );
  const cutoff = asOfTimestamp.includes(".") ? asOfTimestamp : `${asOfTimestamp}.000000`;
  const applicableEvents = events
    .map((event) => {
      const description = String(event.descricao || "").trim().toUpperCase();
      if (description === "CLEAN UP") {
        return {
          ...event,
          descricaoNormalizada: description,
          effectiveAt: event.data_hora_termino,
        };
      }
      if (
        description === "DESCARGA"
        || description === "TRANSILAGEM"
        || description === "TRANSFERENCIA"
      ) {
        return {
          ...event,
          descricaoNormalizada: description,
          effectiveAt: event.data_hora_inicio,
        };
      }
      return null;
    })
    .filter((event) => event?.effectiveAt && event.effectiveAt <= cutoff)
    .sort((first, second) =>
      first.effectiveAt.localeCompare(second.effectiveAt)
      || Number(first.idrotamovim) - Number(second.idrotamovim)
    );

  for (const event of applicableEvents) {
    const product = String(event.produto || "").trim().toUpperCase();
    if (event.descricaoNormalizada === "CLEAN UP") {
      const origin = String(event.silo_origem || "").trim().toUpperCase();
      if (!SILOS.includes(origin)) {
        throw new Error(
          `O CLEAN UP ${event.idrotamovim} não tem um silo_origem válido.`,
        );
      }
      states[origin] = {
        conhecido: true,
        situacao: "vazio",
        produto: null,
        esvaziadoPor: "CLEAN UP",
      };
      continue;
    }

    if (!PRODUCTS.includes(product)) {
      throw new Error(
        `A operação ${event.idrotamovim} em rotamovim tem produto inválido: "${event.produto}".`,
      );
    }

    if (event.descricaoNormalizada === "DESCARGA") {
      const destination = String(event.silo_destino || "").trim().toUpperCase();
      if (!SILOS.includes(destination)) {
        throw new Error(
          `A DESCARGA ${event.idrotamovim} não tem um silo_destino válido.`,
        );
      }
      states[destination] = {
        conhecido: true,
        situacao: "ocupado",
        produto: product,
        esvaziadoPor: null,
      };
      continue;
    }

    if (event.descricaoNormalizada === "TRANSFERENCIA") {
      const origin = event.silo_origem
        ? String(event.silo_origem).trim().toUpperCase()
        : null;
      const destination = event.silo_destino
        ? String(event.silo_destino).trim().toUpperCase()
        : null;
      if (
        (!origin && !destination)
        || (origin && !SILOS.includes(origin))
        || (destination && !SILOS.includes(destination))
        || (origin && destination && origin === destination)
      ) {
        throw new Error(
          `A TRANSFERENCIA ${event.idrotamovim} precisa ter silo_origem e/ou silo_destino válidos.`,
        );
      }
      if (destination) {
        states[destination] = {
          conhecido: true,
          situacao: "ocupado",
          produto: product,
          esvaziadoPor: null,
        };
      }
      continue;
    }

    const origin = String(event.silo_origem || "").trim().toUpperCase();
    const destination = String(event.silo_destino || "").trim().toUpperCase();
    if (!SILOS.includes(origin) || !SILOS.includes(destination) || origin === destination) {
      throw new Error(
        `A TRANSILAGEM ${event.idrotamovim} precisa ter silos de origem e destino válidos e diferentes.`,
      );
    }
    states[destination] = {
      conhecido: true,
      situacao: "ocupado",
      produto: product,
      esvaziadoPor: null,
    };
    if (event.qtde == null) {
      states[origin] = {
        conhecido: true,
        situacao: "vazio",
        produto: null,
        esvaziadoPor: "TRANSILAGEM",
      };
    }
  }

  return states;
}

function getEligibleSilos(states, product) {
  const normalizedProduct = String(product || "").trim().toUpperCase();
  if (!PRODUCTS.includes(normalizedProduct)) {
    throw new Error("Selecione SOJA, MILHO ou SORGO.");
  }
  return SILOS.filter((silo) => {
    const state = states[silo];
    return state.conhecido && (
      state.situacao === "vazio" ||
      (state.situacao === "ocupado" && state.produto === normalizedProduct)
    );
  });
}

module.exports = {
  getEligibleSilos,
  getSiloStates,
  isValidLocalDateTime,
  PRODUCTS,
  SILOS,
  toPostgresTimestamp,
};
