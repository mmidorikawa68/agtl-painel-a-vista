const test = require("node:test");
const assert = require("node:assert/strict");
const {
  getEarlierPercEmbarquesDate,
  parsePercEmbarquesInput,
  parsePercEmbarquesSilos,
} = require("../percentuais-embarques");

test("parses an embark percentage change with values in silo order", () => {
  assert.deepEqual(
    parsePercEmbarquesInput({
      dataembarque: "2026-11-19T13:45",
      silos: "B/C",
      percentual: ["55.0254500", "44.9745500"],
    }),
    {
      dataembarque: "2026-11-19 13:45:00",
      silos: "B/C",
      percentual: ["55.0254500", "44.9745500"],
    },
  );
});

test("requires exactly one percentage per selected silo and a 100% total", () => {
  assert.throws(() => parsePercEmbarquesInput({
    dataembarque: "2026-11-19T13:45",
    silos: "A/B",
    percentual: ["100"],
  }), /um percentual para cada silo/);
  assert.throws(() => parsePercEmbarquesInput({
    dataembarque: "2026-11-19T13:45",
    silos: "A/B",
    percentual: ["65.24", "34.75"],
  }), /exatamente 100,0000000/);
});

test("rejects unsupported silo combinations and percentages outside the column scale", () => {
  assert.throws(() => parsePercEmbarquesInput({
    dataembarque: "2026-11-19T13:45",
    silos: "A/C/B",
    percentual: ["30", "30", "40"],
  }), /combinação válida/);
  assert.throws(() => parsePercEmbarquesInput({
    dataembarque: "2026-11-19T13:45",
    silos: "A/B",
    percentual: ["100.00000001", "0"],
  }), /até sete casas decimais/);
  assert.throws(() => parsePercEmbarquesInput({
    dataembarque: "2026-11-19T13:45",
    silos: "A",
    percentual: ["100.0000001"],
  }), /entre 0,0000000 e 100,0000000/);
});

test("validates the silo combination used to filter percentage history", () => {
  assert.equal(parsePercEmbarquesSilos(" b/c "), "B/C");
  assert.throws(() => parsePercEmbarquesSilos("A/C/B"), /combinação válida/);
});

test("reprocessing includes the earlier old and new embark dates", () => {
  assert.equal(
    getEarlierPercEmbarquesDate("2026-03-10", "2026-05-01"),
    "2026-03-10",
  );
  assert.equal(
    getEarlierPercEmbarquesDate("2026-06-10", "2026-05-01"),
    "2026-05-01",
  );
  assert.equal(getEarlierPercEmbarquesDate(null, "2026-05-01"), "2026-05-01");
});
