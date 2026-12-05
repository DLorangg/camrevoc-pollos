-- ==============================================================================
-- MIGRACIÓN: MÓDULO RAVIOLES (PEDIDOS, APROBACIÓN CON CRÉDITO, RETIRO)
-- Proyecto Supabase destino: camrevoc-campa (mismo proyecto que public.personas
-- y public.saldos_movimientos, para que aprobación + crédito sean UNA transacción).
--
-- ESTADO: APLICADA Y VERIFICADA EN SUPABASE PRODUCTION (camrevoc-campa).
-- Script idempotente; mantener en el repositorio como referencia y para
-- la suite reproducible `test/postgres-integration-ravioles.mjs`.
-- ==============================================================================
--
-- Cadena oficial de prerrequisitos en `camrevoc-campa` (ejecutar ANTES, en orden):
--   1. docs/sql/2026-campamento-rls-remediation.sql  (RLS base de Campamentos)
--   2. docs/sql/2026-campamento-rate-limit.sql       (public.campa_rate_limits + RPC Fase 2)
--   3. docs/sql/2026-campamento-storage-hardening.sql(bucket privado comprobantes-campa,
--                                                     public = FALSE, 10 MB, MIME allowlist)
--   4. docs/sql/2026-campamento-bajas-devoluciones.sql(inscriptos.estado_inscripcion + devoluciones)
--   5. docs/sql/2026-campamento-galerias-privadas.sql(galerias_* + scopes galeria_auth_*)
--      ↑ OBLIGATORIO ANTES de este script para evitar que luego sobrescriba los 12 scopes.
--   6. docs/sql/2026-campamento-saldos-favor.sql     (public.personas, public.saldos_movimientos
--                                                     y RPCs campa_registrar/revertir_movimiento_saldo)
--   7. docs/sql/2026-ravioles-pedidos.sql            (ESTE SCRIPT)
--
-- Propósito:
--   1. Extender de forma COMPATIBLE el rate limiting existente
--      (`campa_rate_limits` + `campa_check_and_increment_rate_limit`) preservando
--      los 6 scopes previos (4 de familias + 2 de galerías privadas) y agregando
--      los 6 scopes de Ravioles (4 públicos + 2 de login administrativo = 12 scopes).
--   2. Crear `public.ravioles_campanias` como fuente de verdad de precios y crédito
--      por caja vigentes en base de datos (`2026-12`: $7.000 venta / $3.500 crédito).
--      `rav_registrar_pedido` NO acepta precios desde el llamador: toma los valores
--      de la campaña activa y los copia como snapshot histórico inmutable en el pedido.
--   3. Crear `public.ravioles_pedidos` con columnas generadas (`total_cajas`,
--      `importe_total`, `credito_total`), distinción explícita entre coincidencia
--      declarada en formulario público (`COINCIDENCIA_DECLARADA`), DNI ausente
--      (`NO_ENCONTRADA`), verificación administrativa exacta (`VERIFICADA_ADMIN`)
--      y excepción administrativa auditada (`EXCEPCION_ADMIN`), más separación
--      estricta entre `estado_pago` y `estado_retiro`.
--   4. Crear la bitácora inmutable `public.ravioles_pedidos_eventos`.
--   5. Proveer 7 RPCs `SECURITY DEFINER` (`search_path = pg_catalog`, `OWNER TO postgres`,
--      `GRANT EXECUTE` exclusivo a `service_role`). `service_role` solo posee `SELECT`
--      sobre las tablas de Ravioles: toda escritura pasa por estas RPCs:
--      - rav_registrar_pedido             : alta idempotente (envio_key), precios desde DB.
--      - rav_resolver_identidad           : vincula o da de alta persona exigiendo
--                                           coincidencia EXACTA de DNI con el pedido.
--      - rav_corregir_identidad_excepcion : flujo excepcional separado para pedidos
--                                           NO_ENCONTRADA con error de tipeo de DNI,
--                                           con motivo obligatorio y auditoría.
--      - rav_aprobar_pedido               : FOR UPDATE pedido + FOR UPDATE persona +
--                                           validación de integridad de DNI + crédito vía
--                                           public.campa_registrar_movimiento_saldo en la
--                                           MISMA transacción. Idempotente.
--      - rav_rechazar_pedido              : PENDIENTE -> RECHAZADO (sin movimiento de saldo).
--      - rav_revertir_aprobacion          : APROBADO -> REVERTIDO vía
--                                           public.campa_revertir_movimiento_saldo
--                                           (movimiento compensatorio; nunca borra).
--      - rav_registrar_retiro             : confirma/anula retiro (solo con pago APROBADO).
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 0. Verificación estricta de prerrequisitos (aborta sin cambios si falta alguno)
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_bucket_public BOOLEAN;
  v_bucket_limit BIGINT;
  v_bucket_mimes TEXT[];
  v_storage_objects_rls BOOLEAN;
  v_offending_policies TEXT;
BEGIN
  IF pg_catalog.to_regclass('public.campa_rate_limits') IS NULL
     OR pg_catalog.to_regprocedure('public.campa_check_and_increment_rate_limit(text,text,integer,integer,integer)') IS NULL THEN
    RAISE EXCEPTION 'PRERREQUISITO: aplicar primero docs/sql/2026-campamento-rate-limit.sql';
  END IF;

  IF pg_catalog.to_regclass('public.galerias_comprobantes') IS NULL THEN
    RAISE EXCEPTION 'PRERREQUISITO: aplicar primero docs/sql/2026-campamento-galerias-privadas.sql (para preservar el orden de scopes de rate limiting)';
  END IF;

  IF pg_catalog.to_regclass('public.personas') IS NULL
     OR pg_catalog.to_regclass('public.saldos_movimientos') IS NULL THEN
    RAISE EXCEPTION 'PRERREQUISITO: aplicar primero docs/sql/2026-campamento-saldos-favor.sql';
  END IF;

  IF pg_catalog.to_regprocedure('public.campa_registrar_movimiento_saldo(uuid,text,bigint,text,text,text,text,text,jsonb)') IS NULL
     OR pg_catalog.to_regprocedure('public.campa_revertir_movimiento_saldo(uuid,text,text,text)') IS NULL THEN
    RAISE EXCEPTION 'PRERREQUISITO: faltan las RPCs de saldos a favor (docs/sql/2026-campamento-saldos-favor.sql)';
  END IF;

  -- En Supabase (y en pruebas de integración con esquema storage) exige que el bucket
  -- privado comprobantes-campa ya esté endurecido mediante 2026-campamento-storage-hardening.sql
  -- con exactamente los 4 tipos MIME permitidos (JPEG, PNG, WEBP y PDF).
  IF pg_catalog.to_regclass('storage.buckets') IS NOT NULL THEN
    SELECT b.public, b.file_size_limit, b.allowed_mime_types
      INTO v_bucket_public, v_bucket_limit, v_bucket_mimes
    FROM storage.buckets AS b
    WHERE b.id = 'comprobantes-campa';

    IF NOT FOUND THEN
      RAISE EXCEPTION 'PRERREQUISITO: no existe el bucket storage.buckets(id = ''comprobantes-campa'')';
    END IF;

    IF v_bucket_public IS DISTINCT FROM FALSE
       OR v_bucket_limit IS NULL
       OR v_bucket_limit > 10485760
       OR v_bucket_mimes IS NULL
       OR pg_catalog.cardinality(v_bucket_mimes) <> 4
       OR EXISTS (
         SELECT 1
         FROM pg_catalog.unnest(v_bucket_mimes) AS m
         WHERE m IS NULL
       )
       OR (
         SELECT pg_catalog.array_agg(DISTINCT m ORDER BY m)
         FROM pg_catalog.unnest(v_bucket_mimes) AS m
       ) IS DISTINCT FROM ARRAY[
         'application/pdf',
         'image/jpeg',
         'image/png',
         'image/webp'
       ]::TEXT[] THEN
      RAISE EXCEPTION 'PRERREQUISITO: aplicar primero docs/sql/2026-campamento-storage-hardening.sql (comprobantes-campa debe ser privado, tope <= 10 MB y allowed_mime_types exactamente JPEG, PNG, WEBP y PDF)';
    END IF;
  END IF;

  -- Verificación explícita de RLS y políticas sobre storage.objects:
  -- Un bucket privado (public = FALSE) NO desactiva políticas permisivas preexistentes
  -- en storage.objects para anon/authenticated/PUBLIC. Abortar si existen.
  IF pg_catalog.to_regclass('storage.objects') IS NOT NULL THEN
    SELECT c.relrowsecurity
      INTO v_storage_objects_rls
    FROM pg_catalog.pg_class AS c
    JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname = 'storage'
      AND c.relname = 'objects';

    IF v_storage_objects_rls IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION 'PRERREQUISITO_STORAGE_RLS: storage.objects no tiene Row Level Security habilitado.';
    END IF;

    SELECT pg_catalog.string_agg(
             p.policyname || ' (' || p.cmd || ', roles=' || pg_catalog.array_to_string(p.roles, ',') || ')',
             '; '
             ORDER BY p.policyname
           )
      INTO v_offending_policies
    FROM pg_catalog.pg_policies AS p
    WHERE p.schemaname = 'storage'
      AND p.tablename = 'objects'
      AND p.permissive = 'PERMISSIVE'
      AND p.roles && ARRAY['public', 'anon', 'authenticated']::name[]
      AND (
        COALESCE(p.qual, '') ~* 'comprobantes-campa'
        OR COALESCE(p.with_check, '') ~* 'comprobantes-campa'
        OR (
          COALESCE(p.qual, '') !~* 'bucket_id'
          AND COALESCE(p.with_check, '') !~* 'bucket_id'
        )
      );

    IF v_offending_policies IS NOT NULL THEN
      RAISE EXCEPTION 'PRERREQUISITO_STORAGE_POLICIES: existen políticas permisivas en storage.objects que exponen comprobantes-campa a public/anon/authenticated: %. Eliminarlas antes de aplicar esta migración.', v_offending_policies;
    END IF;
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 1. Extensión compatible del rate limiting (6 previos + 6 de Ravioles = 12)
-- ------------------------------------------------------------------------------
ALTER TABLE public.campa_rate_limits
  DROP CONSTRAINT IF EXISTS campa_rate_limits_scope_check;

