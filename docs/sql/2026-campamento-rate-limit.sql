-- ==============================================================================
-- MIGRACIÓN DE SEGURIDAD FASE 2 (REVISIÓN 3.5):
-- RATE LIMITING INDEPENDIENTE + IDEMPOTENCIA CON LEASE, REGISTRO TRANSACCIONAL,
-- RECONCILIACIÓN SERIALIZADA EN POSTGRESQL, TRANSACCIÓN DDL ATÓMICA,
-- ENDURECIMIENTO DEFINITIVO DE SECURITY DEFINER (SET search_path = pg_catalog),
-- PRIVILEGIOS DE ESQUEMA PUBLIC (SIN CREATE PARA SERVICE_ROLE) Y LIMPIEZA CONCURRENTE AISLADA [SEC-01, SEC-06]
-- Proyecto Supabase destino: camrevoc-campa (Módulo Campamentos)
--
-- ⚠️ ESTADO: PENDIENTE DE EJECUCIÓN MANUAL EN SUPABASE.
-- ⚠️ ESTE SCRIPT NO FUE EJECUTADO AUTOMÁTICAMENTE POR EL AGENTE.
-- ==============================================================================
--
-- Propósito:
--   1. [SEC-06] Endurecimiento definitivo de funciones SECURITY DEFINER:
--        - Todas las funciones se declaran explícitamente con SECURITY DEFINER
--          y propietario `postgres`.
--        - `SET search_path = pg_catalog` estricto: NO se incluye `public` ni
--          `pg_temp` en la ruta de búsqueda, erradicando cualquier riesgo de
--          suplantación de funciones, operadores o secuestro por tablas temporales.
--        - Todas las referencias a tablas del proyecto (`public.campa_rate_limits`,
--          `public.campa_pago_idempotency`, `public.pagos`) y types están
--          plenamente cualificadas por esquema.
--        - Distinción rigurosa entre funciones ordinarias del catálogo (`pg_catalog.*`)
--          y construcciones gramaticales especiales de SQL (`COALESCE`, `GREATEST`,
--          `EXTRACT`) que no admiten prefijo de esquema.
--        - Privilegios de esquema public: revocación de CREATE a PUBLIC, anon
--          y authenticated; USAGE restringido.
--        - Permisos mínimos de funciones: REVOKE ALL para PUBLIC, anon y
--          authenticated; GRANT EXECUTE exclusivo para `service_role`.
--        - Cero uso de CASCADE (bajas seguras con RESTRICT).
--   2. [SEC-01] Protocolo de concurrencia e idempotencia atómica:
--        - Eliminación de limpiezas transversales desincronizadas en el claim:
--          cada claim opera exclusivamente sobre su propia clave bajo su advisory lock.
--        - Misma clave de bloqueo transaccional derivado de 64 bits para claim,
--          renovación, registro y reconciliación:
--            v_lock_key := pg_catalog.hashtextextended('idemp:' || p_idempotency_key, 20261108);
--        - Garantía estricta de que ningún pago puede insertarse sin validar el
--          claim y el lease activo dentro de la misma transacción PostgreSQL.
--        - Reconciliación serializada conservadora: ante error o ambigüedad,
--          NUNCA se elimina el comprobante de Storage.
--   3. [SEC-02] Limpieza segura de sobrecargas obsoletas de Rev 2.1 con RESTRICT.
--   4. [SEC-03] Compatibilidad retroactiva no destructiva de `campa_pago_idempotency`.
-- ==============================================================================

-- ==============================================================================
-- PARTE 0: PRIVILEGIOS DE ESQUEMA Y LIMPIEZA DE SOBRECARGAS OBSOLETAS [SEC-02, SEC-06]
-- ==============================================================================
BEGIN;

-- 0.1 Protección del esquema public: impedir creación de objetos a roles no autorizados
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM anon;
REVOKE CREATE ON SCHEMA public FROM authenticated;
REVOKE CREATE ON SCHEMA public FROM service_role;
GRANT USAGE ON SCHEMA public TO anon;
GRANT USAGE ON SCHEMA public TO authenticated;
GRANT USAGE ON SCHEMA public TO service_role;
GRANT USAGE, CREATE ON SCHEMA public TO postgres;

-- 0.2 Eliminar exclusivamente las firmas antiguas de versiones previas si existen (RESTRICT):
DROP FUNCTION IF EXISTS public.campa_claim_pago_idempotency(TEXT, INTEGER) RESTRICT;
DROP FUNCTION IF EXISTS public.campa_complete_pago_idempotency(TEXT, BOOLEAN) RESTRICT;
DROP FUNCTION IF EXISTS public.campa_reconciliar_pago_idempotency(TEXT, TEXT, BOOLEAN) RESTRICT;

-- ==============================================================================
-- PARTE 1: TABLA Y FUNCIÓN RPC DE RATE LIMITING INDEPENDIENTE
-- ==============================================================================

