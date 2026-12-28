const test = require("node:test");
const assert = require("node:assert/strict");
const {
  getEligibleSilos,
  getSiloStates,
  isValidLocalDateTime,
  toPostgresTimestamp,
} = require("../silo-routing");

test("validates and formats local timestamps without UTC conversion", () => {
  assert.equal(isValidLocalDateTime("2024-02-29T23:59"), true);
  assert.equal(isValidLocalDateTime("2025-02-29T23:59"), false);
  assert.equal(isValidLocalDateTime("2026-10-10T24:00"), false);
  assert.equal(toPostgresTimestamp("2026-10-10T08:07"), "2026-10-10 08:07:00");
  assert.throws(() => toPostgresTimestamp("not-a-date"), /data e hora válida/);
});

test("CLEAN UP empties a silo only after its completion timestamp", () => {
  const events = [
    {
      idrotamovim: 1,
      descricao: "DESCARGA",
      data_hora_inicio: "2026-06-03 12:00:00.000000",
      produto: "SOJA",
      silo_destino: "B",
    },
    {
      idrotamovim: 2,
      descricao: "CLEAN UP",
      data_hora_inicio: "2026-06-04 00:00:00.000000",
      data_hora_termino: "2026-06-05 00:00:00.000000",
      produto: "SOJA",
      silo_origem: "B",
    },
  ];

  const beforeCompletion = getSiloStates(events, "2026-06-04 12:00:00");
  assert.deepEqual(beforeCompletion.B, {
    conhecido: true,
    situacao: "ocupado",
    produto: "SOJA",
    esvaziadoPor: null,
  });

  const afterCompletion = getSiloStates(events, "2026-06-05 00:00:00");
  assert.equal(afterCompletion.B.situacao, "vazio");
  assert.equal(afterCompletion.B.esvaziadoPor, "CLEAN UP");
});

test("only known empty silos and silos already holding the product are eligible", () => {
  const states = {
    A: { conhecido: false, situacao: "desconhecido", produto: null },
    B: { conhecido: true, situacao: "ocupado", produto: "SOJA" },
    C: { conhecido: true, situacao: "vazio", produto: null },
  };
  assert.deepEqual(getEligibleSilos(states, "SOJA"), ["B", "C"]);
  assert.deepEqual(getEligibleSilos(states, "MILHO"), ["C"]);
});

test("TRANSILAGEM does not empty the source and marks the destination occupied", () => {
  const states = getSiloStates(
    [
      {
        idrotamovim: 1,
        descricao: "DESCARGA",
        data_hora_inicio: "2026-06-30 10:00:00.000000",
        produto: "SOJA",
        silo_destino: "A",
      },
      {
        idrotamovim: 2,
        descricao: "TRANSILAGEM",
        data_hora_inicio: "2026-07-01 10:00:00.000000",
        produto: "SOJA",
        silo_origem: "A",
        silo_destino: "C",
        qtde: 10,
      },
    ],
    "2026-07-01 10:00:00",
  );
  assert.equal(states.A.situacao, "ocupado");
  assert.equal(states.A.produto, "SOJA");
  assert.equal(states.C.situacao, "ocupado");
  assert.equal(states.C.produto, "SOJA");
});

test("full TRANSILAGEM empties its source when qtde is null", () => {
  const states = getSiloStates(
    [{
      idrotamovim: 1,
      descricao: "TRANSILAGEM",
      data_hora_inicio: "2026-07-01 10:00:00.000000",
      produto: "MILHO",
      silo_origem: "A",
      silo_destino: "B",
      qtde: null,
    }],
    "2026-07-01 10:00:00",
  );
  assert.equal(states.A.situacao, "vazio");
});

test("TRANSFERENCIA marks a destination silo as occupied with its product", () => {
  const states = getSiloStates([{
    idrotamovim: 3,
    descricao: "TRANSFERENCIA",
    data_hora_inicio: "2026-07-01 10:00:00.000000",
    produto: "MILHO",
    silo_destino: "B",
    qtde: 200,
  }], "2026-07-01 10:00:00");

  assert.equal(states.B.situacao, "ocupado");
  assert.equal(states.B.produto, "MILHO");
  assert.equal(states.A.situacao, "desconhecido");
  assert.equal(states.B.situacao, "ocupado");
  assert.equal(states.B.produto, "MILHO");
});