ALTER TABLE public.campa_rate_limits
  ADD CONSTRAINT campa_rate_limits_scope_check CHECK (
    scope IN (
      'familia_buscar_dni_ip',
      'familia_buscar_dni_dni',
      'familia_subir_pago_ip',
      'familia_subir_pago_dni',
      'galeria_auth_ip',
      'galeria_auth_slug',
      'ravioles_buscar_dni_ip',
      'ravioles_buscar_dni_dni',
      'ravioles_enviar_ip',
      'ravioles_enviar_dni',
      'ravioles_admin_login_ip',
      'ravioles_admin_login_global'
    )
  );

-- Conserva exactamente la lógica, privilegios y límites de 2026-campamento-galerias-privadas.sql
-- ampliando la lista cerrada a los 12 scopes vigentes.
CREATE OR REPLACE FUNCTION public.campa_check_and_increment_rate_limit(
  p_scope TEXT,
  p_subject_hash TEXT,
  p_max_attempts INTEGER,
  p_window_seconds INTEGER,
  p_block_seconds INTEGER
)
RETURNS TABLE (
  allowed BOOLEAN,
  remaining INTEGER,
  retry_after_seconds INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  v_lock_key BIGINT;
  v_row public.campa_rate_limits%ROWTYPE;
  v_new_count INTEGER;
  v_blocked_until TIMESTAMPTZ;
BEGIN
  IF p_scope IS NULL OR p_scope NOT IN (
    'familia_buscar_dni_ip',
    'familia_buscar_dni_dni',
    'familia_subir_pago_ip',
    'familia_subir_pago_dni',
    'galeria_auth_ip',
    'galeria_auth_slug',
    'ravioles_buscar_dni_ip',
    'ravioles_buscar_dni_dni',
    'ravioles_enviar_ip',
    'ravioles_enviar_dni',
    'ravioles_admin_login_ip',
    'ravioles_admin_login_global'
  ) THEN
    RAISE EXCEPTION 'INVALID_RATE_LIMIT_SCOPE' USING ERRCODE = '22023';
  END IF;

  IF p_subject_hash IS NULL OR p_subject_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_RATE_LIMIT_SUBJECT_HASH' USING ERRCODE = '22023';
  END IF;

  IF p_max_attempts IS NULL OR p_max_attempts < 1 OR p_max_attempts > 20
     OR p_window_seconds IS NULL OR p_window_seconds < 60 OR p_window_seconds > 3600
     OR p_block_seconds IS NULL OR p_block_seconds < 60 OR p_block_seconds > 7200 THEN
    RAISE EXCEPTION 'INVALID_RATE_LIMIT_BOUNDS' USING ERRCODE = '22023';
  END IF;

  v_lock_key := pg_catalog.hashtextextended(p_scope || ':' || p_subject_hash, 20261108);
  PERFORM pg_catalog.pg_advisory_xact_lock(v_lock_key);

  SELECT *
  INTO v_row
  FROM public.campa_rate_limits
  WHERE scope = p_scope
    AND subject_hash = p_subject_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    INSERT INTO public.campa_rate_limits (
      scope, subject_hash, attempt_count, window_started_at, blocked_until, updated_at
    ) VALUES (
      p_scope, p_subject_hash, 1, v_now, NULL, v_now
    );

    RETURN QUERY SELECT
      TRUE AS allowed,
      GREATEST(0, p_max_attempts - 1) AS remaining,
      0 AS retry_after_seconds;
    RETURN;
  END IF;

  IF v_row.blocked_until IS NOT NULL AND v_row.blocked_until > v_now THEN
    RETURN QUERY SELECT
      FALSE AS allowed,
      0 AS remaining,
      GREATEST(1, pg_catalog.ceil(EXTRACT(EPOCH FROM (v_row.blocked_until - v_now)))::INTEGER) AS retry_after_seconds;
    RETURN;
  END IF;

  IF (v_row.window_started_at + pg_catalog.make_interval(secs => p_window_seconds)) <= v_now
     OR (v_row.blocked_until IS NOT NULL AND v_row.blocked_until <= v_now) THEN
    UPDATE public.campa_rate_limits
    SET attempt_count = 1,
        window_started_at = v_now,
        blocked_until = NULL,
        updated_at = v_now
    WHERE scope = p_scope
      AND subject_hash = p_subject_hash;

    RETURN QUERY SELECT
      TRUE AS allowed,
      GREATEST(0, p_max_attempts - 1) AS remaining,
      0 AS retry_after_seconds;
    RETURN;
  END IF;

  v_new_count := v_row.attempt_count + 1;

  IF v_new_count > p_max_attempts THEN
    v_blocked_until := v_now + pg_catalog.make_interval(secs => p_block_seconds);

    UPDATE public.campa_rate_limits
    SET attempt_count = v_new_count,
        blocked_until = v_blocked_until,
        updated_at = v_now
    WHERE scope = p_scope
      AND subject_hash = p_subject_hash;

    RETURN QUERY SELECT
      FALSE AS allowed,
      0 AS remaining,
      p_block_seconds AS retry_after_seconds;
    RETURN;
  END IF;

  UPDATE public.campa_rate_limits
  SET attempt_count = v_new_count,
      updated_at = v_now
  WHERE scope = p_scope
    AND subject_hash = p_subject_hash;

  RETURN QUERY SELECT
    TRUE AS allowed,
    GREATEST(0, p_max_attempts - v_new_count) AS remaining,
    0 AS retry_after_seconds;
END;
$$;

ALTER FUNCTION public.campa_check_and_increment_rate_limit(TEXT, TEXT, INTEGER, INTEGER, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_check_and_increment_rate_limit(TEXT, TEXT, INTEGER, INTEGER, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.campa_check_and_increment_rate_limit(TEXT, TEXT, INTEGER, INTEGER, INTEGER) FROM anon;
REVOKE ALL ON FUNCTION public.campa_check_and_increment_rate_limit(TEXT, TEXT, INTEGER, INTEGER, INTEGER) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.campa_check_and_increment_rate_limit(TEXT, TEXT, INTEGER, INTEGER, INTEGER) TO service_role;

-- ------------------------------------------------------------------------------
-- 2. Catálogo de campañas y tarifas vigentes: public.ravioles_campanias
--    El navegador nunca envía precios; rav_registrar_pedido los obtiene de aquí
--    y los guarda como snapshot histórico inmutable en cada pedido.
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ravioles_campanias (
  codigo TEXT PRIMARY KEY CHECK (codigo ~ '^[a-z0-9][a-z0-9-]{2,39}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  nombre TEXT NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(nombre)) BETWEEN 3 AND 160),
  precio_caja BIGINT NOT NULL CHECK (precio_caja > 0 AND precio_caja <= 1000000),
  credito_caja BIGINT NOT NULL CHECK (credito_caja > 0 AND credito_caja <= precio_caja),
  cierre_at TIMESTAMPTZ NOT NULL,
  entrega_fecha DATE NOT NULL,
  activa BOOLEAN NOT NULL DEFAULT TRUE
);

INSERT INTO public.ravioles_campanias (
  codigo, nombre, precio_caja, credito_caja, cierre_at, entrega_fecha, activa
) VALUES (
  '2026-12',
  'Venta de Ravioles Diciembre 2026 (La Superiora)',
  7000,
  3500,
  '2026-12-14 23:59:59-03'::timestamptz,
  DATE '2026-12-19',
  TRUE
)
ON CONFLICT (codigo) DO NOTHING;

-- Si la campaña 2026-12 ya existía, verificar que coincida exactamente con la
-- configuración esperada; nunca sobrescribir silenciosamente.
DO $$
DECLARE
  v_camp public.ravioles_campanias%ROWTYPE;
BEGIN
  SELECT *
    INTO v_camp
  FROM public.ravioles_campanias AS rc
  WHERE rc.codigo = '2026-12';

  IF NOT FOUND
     OR v_camp.precio_caja IS DISTINCT FROM 7000
     OR v_camp.credito_caja IS DISTINCT FROM 3500
     OR v_camp.cierre_at IS DISTINCT FROM '2026-12-14 23:59:59-03'::timestamptz
     OR v_camp.entrega_fecha IS DISTINCT FROM DATE '2026-12-19'
     OR v_camp.activa IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'CAMPANIA_2026_12_MISMATCH: La campaña 2026-12 existente difiere de la configuración esperada (precio=7000, credito=3500, cierre=2026-12-14 23:59:59-03, entrega=2026-12-19, activa=true). No se sobrescribió.'
      USING ERRCODE = 'P0001';
  END IF;
END $$;

COMMENT ON TABLE public.ravioles_campanias IS
  'Configuración comercial por campaña de venta de ravioles. rav_registrar_pedido toma precio_caja y credito_caja exclusivamente de esta tabla para generar snapshots históricos inmutables.';

ALTER TABLE public.ravioles_campanias ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ravioles_campanias FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ravioles_campanias FROM PUBLIC;
REVOKE ALL ON TABLE public.ravioles_campanias FROM anon;
REVOKE ALL ON TABLE public.ravioles_campanias FROM authenticated;
REVOKE ALL ON TABLE public.ravioles_campanias FROM service_role;
GRANT SELECT ON TABLE public.ravioles_campanias TO service_role;
ALTER TABLE public.ravioles_campanias OWNER TO postgres;

-- ------------------------------------------------------------------------------
-- 3. Tabla public.ravioles_pedidos
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ravioles_pedidos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  campania TEXT NOT NULL REFERENCES public.ravioles_campanias(codigo) ON DELETE RESTRICT,
  envio_key TEXT NOT NULL UNIQUE CHECK (envio_key ~ '^[0-9a-f]{64}$'),

  -- Identidad: DNI declarado en el formulario (inmutable) + vínculo a public.personas.
  -- Estados diferenciados:
  --   * COINCIDENCIA_DECLARADA : el usuario confirmó en el formulario público el nombre
  --                              devuelto por padrón (evita errores de carga; NO es
  --                              autenticación fuerte del titular del DNI).
  --   * NO_ENCONTRADA          : DNI inexistente en padrón al enviar (persona_id NULL).
  --   * VERIFICADA_ADMIN       : resuelto por administración exigiendo coincidencia
  --                              exacta entre personas.dni y el DNI del pedido.
  --   * EXCEPCION_ADMIN        : vinculación excepcional auditada por error de tipeo de
  --                              DNI sobre pedido NO_ENCONTRADA, con motivo obligatorio.
  dni TEXT NOT NULL CHECK (dni ~ '^[0-9]{7,9}$'),
  persona_id UUID NULL REFERENCES public.personas(id) ON DELETE RESTRICT,
  identidad_estado TEXT NOT NULL CHECK (
    identidad_estado IN ('COINCIDENCIA_DECLARADA', 'NO_ENCONTRADA', 'VERIFICADA_ADMIN', 'EXCEPCION_ADMIN')
  ),
  identidad_verificada_por TEXT NULL CHECK (
    identidad_verificada_por IS NULL OR pg_catalog.length(pg_catalog.btrim(identidad_verificada_por)) BETWEEN 2 AND 120
  ),
  identidad_verificada_at TIMESTAMPTZ NULL,
  identidad_excepcion_motivo TEXT NULL CHECK (
    identidad_excepcion_motivo IS NULL OR pg_catalog.length(pg_catalog.btrim(identidad_excepcion_motivo)) BETWEEN 10 AND 300
  ),
  apellido TEXT NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(apellido)) BETWEEN 1 AND 120),
  nombre TEXT NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(nombre)) BETWEEN 1 AND 120),
  etapa TEXT NULL CHECK (etapa IS NULL OR pg_catalog.length(pg_catalog.btrim(etapa)) BETWEEN 1 AND 60),

  -- Cantidades y snapshot histórico inmutable de precios (enteros ARS, desde DB)
  cajas_pollo INTEGER NOT NULL CHECK (cajas_pollo BETWEEN 0 AND 200),
  cajas_verdura INTEGER NOT NULL CHECK (cajas_verdura BETWEEN 0 AND 200),
  precio_caja BIGINT NOT NULL CHECK (precio_caja > 0 AND precio_caja <= 1000000),
  credito_caja BIGINT NOT NULL CHECK (credito_caja > 0 AND credito_caja <= precio_caja),
  total_cajas INTEGER GENERATED ALWAYS AS (cajas_pollo + cajas_verdura) STORED,
  importe_total BIGINT GENERATED ALWAYS AS ((cajas_pollo + cajas_verdura)::BIGINT * precio_caja) STORED,
  credito_total BIGINT GENERATED ALWAYS AS ((cajas_pollo + cajas_verdura)::BIGINT * credito_caja) STORED,

  -- Comprobante en bucket privado comprobantes-campa (solo path relativo, nunca URL)
  comprobante_path TEXT NOT NULL UNIQUE CHECK (
    comprobante_path ~ '^ravioles/[0-9]{13}-[0-9a-f]{24}\.(jpg|png|webp|pdf)$'
  ),
  comprobante_sha256 TEXT NOT NULL CHECK (comprobante_sha256 ~ '^[0-9a-f]{64}$'),
  comprobante_bytes INTEGER NOT NULL CHECK (comprobante_bytes BETWEEN 12 AND 10485760),
  comprobante_content_type TEXT NOT NULL CHECK (
    comprobante_content_type IN ('image/jpeg', 'image/png', 'image/webp', 'application/pdf')
  ),

  -- Estado de pago (revisión administrativa + vínculo al libro mayor)
  estado_pago TEXT NOT NULL DEFAULT 'PENDIENTE' CHECK (
    estado_pago IN ('PENDIENTE', 'APROBADO', 'RECHAZADO', 'REVERTIDO')
  ),
  revisado_por TEXT NULL CHECK (revisado_por IS NULL OR pg_catalog.length(pg_catalog.btrim(revisado_por)) BETWEEN 2 AND 120),
  revisado_at TIMESTAMPTZ NULL,
  motivo_rechazo TEXT NULL CHECK (motivo_rechazo IS NULL OR pg_catalog.length(pg_catalog.btrim(motivo_rechazo)) BETWEEN 3 AND 300),
  movimiento_saldo_id UUID NULL UNIQUE REFERENCES public.saldos_movimientos(id) ON DELETE RESTRICT,
  reversion_movimiento_id UUID NULL UNIQUE REFERENCES public.saldos_movimientos(id) ON DELETE RESTRICT,
  revertido_por TEXT NULL,
  revertido_at TIMESTAMPTZ NULL,
  motivo_reversion TEXT NULL,

  -- Estado de retiro (independiente del pago; solo puede pasar a RETIRADO si estado_pago = 'APROBADO')
  estado_retiro TEXT NOT NULL DEFAULT 'PENDIENTE' CHECK (estado_retiro IN ('PENDIENTE', 'RETIRADO')),
  retiro_registrado_por TEXT NULL,
  retirado_at TIMESTAMPTZ NULL,
  retiro_observaciones TEXT NULL CHECK (retiro_observaciones IS NULL OR pg_catalog.length(retiro_observaciones) <= 300),

  CONSTRAINT ravioles_pedidos_al_menos_una_caja CHECK (cajas_pollo + cajas_verdura >= 1),
  CONSTRAINT ravioles_pedidos_identidad_coherente CHECK (
    (identidad_estado = 'NO_ENCONTRADA'
      AND persona_id IS NULL
      AND identidad_verificada_por IS NULL
      AND identidad_verificada_at IS NULL
      AND identidad_excepcion_motivo IS NULL)
    OR (identidad_estado = 'COINCIDENCIA_DECLARADA'
      AND persona_id IS NOT NULL
      AND identidad_verificada_por IS NULL
      AND identidad_verificada_at IS NULL
      AND identidad_excepcion_motivo IS NULL)
    OR (identidad_estado = 'VERIFICADA_ADMIN'
      AND persona_id IS NOT NULL
      AND identidad_verificada_por IS NOT NULL
      AND identidad_verificada_at IS NOT NULL
      AND identidad_excepcion_motivo IS NULL)
    OR (identidad_estado = 'EXCEPCION_ADMIN'
      AND persona_id IS NOT NULL
      AND identidad_verificada_por IS NOT NULL
      AND identidad_verificada_at IS NOT NULL
      AND identidad_excepcion_motivo IS NOT NULL)
  ),
  CONSTRAINT ravioles_pedidos_pendiente_sin_movimiento CHECK (
    estado_pago <> 'PENDIENTE' OR (movimiento_saldo_id IS NULL AND reversion_movimiento_id IS NULL)
  ),
  CONSTRAINT ravioles_pedidos_aprobado_coherente CHECK (
    estado_pago NOT IN ('APROBADO', 'REVERTIDO')
    OR (persona_id IS NOT NULL AND movimiento_saldo_id IS NOT NULL
        AND revisado_por IS NOT NULL AND revisado_at IS NOT NULL)
  ),
  CONSTRAINT ravioles_pedidos_rechazado_coherente CHECK (
    estado_pago <> 'RECHAZADO'
    OR (motivo_rechazo IS NOT NULL AND revisado_por IS NOT NULL AND movimiento_saldo_id IS NULL)
  ),
  CONSTRAINT ravioles_pedidos_revertido_coherente CHECK (
    (estado_pago = 'REVERTIDO') = (reversion_movimiento_id IS NOT NULL)
    AND (estado_pago <> 'REVERTIDO'
         OR (revertido_por IS NOT NULL AND revertido_at IS NOT NULL AND motivo_reversion IS NOT NULL))
  ),
  CONSTRAINT ravioles_pedidos_retiro_coherente CHECK (
    estado_retiro = 'PENDIENTE' OR (retirado_at IS NOT NULL AND retiro_registrado_por IS NOT NULL)
  ),
  CONSTRAINT ravioles_pedidos_retiro_pago_coherente CHECK (
    estado_retiro = 'PENDIENTE' OR estado_pago IN ('APROBADO', 'REVERTIDO')
  )
);