CREATE TABLE IF NOT EXISTS public.campa_rate_limits (
  scope TEXT NOT NULL,
  subject_hash TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 1 CHECK (attempt_count >= 0),
  window_started_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  blocked_until TIMESTAMPTZ NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT campa_rate_limits_pkey PRIMARY KEY (scope, subject_hash),
  CONSTRAINT campa_rate_limits_scope_check CHECK (
    scope IN (
      'familia_buscar_dni_ip',
      'familia_buscar_dni_dni',
      'familia_subir_pago_ip',
      'familia_subir_pago_dni'
    )
  ),
  CONSTRAINT campa_rate_limits_subject_hash_check CHECK (
    subject_hash ~ '^[0-9a-f]{64}$'
  )
);

CREATE INDEX IF NOT EXISTS idx_campa_rate_limits_updated_at
  ON public.campa_rate_limits (updated_at);

COMMENT ON TABLE public.campa_rate_limits IS
  'Contadores independientes de rate limiting por IP y por DNI para Campamentos. Almacena únicamente hashes HMAC-SHA256.';

ALTER TABLE public.campa_rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.campa_rate_limits FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.campa_rate_limits FROM PUBLIC;
REVOKE ALL ON TABLE public.campa_rate_limits FROM anon;
REVOKE ALL ON TABLE public.campa_rate_limits FROM authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.campa_rate_limits TO service_role;
ALTER TABLE public.campa_rate_limits OWNER TO postgres;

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
    'familia_subir_pago_dni'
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

-- ==============================================================================
-- PARTE 2: TABLA Y FUNCIONES RPC DE IDEMPOTENCIA CON LEASE Y REGISTRO ATÓMICO
-- ==============================================================================

-- 1. Crear tabla con estructura completa si no existe previamente:
CREATE TABLE IF NOT EXISTS public.campa_pago_idempotency (
  idempotency_key TEXT PRIMARY KEY,
  claim_token TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PROCESSING', 'COMPLETED')),
  comprobante_url TEXT NULL,
  lease_expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT campa_pago_idempotency_key_check CHECK (
    idempotency_key ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT campa_pago_idempotency_claim_token_check CHECK (
    claim_token ~ '^[0-9a-f]{64}$'
  )
);

-- 2. Migración compatible si la tabla ya existía con esquema previo [SEC-03]:
DO $$
BEGIN
  -- Agregar columna claim_token si no existe (como nullable temporalmente)
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'campa_pago_idempotency'
      AND column_name = 'claim_token'
  ) THEN
    ALTER TABLE public.campa_pago_idempotency ADD COLUMN claim_token TEXT;
  END IF;

  -- Agregar columna lease_expires_at si no existe (como nullable temporalmente)
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'campa_pago_idempotency'
      AND column_name = 'lease_expires_at'
  ) THEN
    ALTER TABLE public.campa_pago_idempotency ADD COLUMN lease_expires_at TIMESTAMPTZ;
  END IF;

  -- Agregar columna comprobante_url si no existe (asociación verificable archivo <-> operación confirmada)
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'campa_pago_idempotency'
      AND column_name = 'comprobante_url'
  ) THEN
    ALTER TABLE public.campa_pago_idempotency ADD COLUMN comprobante_url TEXT NULL;
  END IF;
END $$;

-- 3. Migrar filas preexistentes sin borrar datos:
--    - COMPLETED: lease ya concluido (lease_expires_at = updated_at) y claim_token determinístico derivado de la clave.
--    - PROCESSING: lease estimado en 5 min desde updated_at y claim_token determinístico derivado de la clave.
UPDATE public.campa_pago_idempotency
SET
  claim_token = COALESCE(
    claim_token,
    pg_catalog.encode(pg_catalog.sha256(('migrated-claim:' || idempotency_key)::bytea), 'hex')
  ),
  lease_expires_at = COALESCE(
    lease_expires_at,
    CASE
      WHEN status = 'COMPLETED' THEN updated_at
      ELSE updated_at + INTERVAL '5 minutes'
    END
  )
WHERE claim_token IS NULL OR lease_expires_at IS NULL;

-- 4. Aplicar restricciones NOT NULL y CHECK de formato una vez poblados los datos existentes:
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'campa_pago_idempotency'
      AND column_name = 'claim_token'
      AND is_nullable = 'YES'
  ) THEN
    ALTER TABLE public.campa_pago_idempotency ALTER COLUMN claim_token SET NOT NULL;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'campa_pago_idempotency'
      AND column_name = 'lease_expires_at'
      AND is_nullable = 'YES'
  ) THEN
    ALTER TABLE public.campa_pago_idempotency ALTER COLUMN lease_expires_at SET NOT NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'campa_pago_idempotency_claim_token_check'
  ) THEN
    ALTER TABLE public.campa_pago_idempotency
      ADD CONSTRAINT campa_pago_idempotency_claim_token_check
      CHECK (claim_token ~ '^[0-9a-f]{64}$');
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_campa_pago_idempotency_expires_at
  ON public.campa_pago_idempotency (expires_at);

