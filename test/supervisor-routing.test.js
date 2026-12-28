const test = require("node:test");
const assert = require("node:assert/strict");
const {
  getSupervisorReprocessingTargets,
  parseDateOnly,
  parseSupervisorInput,
} = require("../supervisor-routing");

test("date-only operations require dd/mm/yyyy and store midnight", () => {
  assert.equal(parseDateOnly("29/02/2024"), "2024-02-29 00:00:00");
  assert.throws(() => parseDateOnly("29/02/2025"), /data válida/);
  assert.throws(() => parseDateOnly("2025-02-28"), /formato dd\/mm\/aaaa/);
});

test("SALDO CLIENTE accepts zero values and stores the selected alias ID", () => {
  const operation = parseSupervisorInput({
    descricao: "SALDO CLIENTE",
    data_hora_inicio: "12/11/2026",
    produto: "SOJA",
    qtde: "0",
    retencao_tecnica: "0",
    apelido_id: "40",
  });
  assert.equal(operation.data_hora_inicio, "2026-11-12 00:00:00");
  assert.equal(operation.qtde, 0);
  assert.equal(operation.retencao_tecnica, 0);
  assert.equal(operation.apelido_id, 40);
  assert.equal(operation.silo_destino, null);
});

test("TRANSFERENCIA DE PROPRIEDADE validates two distinct clients and positive quantity", () => {
  const operation = parseSupervisorInput({
    descricao: "TRANSFERENCIA DE PROPRIEDADE",
    data_hora_inicio: "2026-11-12T08:30",
    produto: "SOJA",
    qtde: "275",
    apelido_id_origem: "40",
    apelido_id_destino: "41",
  });
  assert.equal(operation.data_hora_inicio, "2026-11-12 08:30:00");
  assert.equal(operation.qtde, 275);
  assert.equal(operation.apelido_id_origem, 40);
  assert.equal(operation.apelido_id_destino, 41);
  assert.throws(
    () => parseSupervisorInput({
      descricao: "TRANSFERENCIA DE PROPRIEDADE",
      data_hora_inicio: "2026-11-12T08:30",
      produto: "SOJA",
      qtde: "275",
      apelido_id_origem: "40",
      apelido_id_destino: "40",
    }),
    /devem ser diferentes/,
  );
  assert.throws(
    () => parseSupervisorInput({
      descricao: "TRANSFERENCIA DE PROPRIEDADE",
      data_hora_inicio: "2026-11-12T08:30",
      produto: "SOJA",
      qtde: "-275",
      apelido_id_origem: "40",
      apelido_id_destino: "41",
    }),
    /inteiro entre 1/,
  );
});

test("TRANSILAGEM allows an omitted quantity for full transfer", () => {
  const operation = parseSupervisorInput({
    descricao: "TRANSILAGEM",
    data_hora_inicio: "2026-11-12T08:30",
    produto: "MILHO",
    silo_origem: "A",
    silo_destino: "B",
    qtde: "",
  });
  assert.equal(operation.qtde, null);
  assert.equal(operation.data_hora_inicio, "2026-11-12 08:30:00");
});

test("TRANSFERENCIA accepts either silo or both and requires a distinct destination", () => {
  const base = {
    descricao: "TRANSFERENCIA",
    data_hora_inicio: "2026-11-12T08:30",
    produto: "SOJA",
    qtde: "275",
  };
  assert.deepEqual(
    [
      parseSupervisorInput({ ...base, silo_origem: "A" }).silo_origem,
      parseSupervisorInput({ ...base, silo_destino: "B" }).silo_destino,
      parseSupervisorInput({ ...base, silo_origem: "A", silo_destino: "B" }).silo_destino,
    ],
    ["A", "B", "B"],
  );
  assert.throws(() => parseSupervisorInput(base), /Informe o silo de origem/);
  assert.throws(
    () => parseSupervisorInput({ ...base, silo_origem: "A", silo_destino: "A" }),
    /devem ser diferentes/,
  );
  assert.throws(
    () => parseSupervisorInput({ ...base, silo_destino: "B", qtde: "0" }),
    /inteiro entre 1/,
  );
});

test("each operation rejects populated fields that do not apply", () => {
  assert.throws(() => parseSupervisorInput({
    descricao: "CLEAN UP",
    data_hora_inicio: "2026-11-12T08:30",
    data_hora_termino: "2026-11-12T09:30",
    produto: "SOJA",
    silo_origem: "A",
    qtde: 10,
  }), /qtde não se aplica/);
});

test("CLEAN UP requires a termination time not earlier than its start", () => {
  assert.throws(() => parseSupervisorInput({
    descricao: "CLEAN UP",
    data_hora_inicio: "2026-11-12T09:30",
    data_hora_termino: "2026-11-12T08:30",
    produto: "SOJA",
    silo_origem: "A",
  }), /não pode ser anterior/);
});

test("QUEBRA requires a positive quantity", () => {
  assert.throws(() => parseSupervisorInput({
    descricao: "QUEBRA",
    data_hora_inicio: "12/11/2026",
    produto: "SORGO",
    silo_origem: "C",
    qtde: 0,
  }), /inteiro entre 1/);
});

test("SALDO CLIENTE does not create a per-alias reprocessing checkpoint", () => {
  const targets = getSupervisorReprocessingTargets({
    descricao: "SALDO CLIENTE",
    data_hora_inicio: "2026-06-30 00:00:00",
    apelido_id: 23,
  });
  assert.deepEqual(targets, []);
});

test("transferencia de propriedade does not create per-client checkpoints", () => {
  const targets = getSupervisorReprocessingTargets({
    descricao: "TRANSFERENCIA DE PROPRIEDADE",
    data_hora_inicio: "2026-06-30 08:45:00",
    apelido_id_origem: 23,
    apelido_id_destino: 24,
  });
  assert.deepEqual(targets, []);
});

test("TRANSILAGEM reprocessing targets both silos from its start date", () => {
  const targets = getSupervisorReprocessingTargets({
    descricao: "TRANSILAGEM",
    data_hora_inicio: "2026-10-28 00:00:00",
    silo_origem: "C",
    silo_destino: "B",
  });
  assert.deepEqual(targets, [
    {
      descricao: "DESCARGA",
      silo: "C",
      apelido_id: null,
      reprocessar_desde: "2026-10-28",
    },
    {
      descricao: "DESCARGA",
      silo: "B",
      apelido_id: null,
      reprocessar_desde: "2026-10-28",
    },
  ]);
});

test("single-silo Supervisor operations reprocess their origin silo", () => {
  const targets = getSupervisorReprocessingTargets({
    descricao: "CLEAN UP",
    data_hora_inicio: "2026-06-03 00:00:00",
    silo_origem: "A",
  });
  assert.deepEqual(targets, [{
    descricao: "DESCARGA",
    silo: "A",
    apelido_id: null,
    reprocessar_desde: "2026-06-03",
  }]);
});

test("TRANSFERENCIA schedules only the global silo-stock checkpoint", () => {
  assert.deepEqual(getSupervisorReprocessingTargets({
    descricao: "TRANSFERENCIA",
    data_hora_inicio: "2026-06-03 00:00:00",
    silo_destino: "B",
  }), []);
});
