CREATE TABLE IF NOT EXISTS public.estoque_por_silos
(
    idestoquesilos serial NOT NULL,
    data date,
    silo character varying(1) COLLATE pg_catalog."default",
    produto character varying(50) COLLATE pg_catalog."default",
    sd_anterior integer,
    descargas integer,
    embarques integer,
    sd_atual integer,
    CONSTRAINT estoque_por_silos_pkey PRIMARY KEY (idestoquesilos)
);

ALTER TABLE public.estoque_por_silos OWNER TO admin_painel;