-- Un mismo comprobante no puede respaldar dos pedidos vigentes (sí reintentar tras rechazo)
CREATE UNIQUE INDEX IF NOT EXISTS idx_ravioles_pedidos_comprobante_vigente
  ON public.ravioles_pedidos (comprobante_sha256)
  WHERE estado_pago <> 'RECHAZADO';

CREATE INDEX IF NOT EXISTS idx_ravioles_pedidos_campania_fecha
  ON public.ravioles_pedidos (campania, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ravioles_pedidos_persona
  ON public.ravioles_pedidos (persona_id);
CREATE INDEX IF NOT EXISTS idx_ravioles_pedidos_estado_pago
  ON public.ravioles_pedidos (estado_pago);

COMMENT ON TABLE public.ravioles_pedidos IS
  'Pedidos de ravioles por animador. Precios y créditos son snapshots inmutables desde public.ravioles_campanias. El crédito se acredita en public.saldos_movimientos únicamente al aprobar (rav_aprobar_pedido). Pago y retiro son estados independientes.';

ALTER TABLE public.ravioles_pedidos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ravioles_pedidos FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ravioles_pedidos FROM PUBLIC;
REVOKE ALL ON TABLE public.ravioles_pedidos FROM anon;
REVOKE ALL ON TABLE public.ravioles_pedidos FROM authenticated;
REVOKE ALL ON TABLE public.ravioles_pedidos FROM service_role;
-- Solo lectura directa: toda escritura pasa por las RPCs rav_*.
GRANT SELECT ON TABLE public.ravioles_pedidos TO service_role;
ALTER TABLE public.ravioles_pedidos OWNER TO postgres;

-- Ningún pedido se elimina físicamente (ni siquiera por superusuario).
CREATE OR REPLACE FUNCTION public.rav_bloquear_delete_pedido()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'RAVIOLES_PEDIDOS_NO_DELETE: Los pedidos no se eliminan. Use rechazo o reversión.'
    USING ERRCODE = '55000';
END;
$$;
ALTER FUNCTION public.rav_bloquear_delete_pedido() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.rav_bloquear_delete_pedido() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rav_bloquear_delete_pedido() FROM anon;
REVOKE ALL ON FUNCTION public.rav_bloquear_delete_pedido() FROM authenticated;

DROP TRIGGER IF EXISTS trg_ravioles_pedidos_no_delete ON public.ravioles_pedidos;
CREATE TRIGGER trg_ravioles_pedidos_no_delete
  BEFORE DELETE ON public.ravioles_pedidos
  FOR EACH ROW EXECUTE FUNCTION public.rav_bloquear_delete_pedido();

-- Protege la inmutabilidad del snapshot comercial, DNI declarado y comprobante tras el alta.
CREATE OR REPLACE FUNCTION public.rav_proteger_snapshot_pedido()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.campania IS DISTINCT FROM OLD.campania
     OR NEW.envio_key IS DISTINCT FROM OLD.envio_key
     OR NEW.dni IS DISTINCT FROM OLD.dni
     OR NEW.cajas_pollo IS DISTINCT FROM OLD.cajas_pollo
     OR NEW.cajas_verdura IS DISTINCT FROM OLD.cajas_verdura
     OR NEW.precio_caja IS DISTINCT FROM OLD.precio_caja
     OR NEW.credito_caja IS DISTINCT FROM OLD.credito_caja
     OR NEW.comprobante_path IS DISTINCT FROM OLD.comprobante_path
     OR NEW.comprobante_sha256 IS DISTINCT FROM OLD.comprobante_sha256
     OR NEW.comprobante_bytes IS DISTINCT FROM OLD.comprobante_bytes
     OR NEW.comprobante_content_type IS DISTINCT FROM OLD.comprobante_content_type THEN
    RAISE EXCEPTION 'RAVIOLES_PEDIDOS_SNAPSHOT_IMMUTABLE: Los datos comerciales, DNI declarado y comprobante de un pedido no pueden modificarse.'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.estado_pago IN ('APROBADO', 'REVERTIDO')
     AND (NEW.persona_id IS DISTINCT FROM OLD.persona_id
          OR NEW.identidad_estado IS DISTINCT FROM OLD.identidad_estado
          OR NEW.movimiento_saldo_id IS DISTINCT FROM OLD.movimiento_saldo_id) THEN
    RAISE EXCEPTION 'RAVIOLES_PEDIDOS_APROBADO_IMMUTABLE: La persona acreditada y el movimiento de saldo de un pedido aprobado no pueden alterarse.'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.rav_proteger_snapshot_pedido() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.rav_proteger_snapshot_pedido() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rav_proteger_snapshot_pedido() FROM anon;
REVOKE ALL ON FUNCTION public.rav_proteger_snapshot_pedido() FROM authenticated;

DROP TRIGGER IF EXISTS trg_ravioles_pedidos_snapshot_immutable ON public.ravioles_pedidos;
CREATE TRIGGER trg_ravioles_pedidos_snapshot_immutable
  BEFORE UPDATE ON public.ravioles_pedidos
  FOR EACH ROW EXECUTE FUNCTION public.rav_proteger_snapshot_pedido();

-- ------------------------------------------------------------------------------
-- 4. Bitácora inmutable public.ravioles_pedidos_eventos
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ravioles_pedidos_eventos (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  pedido_id UUID NOT NULL REFERENCES public.ravioles_pedidos(id) ON DELETE RESTRICT,
  tipo TEXT NOT NULL CHECK (
    tipo IN (
      'CREADO',
      'IDENTIDAD_VERIFICADA',
      'PERSONA_CREADA',
      'IDENTIDAD_EXCEPCION_ADMIN',
      'APROBADO',
      'RECHAZADO',
      'REVERTIDO',
      'RETIRO_CONFIRMADO',
      'RETIRO_ANULADO'
    )
  ),
  responsable TEXT NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(responsable)) BETWEEN 2 AND 120),
  detalle JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_ravioles_eventos_pedido
  ON public.ravioles_pedidos_eventos (pedido_id, created_at);

