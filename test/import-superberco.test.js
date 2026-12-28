const assert = require("node:assert/strict");
const test = require("node:test");
const {
  parseSuperbercoProgramacoes,
  saveSuperbercoProgramacoes,
} = require("../import-superberco");

const lineUpHtml = `
  <table>
    <tr><th colspan="4">ATRACADOS</th></tr>
    <tr><th> </th><th>PN</th><th>EMBARCAÇÃO</th><th>Consignação Corex</th></tr>
    <tr><td>1</td><td>81205</td><td>ELITE DIVA</td><td>SUPER BERÇO</td></tr>
  </table>
  <table>
    <tr><th colspan="4">LINE UP</th></tr>
    <tr><th> </th><th>PN</th><th>EMBARCAÇÃO</th><th>Consignação Corex</th></tr>
    <tr><td>1</td><td>81213</td><td>CAPE GRECO</td><td>1ª Preferência</td></tr>
    <tr><td>2</td><td>81214</td><td>MAR &amp; SOL</td><td>SUPER BERÇO - 1ª PREFERÊNCIA</td></tr>
  </table>
  <table>
    <tr><th colspan="4">PRÉ-LINE UP</th></tr>
    <tr><th> </th><th>PN</th><th>EMBARCAÇÃO</th><th>Consignação Corex</th></tr>
    <tr><td>1</td><td>81214</td><td>MAR SOL</td><td>SUPER BERÇO</td></tr>
  </table>
  <table>
    <tr><th colspan="4">ANUNCIADOS</th></tr>
    <tr><th> </th><th>PN</th><th>EMBARCAÇÃO</th><th>Consignação Corex</th></tr>
    <tr><td>1</td><td>81215</td><td>OUTRO NAVIO</td><td>SUPER BERÇO</td></tr>
  </table>`;

test("captures unique PNs assigned to Super Berço across Line Up sections", () => {
  assert.deepEqual(parseSuperbercoProgramacoes(lineUpHtml), [
    { navio: "ELITE DIVA", programacao: "81205" },
    { navio: "MAR & SOL", programacao: "81214" },
  ]);
});

test("reports a changed Line Up structure instead of silently importing no rows", () => {
  assert.throws(
    () => parseSuperbercoProgramacoes("<table><tr><td>Relatório indisponível</td></tr></table>"),
    /não contém as colunas PN/,
  );
});

test("inserts new programations without duplicating existing vessel and PN pairs", async () => {
  const statements = [];
  const existingRows = [0, 1];
  const client = {
    async query(sql) {
      statements.push(sql);
      if (sql.startsWith("SELECT 1")) {
        return { rowCount: existingRows.shift() };
      }
      return { rowCount: 1 };
    },
    release() {},
  };
  const result = await saveSuperbercoProgramacoes({
    async connect() {
      return client;
    },
  }, [
    { navio: "ELITE DIVA", programacao: "81205" },
    { navio: "ELITE DIVA", programacao: "81205" },
  ]);

  assert.deepEqual(result, { encontrados: 2, inseridos: 1 });
  assert.equal(statements.filter((sql) => sql.startsWith("INSERT")).length, 1);
  assert.equal(statements.filter((sql) => sql.startsWith("SELECT 1")).length, 2);
  assert.equal(statements.at(-1), "COMMIT");
});
