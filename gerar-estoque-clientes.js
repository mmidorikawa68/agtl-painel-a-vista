const { Pool } = require("pg");
const { recalculateClientStock } = require("./estoque-clientes");

async function main() {
  const pool = new Pool({
    user: process.env.PGUSER || "postgres",
    host: process.env.PGHOST || "localhost",
    database: process.env.PGDATABASE || "agtl_painel_a_vista",
    password: process.env.PGPASSWORD,
    port: Number(process.env.PGPORT || 5432),
  });
  try {
    const result = await recalculateClientStock(pool);
    console.info(
      `Estoque por clientes atualizado: ${result.registros} registros, `
      + `desde ${result.dataInicio} até ${result.dataFim}; `
      + `${result.arquivos.length} arquivo(s) JSON.`,
    );
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error("Falha ao gerar estoque por clientes:", error);
    process.exitCode = 1;
  });
}