CREATE OR REPLACE FUNCTION public.rav_bloquear_mutacion_evento()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'RAVIOLES_EVENTOS_IMMUTABLE: La bitácora de pedidos no puede editarse ni eliminarse.'
    USING ERRCODE = '55000';
END;
$$;
ALTER FUNCTION public.rav_bloquear_mutacion_evento() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.rav_bloquear_mutacion_evento() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rav_bloquear_mutacion_evento() FROM anon;
REVOKE ALL ON FUNCTION public.rav_bloquear_mutacion_evento() FROM authenticated;

DROP TRIGGER IF EXISTS trg_ravioles_eventos_immutable ON public.ravioles_pedidos_eventos;
CREATE TRIGGER trg_ravioles_eventos_immutable
  BEFORE UPDATE OR DELETE ON public.ravioles_pedidos_eventos
  FOR EACH ROW EXECUTE FUNCTION public.rav_bloquear_mutacion_evento();

ALTER TABLE public.ravioles_pedidos_eventos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ravioles_pedidos_eventos FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ravioles_pedidos_eventos FROM PUBLIC;
REVOKE ALL ON TABLE public.ravioles_pedidos_eventos FROM anon;
REVOKE ALL ON TABLE public.ravioles_pedidos_eventos FROM authenticated;
REVOKE ALL ON TABLE public.ravioles_pedidos_eventos FROM service_role;
GRANT SELECT ON TABLE public.ravioles_pedidos_eventos TO service_role;
ALTER TABLE public.ravioles_pedidos_eventos OWNER TO postgres;

