GRANT SELECT ON TABLE public.estoque_por_clientes TO admin_painel;
GRANT SELECT ON TABLE public.apelidos TO admin_painel;
GRANT DELETE ON TABLE public.estoque_por_clientes TO admin_painel;

DO $$
DECLARE
    sequence_name text;
BEGIN
    sequence_name := pg_get_serial_sequence(
        'public.estoque_por_clientes',
        'idestoqueclientes'
    );
    IF sequence_name IS NULL THEN
        RAISE EXCEPTION 'Não foi encontrada uma sequência associada a estoque_por_clientes.idestoqueclientes.';
    END IF;

    EXECUTE format(
        'GRANT USAGE, SELECT ON SEQUENCE %s TO admin_painel',
        sequence_name::regclass
    );
END $$;