CREATE INDEX IF NOT EXISTS idx_campa_pago_idempotency_lease_expires_at
  ON public.campa_pago_idempotency (lease_expires_at)
  WHERE status = 'PROCESSING';

CREATE INDEX IF NOT EXISTS idx_pagos_comprobante_url
  ON public.pagos (comprobante_url)
  WHERE comprobante_url IS NOT NULL;

COMMENT ON TABLE public.campa_pago_idempotency IS
  'Registro atómico de idempotencia con lease renovable (claim_token + lease_expires_at) para operaciones de pago familiar.';

ALTER TABLE public.campa_pago_idempotency ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.campa_pago_idempotency FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.campa_pago_idempotency FROM PUBLIC;
REVOKE ALL ON TABLE public.campa_pago_idempotency FROM anon;
REVOKE ALL ON TABLE public.campa_pago_idempotency FROM authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.campa_pago_idempotency TO service_role;
ALTER TABLE public.campa_pago_idempotency OWNER TO postgres;

-- ------------------------------------------------------------------------------
-- 2.1 Reclamo de Idempotencia con Lease (`campa_claim_pago_idempotency`)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.campa_claim_pago_idempotency(
  p_idempotency_key TEXT,
  p_claim_token TEXT,
  p_lease_seconds INTEGER,
  p_ttl_seconds INTEGER
)
RETURNS TABLE (
  acquired BOOLEAN,
  current_status TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  v_lock_key BIGINT;
  v_row public.campa_pago_idempotency%ROWTYPE;
BEGIN
  IF p_idempotency_key IS NULL OR p_idempotency_key !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_IDEMPOTENCY_KEY' USING ERRCODE = '22023';
  END IF;

  IF p_claim_token IS NULL OR p_claim_token !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_CLAIM_TOKEN' USING ERRCODE = '22023';
  END IF;

  IF p_lease_seconds IS NULL OR p_lease_seconds < 60 OR p_lease_seconds > 1800 THEN
    RAISE EXCEPTION 'INVALID_IDEMPOTENCY_LEASE' USING ERRCODE = '22023';
  END IF;

  IF p_ttl_seconds IS NULL OR p_ttl_seconds < 60 OR p_ttl_seconds > 86400 OR p_ttl_seconds < p_lease_seconds THEN
    RAISE EXCEPTION 'INVALID_IDEMPOTENCY_TTL' USING ERRCODE = '22023';
  END IF;

  v_lock_key := pg_catalog.hashtextextended('idemp:' || p_idempotency_key, 20261108);
  PERFORM pg_catalog.pg_advisory_xact_lock(v_lock_key);

  SELECT *
  INTO v_row
  FROM public.campa_pago_idempotency
  WHERE idempotency_key = p_idempotency_key
  FOR UPDATE;

  IF NOT FOUND THEN
    INSERT INTO public.campa_pago_idempotency (
      idempotency_key,
      claim_token,
      status,
      comprobante_url,
      lease_expires_at,
      created_at,
      updated_at,
      expires_at
    ) VALUES (
      p_idempotency_key,
      p_claim_token,
      'PROCESSING',
      NULL,
      v_now + pg_catalog.make_interval(secs => p_lease_seconds),
      v_now,
      v_now,
      v_now + pg_catalog.make_interval(secs => p_ttl_seconds)
    );

    RETURN QUERY SELECT TRUE AS acquired, 'PROCESSING'::TEXT AS current_status;
    RETURN;
  END IF;

  IF v_row.expires_at <= v_now
     OR (v_row.status = 'PROCESSING' AND v_row.lease_expires_at <= v_now) THEN
    UPDATE public.campa_pago_idempotency
    SET claim_token = p_claim_token,
        status = 'PROCESSING',
        comprobante_url = NULL,
        lease_expires_at = v_now + pg_catalog.make_interval(secs => p_lease_seconds),
        updated_at = v_now,
        expires_at = v_now + pg_catalog.make_interval(secs => p_ttl_seconds)
    WHERE idempotency_key = p_idempotency_key;

    RETURN QUERY SELECT TRUE AS acquired, 'PROCESSING'::TEXT AS current_status;
    RETURN;
  END IF;

  RETURN QUERY SELECT FALSE AS acquired, v_row.status AS current_status;
END;
$$;

-- ------------------------------------------------------------------------------
-- 2.2 Renovación de Lease (`campa_renew_pago_idempotency_lease`)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.campa_renew_pago_idempotency_lease(
  p_idempotency_key TEXT,
  p_claim_token TEXT,
  p_lease_seconds INTEGER
)
RETURNS TABLE (
  renewed BOOLEAN,
  current_status TEXT,
  error_code TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  v_lock_key BIGINT;
  v_row public.campa_pago_idempotency%ROWTYPE;
  v_new_lease TIMESTAMPTZ;
  v_affected INTEGER := 0;
BEGIN
  IF p_idempotency_key IS NULL OR p_idempotency_key !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_IDEMPOTENCY_KEY' USING ERRCODE = '22023';
  END IF;

  IF p_claim_token IS NULL OR p_claim_token !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_CLAIM_TOKEN' USING ERRCODE = '22023';
  END IF;

  IF p_lease_seconds IS NULL OR p_lease_seconds < 60 OR p_lease_seconds > 1800 THEN
    RAISE EXCEPTION 'INVALID_IDEMPOTENCY_LEASE' USING ERRCODE = '22023';
  END IF;

  v_lock_key := pg_catalog.hashtextextended('idemp:' || p_idempotency_key, 20261108);
  PERFORM pg_catalog.pg_advisory_xact_lock(v_lock_key);

  SELECT *
  INTO v_row
  FROM public.campa_pago_idempotency
  WHERE idempotency_key = p_idempotency_key
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, NULL::TEXT, 'IDEMPOTENCY_KEY_NOT_FOUND'::TEXT;
    RETURN;
  END IF;

  IF v_row.claim_token <> p_claim_token THEN
    RETURN QUERY SELECT FALSE, v_row.status, 'CLAIM_TOKEN_MISMATCH'::TEXT;
    RETURN;
  END IF;

  IF v_row.status <> 'PROCESSING' THEN
    RETURN QUERY SELECT FALSE, v_row.status, 'UNEXPECTED_STATUS'::TEXT;
    RETURN;
  END IF;

  IF v_row.lease_expires_at <= v_now OR v_row.expires_at <= v_now THEN
    RETURN QUERY SELECT FALSE, v_row.status, 'IDEMPOTENCY_LEASE_EXPIRED'::TEXT;
    RETURN;
  END IF;

  v_new_lease := v_now + pg_catalog.make_interval(secs => p_lease_seconds);

  UPDATE public.campa_pago_idempotency
  SET lease_expires_at = v_new_lease,
      expires_at = GREATEST(expires_at, v_new_lease),
      updated_at = v_now
  WHERE idempotency_key = p_idempotency_key
    AND claim_token = p_claim_token
    AND status = 'PROCESSING';

  GET DIAGNOSTICS v_affected = ROW_COUNT;
  IF v_affected <> 1 THEN
    RETURN QUERY SELECT FALSE, v_row.status, 'NO_ROWS_AFFECTED'::TEXT;
    RETURN;
  END IF;

  RETURN QUERY SELECT TRUE, 'PROCESSING'::TEXT, NULL::TEXT;
END;
$$;

-- ------------------------------------------------------------------------------
-- 2.3 RPC Transaccional: Registro de Pagos + Finalización de Idempotencia
--     (`campa_registrar_pagos_familia_atomico`)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.campa_registrar_pagos_familia_atomico(
  p_idempotency_key TEXT,
  p_claim_token TEXT,
  p_items JSONB,
  p_comprobante_url TEXT,
  p_observaciones TEXT,
  p_contacto_telefono TEXT,
  p_es_efectivo BOOLEAN,
  p_recibido_por TEXT
)
RETURNS TABLE (
  committed BOOLEAN,
  inserted_count INTEGER,
  error_code TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  v_lock_key BIGINT;
  v_row public.campa_pago_idempotency%ROWTYPE;
  v_expected_count INTEGER;
  v_inserted INTEGER := 0;
  v_updated INTEGER := 0;
  v_item JSONB;
  v_inscripto_id UUID;
  v_monto INTEGER;
BEGIN
  IF p_idempotency_key IS NULL OR p_idempotency_key !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_IDEMPOTENCY_KEY' USING ERRCODE = '22023';
  END IF;

  IF p_claim_token IS NULL OR p_claim_token !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_CLAIM_TOKEN' USING ERRCODE = '22023';
  END IF;

  IF p_comprobante_url IS NULL OR pg_catalog.length(pg_catalog.btrim(p_comprobante_url)) = 0 THEN
    RAISE EXCEPTION 'INVALID_COMPROBANTE_URL' USING ERRCODE = '22023';
  END IF;

  IF p_items IS NULL OR pg_catalog.jsonb_typeof(p_items) <> 'array' THEN
    RAISE EXCEPTION 'INVALID_PAGOS_ITEMS' USING ERRCODE = '22023';
  END IF;

  v_expected_count := pg_catalog.jsonb_array_length(p_items);
  IF v_expected_count < 1 OR v_expected_count > 6 THEN
    RAISE EXCEPTION 'INVALID_PAGOS_ITEMS_COUNT' USING ERRCODE = '22023';
  END IF;

  v_lock_key := pg_catalog.hashtextextended('idemp:' || p_idempotency_key, 20261108);
  PERFORM pg_catalog.pg_advisory_xact_lock(v_lock_key);

  SELECT *
  INTO v_row
  FROM public.campa_pago_idempotency
  WHERE idempotency_key = p_idempotency_key
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 0, 'IDEMPOTENCY_KEY_NOT_FOUND'::TEXT;
    RETURN;
  END IF;

  IF v_row.claim_token <> p_claim_token THEN
    RETURN QUERY SELECT FALSE, 0, 'CLAIM_TOKEN_MISMATCH'::TEXT;
    RETURN;
  END IF;

  IF v_row.status <> 'PROCESSING' THEN
    RETURN QUERY SELECT FALSE, 0, 'UNEXPECTED_STATUS'::TEXT;
    RETURN;
  END IF;

  IF v_row.lease_expires_at <= v_now OR v_row.expires_at <= v_now THEN
    RETURN QUERY SELECT FALSE, 0, 'IDEMPOTENCY_LEASE_EXPIRED'::TEXT;
    RETURN;
  END IF;

  FOR v_item IN SELECT * FROM pg_catalog.jsonb_array_elements(p_items)
  LOOP
    BEGIN
      v_inscripto_id := (v_item->>'inscripto_id')::UUID;
      v_monto := (v_item->>'monto')::INTEGER;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'INVALID_PAGO_ITEM_FORMAT' USING ERRCODE = '22023';
    END;

    IF v_inscripto_id IS NULL OR v_monto IS NULL OR v_monto <= 0 OR v_monto > 5000000 THEN
      RAISE EXCEPTION 'INVALID_PAGO_ITEM_VALUES' USING ERRCODE = '22023';
    END IF;

    INSERT INTO public.pagos (
      inscripto_id,
      monto,
      comprobante_url,
      observaciones,
      registrado_por,
      estado,
      subido_por,
      contacto_telefono,
      es_efectivo,
      recibido_por
    ) VALUES (
      v_inscripto_id,
      v_monto,
      p_comprobante_url,
      p_observaciones,
      NULL,
      'PENDIENTE',
      'FAMILIA',
      p_contacto_telefono,
      COALESCE(p_es_efectivo, FALSE),
      CASE WHEN COALESCE(p_es_efectivo, FALSE) THEN p_recibido_por ELSE NULL END
    );

    v_inserted := v_inserted + 1;
  END LOOP;

  IF v_inserted <> v_expected_count THEN
    RAISE EXCEPTION 'PAGOS_INSERT_COUNT_MISMATCH' USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.campa_pago_idempotency
  SET status = 'COMPLETED',
      comprobante_url = pg_catalog.btrim(p_comprobante_url),
      lease_expires_at = v_now,
      updated_at = v_now
  WHERE idempotency_key = p_idempotency_key
    AND claim_token = p_claim_token
    AND status = 'PROCESSING'
    AND lease_expires_at > v_now
    AND expires_at > v_now;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated <> 1 THEN
    RAISE EXCEPTION 'IDEMPOTENCY_FINALIZATION_FAILED' USING ERRCODE = 'P0001';
  END IF;

  RETURN QUERY SELECT TRUE, v_inserted, NULL::TEXT;
END;
$$;

-- ------------------------------------------------------------------------------
-- 2.4 Finalización o Liberación Explícita (`campa_complete_pago_idempotency`)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.campa_complete_pago_idempotency(
  p_idempotency_key TEXT,
  p_claim_token TEXT,
  p_success BOOLEAN
)
RETURNS TABLE (
  completed BOOLEAN,
  previous_status TEXT,
  error_code TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  v_lock_key BIGINT;
  v_row public.campa_pago_idempotency%ROWTYPE;
  v_affected INTEGER := 0;
BEGIN
  IF p_idempotency_key IS NULL OR p_idempotency_key !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_IDEMPOTENCY_KEY' USING ERRCODE = '22023';
  END IF;

  IF p_claim_token IS NULL OR p_claim_token !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_CLAIM_TOKEN' USING ERRCODE = '22023';
  END IF;

  IF p_success IS NULL THEN
    RAISE EXCEPTION 'INVALID_IDEMPOTENCY_OUTCOME' USING ERRCODE = '22023';
  END IF;

  v_lock_key := pg_catalog.hashtextextended('idemp:' || p_idempotency_key, 20261108);
  PERFORM pg_catalog.pg_advisory_xact_lock(v_lock_key);

  SELECT *
  INTO v_row
  FROM public.campa_pago_idempotency
  WHERE idempotency_key = p_idempotency_key
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, NULL::TEXT, 'IDEMPOTENCY_KEY_NOT_FOUND'::TEXT;
    RETURN;
  END IF;

  IF v_row.claim_token <> p_claim_token THEN
    RETURN QUERY SELECT FALSE, v_row.status, 'CLAIM_TOKEN_MISMATCH'::TEXT;
    RETURN;
  END IF;

  IF v_row.status <> 'PROCESSING' THEN
    RETURN QUERY SELECT FALSE, v_row.status, 'UNEXPECTED_STATUS'::TEXT;
    RETURN;
  END IF;

  IF p_success THEN
    IF v_row.lease_expires_at <= v_now OR v_row.expires_at <= v_now THEN
      RETURN QUERY SELECT FALSE, v_row.status, 'IDEMPOTENCY_LEASE_EXPIRED'::TEXT;
      RETURN;
    END IF;

    UPDATE public.campa_pago_idempotency
    SET status = 'COMPLETED',
        lease_expires_at = v_now,
        updated_at = v_now
    WHERE idempotency_key = p_idempotency_key
      AND claim_token = p_claim_token
      AND status = 'PROCESSING';

    GET DIAGNOSTICS v_affected = ROW_COUNT;
    IF v_affected <> 1 THEN
      RETURN QUERY SELECT FALSE, v_row.status, 'NO_ROWS_AFFECTED'::TEXT;
      RETURN;
    END IF;

    RETURN QUERY SELECT TRUE, 'PROCESSING'::TEXT, NULL::TEXT;
  ELSE
    DELETE FROM public.campa_pago_idempotency
    WHERE idempotency_key = p_idempotency_key
      AND claim_token = p_claim_token
      AND status = 'PROCESSING';

    GET DIAGNOSTICS v_affected = ROW_COUNT;
    IF v_affected <> 1 THEN
      RETURN QUERY SELECT FALSE, v_row.status, 'NO_ROWS_AFFECTED'::TEXT;
      RETURN;
    END IF;

    RETURN QUERY SELECT TRUE, 'PROCESSING'::TEXT, NULL::TEXT;
  END IF;
END;
$$;

COMMENT ON FUNCTION public.campa_claim_pago_idempotency(TEXT, TEXT, INTEGER, INTEGER) IS
  'Reclama de forma atómica una clave de idempotencia con claim_token y lease_expires_at antes de subir a Storage.';

COMMENT ON FUNCTION public.campa_renew_pago_idempotency_lease(TEXT, TEXT, INTEGER) IS
  'Renueva el lease de una operación de pago en curso verificando claim_token y estado PROCESSING.';

COMMENT ON FUNCTION public.campa_registrar_pagos_familia_atomico(TEXT, TEXT, JSONB, TEXT, TEXT, TEXT, BOOLEAN, TEXT) IS
  'Verifica la reserva de idempotencia, inserta todos los pagos en public.pagos y marca la clave como COMPLETED en una única transacción PostgreSQL.';

COMMENT ON FUNCTION public.campa_complete_pago_idempotency(TEXT, TEXT, BOOLEAN) IS
  'Completa o libera una reserva de idempotencia verificando explícitamente claim_token, estado y filas afectadas.';

ALTER FUNCTION public.campa_claim_pago_idempotency(TEXT, TEXT, INTEGER, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_claim_pago_idempotency(TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.campa_claim_pago_idempotency(TEXT, TEXT, INTEGER, INTEGER) FROM anon;
REVOKE ALL ON FUNCTION public.campa_claim_pago_idempotency(TEXT, TEXT, INTEGER, INTEGER) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.campa_claim_pago_idempotency(TEXT, TEXT, INTEGER, INTEGER) TO service_role;

ALTER FUNCTION public.campa_renew_pago_idempotency_lease(TEXT, TEXT, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_renew_pago_idempotency_lease(TEXT, TEXT, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.campa_renew_pago_idempotency_lease(TEXT, TEXT, INTEGER) FROM anon;
REVOKE ALL ON FUNCTION public.campa_renew_pago_idempotency_lease(TEXT, TEXT, INTEGER) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.campa_renew_pago_idempotency_lease(TEXT, TEXT, INTEGER) TO service_role;

ALTER FUNCTION public.campa_registrar_pagos_familia_atomico(TEXT, TEXT, JSONB, TEXT, TEXT, TEXT, BOOLEAN, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_registrar_pagos_familia_atomico(TEXT, TEXT, JSONB, TEXT, TEXT, TEXT, BOOLEAN, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.campa_registrar_pagos_familia_atomico(TEXT, TEXT, JSONB, TEXT, TEXT, TEXT, BOOLEAN, TEXT) FROM anon;
REVOKE ALL ON FUNCTION public.campa_registrar_pagos_familia_atomico(TEXT, TEXT, JSONB, TEXT, TEXT, TEXT, BOOLEAN, TEXT) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.campa_registrar_pagos_familia_atomico(TEXT, TEXT, JSONB, TEXT, TEXT, TEXT, BOOLEAN, TEXT) TO service_role;

ALTER FUNCTION public.campa_complete_pago_idempotency(TEXT, TEXT, BOOLEAN) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_complete_pago_idempotency(TEXT, TEXT, BOOLEAN) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.campa_complete_pago_idempotency(TEXT, TEXT, BOOLEAN) FROM anon;
REVOKE ALL ON FUNCTION public.campa_complete_pago_idempotency(TEXT, TEXT, BOOLEAN) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.campa_complete_pago_idempotency(TEXT, TEXT, BOOLEAN) TO service_role;

-- ------------------------------------------------------------------------------
-- 2.5 RPC de Reconciliación Serializada en PostgreSQL
--     (`campa_reconciliar_pago_idempotency`) [SEC-01]
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.campa_reconciliar_pago_idempotency(
  p_idempotency_key TEXT,
  p_claim_token TEXT,
  p_wait_for_lock BOOLEAN DEFAULT FALSE,
  p_comprobante_url TEXT DEFAULT NULL
)
RETURNS TABLE (
  reconciliation_status TEXT,
  is_confirmed BOOLEAN,
  can_compensate_storage BOOLEAN,
  error_code TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_lock_key BIGINT;
  v_row public.campa_pago_idempotency%ROWTYPE;
  v_clean_url TEXT;
  v_referenced_in_pagos BOOLEAN := FALSE;
  v_can_compensate BOOLEAN := FALSE;
BEGIN
  IF p_idempotency_key IS NULL OR p_idempotency_key !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_IDEMPOTENCY_KEY' USING ERRCODE = '22023';
  END IF;

  IF p_claim_token IS NULL OR p_claim_token !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_CLAIM_TOKEN' USING ERRCODE = '22023';
  END IF;

  v_lock_key := pg_catalog.hashtextextended('idemp:' || p_idempotency_key, 20261108);

  IF NOT COALESCE(p_wait_for_lock, FALSE) THEN
    -- Modo no bloqueante: verificar si la transacción original sigue activa reteniendo el lock
    IF NOT pg_catalog.pg_try_advisory_xact_lock(v_lock_key) THEN
      RETURN QUERY SELECT
        'TRANSACTION_STILL_ACTIVE'::TEXT,
        FALSE,
        FALSE,
        'TRANSACTION_STILL_ACTIVE'::TEXT;
      RETURN;
    END IF;
  ELSE
    -- Modo sincronizado: esperar a que la transacción original termine de confirmar o revertir
    PERFORM pg_catalog.pg_advisory_xact_lock(v_lock_key);
  END IF;

  v_clean_url := NULLIF(pg_catalog.btrim(COALESCE(p_comprobante_url, '')), '');

  -- Garantía invariante: si el archivo candidato está referenciado por cualquier pago asentado
  -- en public.pagos, NUNCA puede compensarse ni eliminarse de Storage.
  IF v_clean_url IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.pagos AS pg
      WHERE pg.comprobante_url = v_clean_url
    ) INTO v_referenced_in_pagos;
  END IF;

  -- Con el lock adquirido en esta transacción, es seguro inspeccionar el estado final
  SELECT *
  INTO v_row
  FROM public.campa_pago_idempotency
  WHERE idempotency_key = p_idempotency_key
  FOR UPDATE;

  IF NOT FOUND THEN
    IF v_referenced_in_pagos THEN
      -- La clave pudo haber expirado y sido limpiada tras el commit, pero el pago confirmado existe
      RETURN QUERY SELECT
        'CONFIRMED_COMPLETED'::TEXT,
        TRUE,
        FALSE,
        NULL::TEXT;
      RETURN;
    END IF;

    RETURN QUERY SELECT
      'NOT_FOUND'::TEXT,
      FALSE,
      TRUE,
      'IDEMPOTENCY_KEY_NOT_FOUND'::TEXT;
    RETURN;
  END IF;

  IF v_row.status = 'COMPLETED' THEN
    IF v_row.claim_token = p_claim_token THEN
      RETURN QUERY SELECT
        'CONFIRMED_COMPLETED'::TEXT,
        TRUE,
        FALSE,
        NULL::TEXT;
      RETURN;
    ELSE
      -- El intento consultado (p_claim_token) perdió su lease y otro intento posterior completó
      -- la operación. Solo se autoriza eliminar el archivo temporal de este intento superado si:
      --   1. Se informó explícitamente v_clean_url,
      --   2. v_clean_url NO está asociado a ningún registro en public.pagos, y
      --   3. El comprobante registrado en el intento ganador existe y es distinto a v_clean_url.
      v_can_compensate := (
        v_clean_url IS NOT NULL
        AND NOT v_referenced_in_pagos
        AND v_row.comprobante_url IS NOT NULL
        AND v_row.comprobante_url <> v_clean_url
      );

      RETURN QUERY SELECT
        'SUPERSEDED_COMPLETED'::TEXT,
        FALSE,
        v_can_compensate,
        'CLAIM_TOKEN_SUPERSEDED_BY_COMPLETED'::TEXT;
      RETURN;
    END IF;
  END IF;

  IF v_row.status = 'PROCESSING' THEN
    IF v_row.claim_token = p_claim_token THEN
      -- Se confirma que la transacción original no confirmó (hizo rollback o nunca comiteó).
      -- Invalidamos/liberamos la reserva de forma atómica para impedir commits tardíos:
      DELETE FROM public.campa_pago_idempotency
      WHERE idempotency_key = p_idempotency_key
        AND claim_token = p_claim_token
        AND status = 'PROCESSING';

      RETURN QUERY SELECT
        'CONFIRMED_ABORTED'::TEXT,
        FALSE,
        (NOT v_referenced_in_pagos),
        NULL::TEXT;
      RETURN;
    ELSE
      RETURN QUERY SELECT
        'SUPERSEDED_BY_ANOTHER_CLAIM'::TEXT,
        FALSE,
        (NOT v_referenced_in_pagos),
        'CLAIM_TOKEN_MISMATCH'::TEXT;
      RETURN;
    END IF;
  END IF;

  RETURN QUERY SELECT
    'UNEXPECTED_STATUS'::TEXT,
    FALSE,
    FALSE,
    'UNEXPECTED_STATUS'::TEXT;
END;
$$;

COMMENT ON FUNCTION public.campa_reconciliar_pago_idempotency(TEXT, TEXT, BOOLEAN, TEXT) IS
  'Reconcilia serializadamente el estado de idempotencia post-fallo verificando claim_token, comprobante_url y ausencia de referencias en public.pagos bajo advisory lock.';

ALTER FUNCTION public.campa_reconciliar_pago_idempotency(TEXT, TEXT, BOOLEAN, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_reconciliar_pago_idempotency(TEXT, TEXT, BOOLEAN, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.campa_reconciliar_pago_idempotency(TEXT, TEXT, BOOLEAN, TEXT) FROM anon;
REVOKE ALL ON FUNCTION public.campa_reconciliar_pago_idempotency(TEXT, TEXT, BOOLEAN, TEXT) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.campa_reconciliar_pago_idempotency(TEXT, TEXT, BOOLEAN, TEXT) TO service_role;

-- ------------------------------------------------------------------------------
-- 2.6 Funciones Independientes de Mantenimiento / Limpieza Segura de Expirados [SEC-01]
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.campa_cleanup_expired_idempotency(
  p_batch_size INTEGER DEFAULT 50
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  v_deleted INTEGER := 0;
  v_limit INTEGER;
BEGIN
  v_limit := GREATEST(1, LEAST(COALESCE(p_batch_size, 50), 500));

  DELETE FROM public.campa_pago_idempotency
  WHERE idempotency_key IN (
    SELECT ip.idempotency_key
    FROM public.campa_pago_idempotency AS ip
    WHERE (ip.expires_at <= v_now OR (ip.status = 'PROCESSING' AND ip.lease_expires_at <= v_now))
    LIMIT v_limit
    FOR UPDATE SKIP LOCKED
  );

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

COMMENT ON FUNCTION public.campa_cleanup_expired_idempotency(INTEGER) IS
  'Limpieza por lotes de registros de idempotencia expirados usando SKIP LOCKED sin interferir con claims activos.';

ALTER FUNCTION public.campa_cleanup_expired_idempotency(INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_cleanup_expired_idempotency(INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.campa_cleanup_expired_idempotency(INTEGER) FROM anon;
REVOKE ALL ON FUNCTION public.campa_cleanup_expired_idempotency(INTEGER) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.campa_cleanup_expired_idempotency(INTEGER) TO service_role;

CREATE OR REPLACE FUNCTION public.campa_cleanup_expired_rate_limits(
  p_batch_size INTEGER DEFAULT 50
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  v_deleted INTEGER := 0;
  v_limit INTEGER;
BEGIN
  v_limit := GREATEST(1, LEAST(COALESCE(p_batch_size, 50), 500));

  DELETE FROM public.campa_rate_limits
  WHERE (scope, subject_hash) IN (
    SELECT rl.scope, rl.subject_hash
    FROM public.campa_rate_limits AS rl
    WHERE rl.updated_at < (v_now - INTERVAL '24 hours')
      AND (rl.blocked_until IS NULL OR rl.blocked_until < v_now)
    LIMIT v_limit
    FOR UPDATE SKIP LOCKED
  );

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

COMMENT ON FUNCTION public.campa_cleanup_expired_rate_limits(INTEGER) IS
  'Limpieza por lotes de contadores de rate limit inactivos por más de 24 horas usando SKIP LOCKED.';

ALTER FUNCTION public.campa_cleanup_expired_rate_limits(INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_cleanup_expired_rate_limits(INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.campa_cleanup_expired_rate_limits(INTEGER) FROM anon;
REVOKE ALL ON FUNCTION public.campa_cleanup_expired_rate_limits(INTEGER) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.campa_cleanup_expired_rate_limits(INTEGER) TO service_role;

COMMIT;