-- ------------------------------------------------------------------------------
-- 5. RPC: registrar pedido (formulario público, idempotente por envio_key)
--    NO recibe precios: los lee exclusivamente de public.ravioles_campanias.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rav_registrar_pedido(
  p_envio_key TEXT,
  p_campania TEXT,
  p_dni TEXT,
  p_persona_id UUID,
  p_apellido TEXT,
  p_nombre TEXT,
  p_etapa TEXT,
  p_cajas_pollo INTEGER,
  p_cajas_verdura INTEGER,
  p_comprobante_path TEXT,
  p_comprobante_sha256 TEXT,
  p_comprobante_bytes INTEGER,
  p_comprobante_content_type TEXT
)
RETURNS TABLE (
  ok BOOLEAN,
  error_code TEXT,
  already_existed BOOLEAN,
  pedido_id UUID,
  precio_caja BIGINT,
  credito_caja BIGINT,
  importe_total BIGINT,
  credito_total BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
#variable_conflict use_column
DECLARE
  v_existing public.ravioles_pedidos%ROWTYPE;
  v_campania public.ravioles_campanias%ROWTYPE;
  v_persona public.personas%ROWTYPE;
  v_apellido TEXT;
  v_nombre TEXT;
  v_etapa TEXT;
  v_identidad TEXT;
  v_inserted public.ravioles_pedidos%ROWTYPE;
  v_constraint TEXT;
BEGIN
  IF p_envio_key IS NULL OR p_envio_key !~ '^[0-9a-f]{64}$' THEN
    RETURN QUERY SELECT FALSE, 'INVALID_ENVIO_KEY'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT, 0::BIGINT; RETURN;
  END IF;

  -- Idempotencia: el mismo envío confirmado dos veces devuelve el mismo pedido
  SELECT * INTO v_existing FROM public.ravioles_pedidos AS rp WHERE rp.envio_key = p_envio_key;
  IF FOUND THEN
    IF v_existing.comprobante_path IS DISTINCT FROM p_comprobante_path
       OR v_existing.dni IS DISTINCT FROM p_dni
       OR v_existing.cajas_pollo IS DISTINCT FROM p_cajas_pollo
       OR v_existing.cajas_verdura IS DISTINCT FROM p_cajas_verdura THEN
      RETURN QUERY SELECT FALSE, 'ENVIO_KEY_CONFLICT'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT, 0::BIGINT; RETURN;
    END IF;
    RETURN QUERY SELECT TRUE, NULL::TEXT, TRUE, v_existing.id,
      v_existing.precio_caja, v_existing.credito_caja, v_existing.importe_total, v_existing.credito_total;
    RETURN;
  END IF;

  IF p_campania IS NULL OR p_campania !~ '^[a-z0-9][a-z0-9-]{2,39}$' THEN
    RETURN QUERY SELECT FALSE, 'INVALID_CAMPANIA'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT, 0::BIGINT; RETURN;
  END IF;

  SELECT * INTO v_campania
  FROM public.ravioles_campanias AS rc
  WHERE rc.codigo = p_campania
    AND rc.activa = TRUE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'CAMPANIA_NO_ACTIVA'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT, 0::BIGINT; RETURN;
  END IF;

  IF pg_catalog.clock_timestamp() > v_campania.cierre_at THEN
    RETURN QUERY SELECT FALSE, 'VENTA_CERRADA'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT, 0::BIGINT; RETURN;
  END IF;

  IF p_dni IS NULL OR p_dni !~ '^[0-9]{7,9}$' THEN
    RETURN QUERY SELECT FALSE, 'INVALID_DNI'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT, 0::BIGINT; RETURN;
  END IF;
  IF p_cajas_pollo IS NULL OR p_cajas_verdura IS NULL
     OR p_cajas_pollo < 0 OR p_cajas_verdura < 0
     OR p_cajas_pollo > 200 OR p_cajas_verdura > 200
     OR (p_cajas_pollo + p_cajas_verdura) < 1 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_CANTIDADES'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT, 0::BIGINT; RETURN;
  END IF;
  IF p_comprobante_path IS NULL
     OR p_comprobante_path !~ '^ravioles/[0-9]{13}-[0-9a-f]{24}\.(jpg|png|webp|pdf)$'
     OR p_comprobante_sha256 IS NULL OR p_comprobante_sha256 !~ '^[0-9a-f]{64}$'
     OR p_comprobante_bytes IS NULL OR p_comprobante_bytes < 12 OR p_comprobante_bytes > 10485760
     OR p_comprobante_content_type IS NULL
     OR p_comprobante_content_type NOT IN ('image/jpeg', 'image/png', 'image/webp', 'application/pdf') THEN
    RETURN QUERY SELECT FALSE, 'INVALID_COMPROBANTE'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT, 0::BIGINT; RETURN;
  END IF;

  IF p_persona_id IS NOT NULL THEN
    -- Coincidencia declarada en el formulario público: los datos (incluida la etapa)
    -- salen EXCLUSIVAMENTE de public.personas; jamás se acepta ni prioriza p_etapa del cliente.
    SELECT * INTO v_persona FROM public.personas AS per WHERE per.id = p_persona_id;
    IF NOT FOUND THEN
      RETURN QUERY SELECT FALSE, 'PERSONA_NOT_FOUND'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT, 0::BIGINT; RETURN;
    END IF;
    IF v_persona.dni <> p_dni THEN
      RETURN QUERY SELECT FALSE, 'PERSONA_DNI_MISMATCH'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT, 0::BIGINT; RETURN;
    END IF;
    v_identidad := 'COINCIDENCIA_DECLARADA';
    v_apellido := pg_catalog.btrim(v_persona.apellido);
    v_nombre := pg_catalog.btrim(v_persona.nombre);
    v_etapa := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(v_persona.etapa_referencia, '')), 60), '');
  ELSE
    -- Si el DNI ya existe en public.personas aunque p_persona_id sea NULL, la etapa
    -- igual se toma exclusivamente de personas.etapa_referencia (nunca del cliente).
    SELECT * INTO v_persona FROM public.personas AS per WHERE per.dni = p_dni;
    v_identidad := 'NO_ENCONTRADA';
    v_apellido := pg_catalog.btrim(COALESCE(p_apellido, ''));
    v_nombre := pg_catalog.btrim(COALESCE(p_nombre, ''));
    IF FOUND THEN
      v_etapa := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(v_persona.etapa_referencia, '')), 60), '');
    ELSE
      v_etapa := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_etapa, '')), 60), '');
    END IF;
    IF pg_catalog.length(v_apellido) NOT BETWEEN 1 AND 120
       OR pg_catalog.length(v_nombre) NOT BETWEEN 1 AND 120 THEN
      RETURN QUERY SELECT FALSE, 'INVALID_NOMBRE'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT, 0::BIGINT; RETURN;
    END IF;
  END IF;

  BEGIN
    INSERT INTO public.ravioles_pedidos (
      campania, envio_key, dni, persona_id, identidad_estado, apellido, nombre, etapa,
      cajas_pollo, cajas_verdura, precio_caja, credito_caja,
      comprobante_path, comprobante_sha256, comprobante_bytes, comprobante_content_type
    ) VALUES (
      v_campania.codigo, p_envio_key, p_dni, p_persona_id, v_identidad, v_apellido, v_nombre, v_etapa,
      p_cajas_pollo, p_cajas_verdura, v_campania.precio_caja, v_campania.credito_caja,
      p_comprobante_path, p_comprobante_sha256, p_comprobante_bytes, p_comprobante_content_type
    )
    RETURNING * INTO v_inserted;
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    IF v_constraint = 'idx_ravioles_pedidos_comprobante_vigente' THEN
      RETURN QUERY SELECT FALSE, 'COMPROBANTE_DUPLICADO'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT, 0::BIGINT; RETURN;
    ELSIF v_constraint = 'ravioles_pedidos_envio_key_key' THEN
      SELECT * INTO v_existing FROM public.ravioles_pedidos AS rp WHERE rp.envio_key = p_envio_key;
      IF v_existing.comprobante_path IS DISTINCT FROM p_comprobante_path
         OR v_existing.dni IS DISTINCT FROM p_dni
         OR v_existing.cajas_pollo IS DISTINCT FROM p_cajas_pollo
         OR v_existing.cajas_verdura IS DISTINCT FROM p_cajas_verdura THEN
        RETURN QUERY SELECT FALSE, 'ENVIO_KEY_CONFLICT'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT, 0::BIGINT; RETURN;
      END IF;
      RETURN QUERY SELECT TRUE, NULL::TEXT, TRUE, v_existing.id,
        v_existing.precio_caja, v_existing.credito_caja, v_existing.importe_total, v_existing.credito_total;
      RETURN;
    ELSE
      RETURN QUERY SELECT FALSE, 'COMPROBANTE_PATH_DUPLICADO'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT, 0::BIGINT; RETURN;
    END IF;
  END;

  INSERT INTO public.ravioles_pedidos_eventos (pedido_id, tipo, responsable, detalle)
  VALUES (
    v_inserted.id, 'CREADO', 'formulario-publico',
    pg_catalog.jsonb_build_object(
      'identidad_estado', v_identidad,
      'campania', v_campania.codigo,
      'cajas_pollo', p_cajas_pollo,
      'cajas_verdura', p_cajas_verdura,
      'precio_caja', v_inserted.precio_caja,
      'credito_caja', v_inserted.credito_caja
    )
  );

  RETURN QUERY SELECT TRUE, NULL::TEXT, FALSE, v_inserted.id,
    v_inserted.precio_caja, v_inserted.credito_caja, v_inserted.importe_total, v_inserted.credito_total;
END;
$$;

-- ------------------------------------------------------------------------------
-- 6. RPC: resolver identidad (flujo estándar — exige coincidencia EXACTA de DNI)
--    Solo opera sobre pedidos PENDIENTE con identidad NO_ENCONTRADA.
--    Nunca reasigna silenciosamente ni permite vincular/crear un DNI distinto.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rav_resolver_identidad(
  p_pedido_id UUID,
  p_responsable TEXT,
  p_persona_id UUID,
  p_crear_persona BOOLEAN,
  p_dni TEXT,
  p_apellido TEXT,
  p_nombre TEXT,
  p_etapa TEXT
)
RETURNS TABLE (
  ok BOOLEAN,
  error_code TEXT,
  persona_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
#variable_conflict use_column
DECLARE
  v_pedido public.ravioles_pedidos%ROWTYPE;
  v_resp TEXT;
  v_persona public.personas%ROWTYPE;
  v_target UUID;
  v_apellido TEXT;
  v_nombre TEXT;
  v_etapa_padron TEXT;
BEGIN
  v_resp := pg_catalog.btrim(COALESCE(p_responsable, ''));
  IF pg_catalog.length(v_resp) NOT BETWEEN 2 AND 120 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_RESPONSABLE'::TEXT, NULL::UUID; RETURN;
  END IF;

  SELECT * INTO v_pedido FROM public.ravioles_pedidos AS rp WHERE rp.id = p_pedido_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'PEDIDO_NOT_FOUND'::TEXT, NULL::UUID; RETURN;
  END IF;
  IF v_pedido.estado_pago <> 'PENDIENTE' THEN
    RETURN QUERY SELECT FALSE, 'ESTADO_INVALIDO'::TEXT, NULL::UUID; RETURN;
  END IF;
  IF v_pedido.identidad_estado <> 'NO_ENCONTRADA' OR v_pedido.persona_id IS NOT NULL THEN
    -- Nunca permite reasignar silenciosamente un pedido que ya tiene identidad resuelta
    RETURN QUERY SELECT FALSE, 'IDENTIDAD_YA_RESUELTA'::TEXT, NULL::UUID; RETURN;
  END IF;

  IF COALESCE(p_crear_persona, FALSE) THEN
    v_apellido := pg_catalog.btrim(COALESCE(p_apellido, ''));
    v_nombre := pg_catalog.btrim(COALESCE(p_nombre, ''));
    IF p_dni IS NULL OR p_dni !~ '^[0-9]{7,9}$' THEN
      RETURN QUERY SELECT FALSE, 'INVALID_DNI'::TEXT, NULL::UUID; RETURN;
    END IF;
    -- Regla estricta: el alta desde el pedido debe coincidir exactamente con el DNI del pedido
    IF p_dni <> v_pedido.dni THEN
      RETURN QUERY SELECT FALSE, 'DNI_MISMATCH'::TEXT, NULL::UUID; RETURN;
    END IF;
    IF pg_catalog.length(v_apellido) NOT BETWEEN 1 AND 120
       OR pg_catalog.length(v_nombre) NOT BETWEEN 1 AND 120 THEN
      RETURN QUERY SELECT FALSE, 'INVALID_NOMBRE'::TEXT, NULL::UUID; RETURN;
    END IF;

    v_etapa_padron := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_etapa, '')), 60), '');

    INSERT INTO public.personas (dni, apellido, nombre, etapa_referencia)
    VALUES (p_dni, v_apellido, v_nombre, v_etapa_padron)
    ON CONFLICT (dni) DO NOTHING
    RETURNING id INTO v_target;

    IF v_target IS NULL THEN
      -- Ya existe una persona con ese DNI: debe vincularse explícitamente, nunca duplicarse
      SELECT per.id INTO v_target FROM public.personas AS per WHERE per.dni = p_dni;
      RETURN QUERY SELECT FALSE, 'PERSONA_YA_EXISTE'::TEXT, v_target; RETURN;
    END IF;

    INSERT INTO public.ravioles_pedidos_eventos (pedido_id, tipo, responsable, detalle)
    VALUES (v_pedido.id, 'PERSONA_CREADA', v_resp,
            pg_catalog.jsonb_build_object(
              'persona_id', v_target,
              'dni_coincide_con_pedido', TRUE
            ));
  ELSE
    IF p_persona_id IS NULL THEN
      RETURN QUERY SELECT FALSE, 'PERSONA_NOT_FOUND'::TEXT, NULL::UUID; RETURN;
    END IF;
    SELECT * INTO v_persona FROM public.personas AS per WHERE per.id = p_persona_id FOR SHARE;
    IF NOT FOUND THEN
      RETURN QUERY SELECT FALSE, 'PERSONA_NOT_FOUND'::TEXT, NULL::UUID; RETURN;
    END IF;
    -- Regla estricta: no se puede vincular a una persona cuyo DNI difiera del pedido
    IF v_persona.dni <> v_pedido.dni THEN
      RETURN QUERY SELECT FALSE, 'PERSONA_DNI_MISMATCH'::TEXT, NULL::UUID; RETURN;
    END IF;
    v_target := v_persona.id;
    v_etapa_padron := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(v_persona.etapa_referencia, '')), 60), '');
  END IF;

  UPDATE public.ravioles_pedidos AS rp
  SET persona_id = v_target,
      etapa = v_etapa_padron,
      identidad_estado = 'VERIFICADA_ADMIN',
      identidad_verificada_por = v_resp,
      identidad_verificada_at = now(),
      identidad_excepcion_motivo = NULL,
      updated_at = now()
  WHERE rp.id = v_pedido.id;

  INSERT INTO public.ravioles_pedidos_eventos (pedido_id, tipo, responsable, detalle)
  VALUES (v_pedido.id, 'IDENTIDAD_VERIFICADA', v_resp,
          pg_catalog.jsonb_build_object(
            'persona_id', v_target,
            'identidad_estado_anterior', v_pedido.identidad_estado,
            'persona_creada', COALESCE(p_crear_persona, FALSE),
            'dni_coincide_con_pedido', TRUE
          ));

  RETURN QUERY SELECT TRUE, NULL::TEXT, v_target;
END;
$$;

-- ------------------------------------------------------------------------------
-- 7. RPC: excepción administrativa explícita de identidad (error de tipeo de DNI)
--    Flujo separado y explícito, únicamente para pedidos PENDIENTE con estado
--    NO_ENCONTRADA. Exige motivo obligatorio (10..300 chars) y deja auditoría.
--    Conserva inmutable el DNI declarado originalmente en el pedido.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rav_corregir_identidad_excepcion(
  p_pedido_id UUID,
  p_responsable TEXT,
  p_persona_id UUID,
  p_motivo TEXT
)
RETURNS TABLE (
  ok BOOLEAN,
  error_code TEXT,
  persona_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
#variable_conflict use_column
DECLARE
  v_pedido public.ravioles_pedidos%ROWTYPE;
  v_resp TEXT;
  v_motivo TEXT;
  v_persona public.personas%ROWTYPE;
BEGIN
  v_resp := pg_catalog.btrim(COALESCE(p_responsable, ''));
  IF pg_catalog.length(v_resp) NOT BETWEEN 2 AND 120 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_RESPONSABLE'::TEXT, NULL::UUID; RETURN;
  END IF;

  v_motivo := pg_catalog.btrim(COALESCE(p_motivo, ''));
  IF pg_catalog.length(v_motivo) NOT BETWEEN 10 AND 300 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_MOTIVO'::TEXT, NULL::UUID; RETURN;
  END IF;

  SELECT * INTO v_pedido FROM public.ravioles_pedidos AS rp WHERE rp.id = p_pedido_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'PEDIDO_NOT_FOUND'::TEXT, NULL::UUID; RETURN;
  END IF;
  IF v_pedido.estado_pago <> 'PENDIENTE' THEN
    RETURN QUERY SELECT FALSE, 'ESTADO_INVALIDO'::TEXT, NULL::UUID; RETURN;
  END IF;
  IF v_pedido.identidad_estado <> 'NO_ENCONTRADA' OR v_pedido.persona_id IS NOT NULL THEN
    -- Si un pedido COINCIDENCIA_DECLARADA pertenece a otra persona, debe RECHAZARSE (no reasignarse).
    RETURN QUERY SELECT FALSE, 'IDENTIDAD_YA_RESUELTA'::TEXT, NULL::UUID; RETURN;
  END IF;

  IF p_persona_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'PERSONA_NOT_FOUND'::TEXT, NULL::UUID; RETURN;
  END IF;
  SELECT * INTO v_persona FROM public.personas AS per WHERE per.id = p_persona_id FOR SHARE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'PERSONA_NOT_FOUND'::TEXT, NULL::UUID; RETURN;
  END IF;

  IF v_persona.dni = v_pedido.dni THEN
    -- Si el DNI coincide, corresponde el flujo estándar rav_resolver_identidad
    RETURN QUERY SELECT FALSE, 'USE_STANDARD_LINK'::TEXT, v_persona.id; RETURN;
  END IF;

  UPDATE public.ravioles_pedidos AS rp
  SET persona_id = v_persona.id,
      etapa = NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(v_persona.etapa_referencia, '')), 60), ''),
      identidad_estado = 'EXCEPCION_ADMIN',
      identidad_verificada_por = v_resp,
      identidad_verificada_at = now(),
      identidad_excepcion_motivo = v_motivo,
      updated_at = now()
  WHERE rp.id = v_pedido.id;

  INSERT INTO public.ravioles_pedidos_eventos (pedido_id, tipo, responsable, detalle)
  VALUES (v_pedido.id, 'IDENTIDAD_EXCEPCION_ADMIN', v_resp,
          pg_catalog.jsonb_build_object(
            'persona_id', v_persona.id,
            'identidad_estado_anterior', v_pedido.identidad_estado,
            'dni_coincide_con_pedido', FALSE,
            'motivo', v_motivo
          ));

  RETURN QUERY SELECT TRUE, NULL::TEXT, v_persona.id;
END;
$$;

-- ------------------------------------------------------------------------------
-- 8. RPC: aprobar pedido + acreditar saldo (atómico e idempotente)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rav_aprobar_pedido(
  p_pedido_id UUID,
  p_responsable TEXT
)
RETURNS TABLE (
  ok BOOLEAN,
  error_code TEXT,
  already_approved BOOLEAN,
  movimiento_id UUID,
  credito BIGINT,
  nuevo_saldo BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
#variable_conflict use_column
DECLARE
  v_pedido public.ravioles_pedidos%ROWTYPE;
  v_persona public.personas%ROWTYPE;
  v_resp TEXT;
  v_mov RECORD;
  v_check public.saldos_movimientos%ROWTYPE;
  v_idem TEXT;
  v_concepto TEXT;
BEGIN
  v_resp := pg_catalog.btrim(COALESCE(p_responsable, ''));
  IF pg_catalog.length(v_resp) NOT BETWEEN 2 AND 120 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_RESPONSABLE'::TEXT, FALSE, NULL::UUID, 0::BIGINT, NULL::BIGINT; RETURN;
  END IF;

  -- Serializa aprobaciones concurrentes del mismo pedido (orden de lock: pedido -> persona)
  SELECT * INTO v_pedido FROM public.ravioles_pedidos AS rp WHERE rp.id = p_pedido_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'PEDIDO_NOT_FOUND'::TEXT, FALSE, NULL::UUID, 0::BIGINT, NULL::BIGINT; RETURN;
  END IF;

  IF v_pedido.estado_pago = 'APROBADO' THEN
    RETURN QUERY SELECT TRUE, NULL::TEXT, TRUE, v_pedido.movimiento_saldo_id, v_pedido.credito_total, NULL::BIGINT;
    RETURN;
  END IF;
  IF v_pedido.estado_pago <> 'PENDIENTE' THEN
    RETURN QUERY SELECT FALSE, 'ESTADO_INVALIDO'::TEXT, FALSE, NULL::UUID, 0::BIGINT, NULL::BIGINT; RETURN;
  END IF;
  IF v_pedido.persona_id IS NULL OR v_pedido.identidad_estado = 'NO_ENCONTRADA' THEN
    RETURN QUERY SELECT FALSE, 'IDENTIDAD_NO_VERIFICADA'::TEXT, FALSE, NULL::UUID, 0::BIGINT, NULL::BIGINT; RETURN;
  END IF;

  -- Bloquear la persona en el mismo orden de lock que campa_registrar_movimiento_saldo
  -- y verificar el invariante de identidad antes de acreditar cualquier peso.
  SELECT * INTO v_persona FROM public.personas AS per WHERE per.id = v_pedido.persona_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'PERSONA_NOT_FOUND'::TEXT, FALSE, NULL::UUID, 0::BIGINT, NULL::BIGINT; RETURN;
  END IF;

  IF v_pedido.identidad_estado = 'EXCEPCION_ADMIN' THEN
    IF v_pedido.identidad_excepcion_motivo IS NULL
       OR v_pedido.identidad_verificada_por IS NULL
       OR v_pedido.identidad_verificada_at IS NULL THEN
      RETURN QUERY SELECT FALSE, 'EXCEPCION_INCONSISTENTE'::TEXT, FALSE, NULL::UUID, 0::BIGINT, NULL::BIGINT; RETURN;
    END IF;
  ELSE
    -- Para COINCIDENCIA_DECLARADA y VERIFICADA_ADMIN, el DNI de la persona destino
    -- DEBE coincidir exactamente con el DNI declarado en el pedido.
    IF v_persona.dni <> v_pedido.dni THEN
      RETURN QUERY SELECT FALSE, 'PERSONA_DNI_MISMATCH'::TEXT, FALSE, NULL::UUID, 0::BIGINT, NULL::BIGINT; RETURN;
    END IF;
  END IF;

  v_idem := 'ravioles:pedido:' || v_pedido.id::TEXT;
  v_concepto := pg_catalog.format(
    'Venta de ravioles: %s caja(s) (%s pollo, %s verdura) · pedido %s',
    v_pedido.total_cajas, v_pedido.cajas_pollo, v_pedido.cajas_verdura,
    pg_catalog.upper(pg_catalog.left(v_pedido.id::TEXT, 8))
  );

  SELECT * INTO v_mov
  FROM public.campa_registrar_movimiento_saldo(
    v_pedido.persona_id,
    'CREDITO',
    v_pedido.credito_total,
    v_concepto,
    'VENTA_RAVIOLES',
    v_resp,
    v_idem,
    'ravioles_pedidos:' || v_pedido.id::TEXT,
    pg_catalog.jsonb_build_object(
      'origen', 'modulo_ravioles',
      'pedido_id', v_pedido.id,
      'campania', v_pedido.campania,
      'identidad_estado', v_pedido.identidad_estado,
      'identidad_excepcion', v_pedido.identidad_estado = 'EXCEPCION_ADMIN',
      'cajas_pollo', v_pedido.cajas_pollo,
      'cajas_verdura', v_pedido.cajas_verdura,
      'precio_caja', v_pedido.precio_caja,
      'credito_caja', v_pedido.credito_caja,
      'importe_venta', v_pedido.importe_total
    )
  );

  IF v_mov IS NULL OR v_mov.ok IS DISTINCT FROM TRUE THEN
    RETURN QUERY SELECT FALSE, ('SALDO_' || COALESCE(v_mov.error_code, 'ERROR'))::TEXT, FALSE, NULL::UUID, 0::BIGINT, NULL::BIGINT;
    RETURN;
  END IF;

  -- Defensa en profundidad (incluye cobertura ante H-08): el movimiento acreditado
  -- debe corresponder exactamente a esta persona, tipo, importe y categoría.
  SELECT * INTO v_check FROM public.saldos_movimientos AS m WHERE m.id = v_mov.movimiento_id;
  IF NOT FOUND
     OR v_check.persona_id <> v_pedido.persona_id
     OR v_check.tipo <> 'CREDITO'
     OR v_check.importe <> v_pedido.credito_total
     OR v_check.categoria <> 'VENTA_RAVIOLES' THEN
    RAISE EXCEPTION 'RAVIOLES_MOVIMIENTO_INCONSISTENTE' USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.ravioles_pedidos AS rp
  SET estado_pago = 'APROBADO',
      movimiento_saldo_id = v_check.id,
      revisado_por = v_resp,
      revisado_at = now(),
      motivo_rechazo = NULL,
      updated_at = now()
  WHERE rp.id = v_pedido.id;

  INSERT INTO public.ravioles_pedidos_eventos (pedido_id, tipo, responsable, detalle)
  VALUES (v_pedido.id, 'APROBADO', v_resp,
          pg_catalog.jsonb_build_object(
            'movimiento_id', v_check.id,
            'credito', v_pedido.credito_total,
            'importe_venta', v_pedido.importe_total,
            'identidad_estado', v_pedido.identidad_estado,
            'movimiento_preexistente', COALESCE(v_mov.already_existed, FALSE)
          ));

  RETURN QUERY SELECT TRUE, NULL::TEXT, FALSE, v_check.id, v_pedido.credito_total, v_mov.nuevo_saldo::BIGINT;
END;
$$;

-- ------------------------------------------------------------------------------
-- 9. RPC: rechazar pedido (sin impacto en saldos)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rav_rechazar_pedido(
  p_pedido_id UUID,
  p_responsable TEXT,
  p_motivo TEXT
)
RETURNS TABLE (
  ok BOOLEAN,
  error_code TEXT,
  already_rejected BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
#variable_conflict use_column
DECLARE
  v_pedido public.ravioles_pedidos%ROWTYPE;
  v_resp TEXT;
  v_motivo TEXT;
BEGIN
  v_resp := pg_catalog.btrim(COALESCE(p_responsable, ''));
  IF pg_catalog.length(v_resp) NOT BETWEEN 2 AND 120 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_RESPONSABLE'::TEXT, FALSE; RETURN;
  END IF;
  v_motivo := pg_catalog.btrim(COALESCE(p_motivo, ''));
  IF pg_catalog.length(v_motivo) NOT BETWEEN 3 AND 300 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_MOTIVO'::TEXT, FALSE; RETURN;
  END IF;

  SELECT * INTO v_pedido FROM public.ravioles_pedidos AS rp WHERE rp.id = p_pedido_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'PEDIDO_NOT_FOUND'::TEXT, FALSE; RETURN;
  END IF;
  IF v_pedido.estado_pago = 'RECHAZADO' THEN
    RETURN QUERY SELECT TRUE, NULL::TEXT, TRUE; RETURN;
  END IF;
  IF v_pedido.estado_pago <> 'PENDIENTE' THEN
    -- Un pedido aprobado no se rechaza: se revierte (movimiento compensatorio)
    RETURN QUERY SELECT FALSE, 'ESTADO_INVALIDO'::TEXT, FALSE; RETURN;
  END IF;

  UPDATE public.ravioles_pedidos AS rp
  SET estado_pago = 'RECHAZADO',
      revisado_por = v_resp,
      revisado_at = now(),
      motivo_rechazo = v_motivo,
      updated_at = now()
  WHERE rp.id = v_pedido.id;

  INSERT INTO public.ravioles_pedidos_eventos (pedido_id, tipo, responsable, detalle)
  VALUES (v_pedido.id, 'RECHAZADO', v_resp, pg_catalog.jsonb_build_object('motivo', v_motivo));

  RETURN QUERY SELECT TRUE, NULL::TEXT, FALSE;
END;
$$;

-- ------------------------------------------------------------------------------
-- 10. RPC: revertir aprobación (movimiento compensatorio vía RPC existente)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rav_revertir_aprobacion(
  p_pedido_id UUID,
  p_responsable TEXT,
  p_motivo TEXT
)
RETURNS TABLE (
  ok BOOLEAN,
  error_code TEXT,
  already_reverted BOOLEAN,
  reversion_movimiento_id UUID,
  nuevo_saldo BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
#variable_conflict use_column
DECLARE
  v_pedido public.ravioles_pedidos%ROWTYPE;
  v_resp TEXT;
  v_motivo TEXT;
  v_rev RECORD;
  v_rev_id UUID;
  v_saldo BIGINT := NULL;
  v_sincronizado BOOLEAN := FALSE;
BEGIN
  v_resp := pg_catalog.btrim(COALESCE(p_responsable, ''));
  IF pg_catalog.length(v_resp) NOT BETWEEN 2 AND 120 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_RESPONSABLE'::TEXT, FALSE, NULL::UUID, NULL::BIGINT; RETURN;
  END IF;
  v_motivo := pg_catalog.btrim(COALESCE(p_motivo, ''));
  IF pg_catalog.length(v_motivo) NOT BETWEEN 3 AND 180 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_MOTIVO'::TEXT, FALSE, NULL::UUID, NULL::BIGINT; RETURN;
  END IF;

  SELECT * INTO v_pedido FROM public.ravioles_pedidos AS rp WHERE rp.id = p_pedido_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'PEDIDO_NOT_FOUND'::TEXT, FALSE, NULL::UUID, NULL::BIGINT; RETURN;
  END IF;
  IF v_pedido.estado_pago = 'REVERTIDO' THEN
    RETURN QUERY SELECT TRUE, NULL::TEXT, TRUE, v_pedido.reversion_movimiento_id, NULL::BIGINT; RETURN;
  END IF;
  IF v_pedido.estado_pago <> 'APROBADO' OR v_pedido.movimiento_saldo_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'ESTADO_INVALIDO'::TEXT, FALSE, NULL::UUID, NULL::BIGINT; RETURN;
  END IF;

  -- Si el pedido ya figura como RETIRADO, bloquear reversión iniciada desde Ravioles
  -- para evitar dejar pedidos REVERTIDO + RETIRADO invisibles en el panel de entrega,
  -- salvo que el crédito ya haya sido revertido previamente desde Saldos General (sincronización).
  IF v_pedido.estado_retiro = 'RETIRADO'
     AND NOT EXISTS (
       SELECT 1
       FROM public.saldos_movimientos AS m
       WHERE m.reversion_de_id = v_pedido.movimiento_saldo_id
         AND m.persona_id = v_pedido.persona_id
     ) THEN
    RETURN QUERY SELECT FALSE, 'RETIRO_YA_REGISTRADO'::TEXT, FALSE, NULL::UUID, NULL::BIGINT; RETURN;
  END IF;

  SELECT * INTO v_rev
  FROM public.campa_revertir_movimiento_saldo(
    v_pedido.movimiento_saldo_id,
    v_resp,
    v_motivo,
    'rev:' || v_pedido.movimiento_saldo_id::TEXT
  );

  IF v_rev.ok IS TRUE THEN
    v_rev_id := v_rev.movimiento_id;
    v_saldo := v_rev.nuevo_saldo;
  ELSIF v_rev.error_code = 'ALREADY_REVERSED' THEN
    -- El crédito ya fue revertido desde el panel de Saldos: solo sincronizar el pedido
    SELECT m.id INTO v_rev_id
    FROM public.saldos_movimientos AS m
    WHERE m.reversion_de_id = v_pedido.movimiento_saldo_id
      AND m.persona_id = v_pedido.persona_id;
    v_sincronizado := TRUE;
  ELSE
    RETURN QUERY SELECT FALSE, ('SALDO_' || COALESCE(v_rev.error_code, 'ERROR'))::TEXT, FALSE, NULL::UUID, NULL::BIGINT;
    RETURN;
  END IF;

  IF v_rev_id IS NULL THEN
    RAISE EXCEPTION 'RAVIOLES_REVERSION_INCONSISTENTE' USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.ravioles_pedidos AS rp
  SET estado_pago = 'REVERTIDO',
      reversion_movimiento_id = v_rev_id,
      revertido_por = v_resp,
      revertido_at = now(),
      motivo_reversion = v_motivo,
      updated_at = now()
  WHERE rp.id = v_pedido.id;

  INSERT INTO public.ravioles_pedidos_eventos (pedido_id, tipo, responsable, detalle)
  VALUES (v_pedido.id, 'REVERTIDO', v_resp,
          pg_catalog.jsonb_build_object(
            'motivo', v_motivo,
            'movimiento_original_id', v_pedido.movimiento_saldo_id,
            'reversion_movimiento_id', v_rev_id,
            'sincronizado_desde_saldos', v_sincronizado,
            'estaba_retirado', (v_pedido.estado_retiro = 'RETIRADO')
          ));

  RETURN QUERY SELECT TRUE, NULL::TEXT, FALSE, v_rev_id, v_saldo;
END;
$$;

-- ------------------------------------------------------------------------------
-- 11. RPC: registrar / anular retiro (independiente del pago, exige APROBADO)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rav_registrar_retiro(
  p_pedido_id UUID,
  p_retirado BOOLEAN,
  p_responsable TEXT,
  p_observaciones TEXT
)
RETURNS TABLE (
  ok BOOLEAN,
  error_code TEXT,
  sin_cambios BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
#variable_conflict use_column
DECLARE
  v_pedido public.ravioles_pedidos%ROWTYPE;
  v_resp TEXT;
  v_obs TEXT;
BEGIN
  v_resp := pg_catalog.btrim(COALESCE(p_responsable, ''));
  IF pg_catalog.length(v_resp) NOT BETWEEN 2 AND 120 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_RESPONSABLE'::TEXT, FALSE; RETURN;
  END IF;
  v_obs := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_observaciones, '')), 300), '');

  SELECT * INTO v_pedido FROM public.ravioles_pedidos AS rp WHERE rp.id = p_pedido_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'PEDIDO_NOT_FOUND'::TEXT, FALSE; RETURN;
  END IF;

  IF COALESCE(p_retirado, FALSE) THEN
    IF v_pedido.estado_retiro = 'RETIRADO' THEN
      RETURN QUERY SELECT TRUE, NULL::TEXT, TRUE; RETURN;
    END IF;
    IF v_pedido.estado_pago <> 'APROBADO' THEN
      RETURN QUERY SELECT FALSE, 'PAGO_NO_APROBADO'::TEXT, FALSE; RETURN;
    END IF;
    UPDATE public.ravioles_pedidos AS rp
    SET estado_retiro = 'RETIRADO',
        retirado_at = now(),
        retiro_registrado_por = v_resp,
        retiro_observaciones = v_obs,
        updated_at = now()
    WHERE rp.id = v_pedido.id;
    INSERT INTO public.ravioles_pedidos_eventos (pedido_id, tipo, responsable, detalle)
    VALUES (v_pedido.id, 'RETIRO_CONFIRMADO', v_resp,
            pg_catalog.jsonb_build_object('total_cajas', v_pedido.total_cajas, 'observaciones', v_obs));
  ELSE
    IF v_pedido.estado_retiro = 'PENDIENTE' THEN
      RETURN QUERY SELECT TRUE, NULL::TEXT, TRUE; RETURN;
    END IF;
    UPDATE public.ravioles_pedidos AS rp
    SET estado_retiro = 'PENDIENTE',
        retirado_at = NULL,
        retiro_registrado_por = NULL,
        retiro_observaciones = v_obs,
        updated_at = now()
    WHERE rp.id = v_pedido.id;
    INSERT INTO public.ravioles_pedidos_eventos (pedido_id, tipo, responsable, detalle)
    VALUES (v_pedido.id, 'RETIRO_ANULADO', v_resp,
            pg_catalog.jsonb_build_object(
              'retirado_at_anterior', v_pedido.retirado_at,
              'registrado_por_anterior', v_pedido.retiro_registrado_por,
              'observaciones', v_obs
            ));
  END IF;

  RETURN QUERY SELECT TRUE, NULL::TEXT, FALSE;
END;
$$;

-- ------------------------------------------------------------------------------
-- 12. Propiedad y permisos de las 7 RPCs (EXECUTE exclusivo de service_role)
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_sig TEXT;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY[
    'public.rav_registrar_pedido(text,text,text,uuid,text,text,text,integer,integer,text,text,integer,text)',
    'public.rav_resolver_identidad(uuid,text,uuid,boolean,text,text,text,text)',
    'public.rav_corregir_identidad_excepcion(uuid,text,uuid,text)',
    'public.rav_aprobar_pedido(uuid,text)',
    'public.rav_rechazar_pedido(uuid,text,text)',
    'public.rav_revertir_aprobacion(uuid,text,text)',
    'public.rav_registrar_retiro(uuid,boolean,text,text)'
  ] LOOP
    EXECUTE pg_catalog.format('ALTER FUNCTION %s OWNER TO postgres', v_sig);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', v_sig);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM anon', v_sig);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM authenticated', v_sig);
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO service_role', v_sig);
  END LOOP;
END $$;

COMMIT;
