-- ==============================================================================
-- MIGRACIÓN: GALERÍAS PRIVADAS DE COMPROBANTES (CAMPAMENTOS 2027)
-- Proyecto Supabase destino: camrevoc-campa (Módulo Campamentos)
--
-- ⚠️ ESTADO: PENDIENTE DE EJECUCIÓN MANUAL EN SUPABASE.
-- ⚠️ ESTE SCRIPT NO FUE EJECUTADO AUTOMÁTICAMENTE POR EL AGENTE.
-- ==============================================================================
--
-- Propósito:
--   1. Permitir generar galerías privadas independientes de comprobantes desde
--      Admin General para compartir con la Casa mediante enlace aleatorio +
--      contraseña independiente almacenada únicamente como hash `scrypt`.
--   2. Mantener el bucket `comprobantes-campa` estrictamente PRIVADO: solo se
--      almacenan paths internos validados (jamás URLs firmadas permanentes).
--   3. Soportar múltiples comprobantes por persona sin duplicados y sin fallar
--      cuando una persona no tiene comprobantes adjuntos.
--   4. Soportar revocación manual inmediata con invalidación de sesiones
--      (`estado = 'REVOCADA'` + incremento de `session_version`), sin borrar
--      nunca los comprobantes originales.
--   5. Ampliar los scopes permitidos de `public.campa_rate_limits` para aplicar
--      rate limiting en PostgreSQL sobre intentos de acceso a galerías.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Ampliar scopes de rate limiting en public.campa_rate_limits (si existe)
-- ------------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'campa_rate_limits'
      AND c.relkind = 'r'
  ) THEN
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
          'galeria_auth_slug'
        )
      );
  ELSE
    RAISE NOTICE 'La tabla public.campa_rate_limits aún no existe; ejecutar primero docs/sql/2026-campamento-rate-limit.sql.';
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 1b. Actualizar RPC public.campa_check_and_increment_rate_limit para admitir
--     los 4 scopes originales de familias + los 2 scopes de galerías privadas.
--     Conserva SECURITY DEFINER, SET search_path = pg_catalog, OWNER TO postgres
--     y GRANT EXECUTE exclusivo a service_role.
-- ------------------------------------------------------------------------------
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
    'galeria_auth_slug'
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
-- 2. Tabla cabecera public.galerias_comprobantes
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.galerias_comprobantes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  slug TEXT NOT NULL UNIQUE CHECK (slug ~ '^[A-Za-z0-9_-]{24,64}$'),
  titulo TEXT NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(titulo)) BETWEEN 1 AND 160),
  password_hash TEXT NOT NULL CHECK (password_hash LIKE 'scrypt$%'),
  session_version INTEGER NOT NULL DEFAULT 1 CHECK (session_version >= 1),
  estado TEXT NOT NULL DEFAULT 'ACTIVA' CHECK (estado IN ('ACTIVA', 'REVOCADA')),
  creada_por TEXT NOT NULL DEFAULT 'Admin General',
  revocada_at TIMESTAMPTZ NULL,
  revocada_por TEXT NULL,
  CONSTRAINT galerias_comprobantes_estado_consistencia_check CHECK (
    (estado = 'ACTIVA' AND revocada_at IS NULL)
    OR (estado = 'REVOCADA' AND revocada_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_galerias_comprobantes_created_at
  ON public.galerias_comprobantes (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_galerias_comprobantes_estado
  ON public.galerias_comprobantes (estado);

COMMENT ON TABLE public.galerias_comprobantes IS
  'Galerías privadas de comprobantes generadas desde Admin General. Almacena únicamente hashes scrypt de contraseñas y slugs aleatorios sin PII.';

ALTER TABLE public.galerias_comprobantes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.galerias_comprobantes FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.galerias_comprobantes FROM PUBLIC;
REVOKE ALL ON TABLE public.galerias_comprobantes FROM anon;
REVOKE ALL ON TABLE public.galerias_comprobantes FROM authenticated;
REVOKE ALL ON TABLE public.galerias_comprobantes FROM service_role;

-- Sin DELETE: las galerías se revocan lógicamente para auditoría.
GRANT SELECT, INSERT, UPDATE ON TABLE public.galerias_comprobantes TO service_role;
ALTER TABLE public.galerias_comprobantes OWNER TO postgres;

-- ------------------------------------------------------------------------------
-- 3. Tabla de participantes incluidos en cada galería
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.galeria_inscriptos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  galeria_id UUID NOT NULL REFERENCES public.galerias_comprobantes(id) ON DELETE RESTRICT,
  inscripto_id UUID NOT NULL REFERENCES public.inscriptos(id) ON DELETE RESTRICT,
  orden INTEGER NOT NULL DEFAULT 0 CHECK (orden >= 0),
  CONSTRAINT galeria_inscriptos_unique UNIQUE (galeria_id, inscripto_id)
);

CREATE INDEX IF NOT EXISTS idx_galeria_inscriptos_galeria_orden
  ON public.galeria_inscriptos (galeria_id, orden ASC);

CREATE INDEX IF NOT EXISTS idx_galeria_inscriptos_inscripto
  ON public.galeria_inscriptos (inscripto_id);

ALTER TABLE public.galeria_inscriptos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.galeria_inscriptos FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.galeria_inscriptos FROM PUBLIC;
REVOKE ALL ON TABLE public.galeria_inscriptos FROM anon;
REVOKE ALL ON TABLE public.galeria_inscriptos FROM authenticated;
REVOKE ALL ON TABLE public.galeria_inscriptos FROM service_role;

GRANT SELECT, INSERT ON TABLE public.galeria_inscriptos TO service_role;
ALTER TABLE public.galeria_inscriptos OWNER TO postgres;

-- ------------------------------------------------------------------------------
-- 4. Tabla de comprobantes autorizados en cada galería (sin URLs firmadas)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.galeria_comprobantes_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  galeria_id UUID NOT NULL REFERENCES public.galerias_comprobantes(id) ON DELETE RESTRICT,
  inscripto_id UUID NOT NULL REFERENCES public.inscriptos(id) ON DELETE RESTRICT,
  pago_id UUID NOT NULL REFERENCES public.pagos(id) ON DELETE RESTRICT,
  storage_path TEXT NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(storage_path)) BETWEEN 3 AND 512),
  monto NUMERIC(12, 2) NOT NULL DEFAULT 0,
  fecha_pago TIMESTAMPTZ NULL,
  estado_pago TEXT NOT NULL DEFAULT 'APROBADO',
  es_efectivo BOOLEAN NOT NULL DEFAULT FALSE,
  orden INTEGER NOT NULL DEFAULT 0 CHECK (orden >= 0),
  CONSTRAINT galeria_comprobantes_items_unique_doc UNIQUE (galeria_id, inscripto_id, storage_path)
);

CREATE INDEX IF NOT EXISTS idx_galeria_items_galeria_inscripto
  ON public.galeria_comprobantes_items (galeria_id, inscripto_id, orden ASC);

CREATE INDEX IF NOT EXISTS idx_galeria_items_pago
  ON public.galeria_comprobantes_items (pago_id);

COMMENT ON TABLE public.galeria_comprobantes_items IS
  'Lista cerrada de comprobantes autorizados por galería privada. Almacena únicamente paths relativos validados del bucket privado comprobantes-campa.';

ALTER TABLE public.galeria_comprobantes_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.galeria_comprobantes_items FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.galeria_comprobantes_items FROM PUBLIC;
REVOKE ALL ON TABLE public.galeria_comprobantes_items FROM anon;
REVOKE ALL ON TABLE public.galeria_comprobantes_items FROM authenticated;
REVOKE ALL ON TABLE public.galeria_comprobantes_items FROM service_role;

GRANT SELECT, INSERT ON TABLE public.galeria_comprobantes_items TO service_role;
ALTER TABLE public.galeria_comprobantes_items OWNER TO postgres;

-- ------------------------------------------------------------------------------
-- 5. RPC transaccional atómica: crear galería + participantes + comprobantes
--    Garantiza que no queden galerías parciales ante cualquier error, valida
--    que todos los participantes estén ACTIVOS, que cada comprobante pertenezca
--    a un pago real del participante en estado APROBADO o PENDIENTE (nunca
--    RECHAZADO ni ajeno), y deduplica por (galeria_id, inscripto_id, storage_path).
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.campa_crear_galeria_comprobantes(
  p_slug TEXT,
  p_titulo TEXT,
  p_password_hash TEXT,
  p_creada_por TEXT,
  p_inscripto_ids UUID[],
  p_items JSONB
)
RETURNS TABLE (
  galeria_id UUID,
  total_participantes INTEGER,
  total_comprobantes INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_galeria_id UUID;
  v_titulo TEXT;
  v_creada_por TEXT;
  v_inscripto_count INTEGER;
  v_activos_count INTEGER;
  v_item JSONB;
  v_item_inscripto_id UUID;
  v_item_pago_id UUID;
  v_item_storage_path TEXT;
  v_pago_row RECORD;
  v_orden INTEGER := 0;
  v_inserted_items INTEGER := 0;
  v_ins_id UUID;
BEGIN
  IF p_slug IS NULL OR p_slug !~ '^[A-Za-z0-9_-]{24,64}$' THEN
    RAISE EXCEPTION 'INVALID_GALERIA_SLUG' USING ERRCODE = '22023';
  END IF;

  v_titulo := pg_catalog.btrim(COALESCE(p_titulo, ''));
  IF pg_catalog.length(v_titulo) < 1 OR pg_catalog.length(v_titulo) > 160 THEN
    RAISE EXCEPTION 'INVALID_GALERIA_TITULO' USING ERRCODE = '22023';
  END IF;

  IF p_password_hash IS NULL OR p_password_hash NOT LIKE 'scrypt$%' THEN
    RAISE EXCEPTION 'INVALID_PASSWORD_HASH' USING ERRCODE = '22023';
  END IF;

  v_creada_por := COALESCE(NULLIF(pg_catalog.btrim(COALESCE(p_creada_por, '')), ''), 'Admin General');

  IF p_inscripto_ids IS NULL OR pg_catalog.array_length(p_inscripto_ids, 1) IS NULL THEN
    RAISE EXCEPTION 'EMPTY_INSCRIPTO_IDS' USING ERRCODE = '22023';
  END IF;

  v_inscripto_count := pg_catalog.array_length(p_inscripto_ids, 1);
  IF v_inscripto_count > 500 THEN
    RAISE EXCEPTION 'TOO_MANY_INSCRIPTOS' USING ERRCODE = '22023';
  END IF;

  -- Verificar que todos los IDs existan y estén en estado ACTIVO (nunca BAJA)
  SELECT pg_catalog.count(*)::INTEGER
    INTO v_activos_count
  FROM public.inscriptos AS i
  WHERE i.id = ANY(p_inscripto_ids)
    AND COALESCE(i.estado_inscripcion, 'ACTIVO') = 'ACTIVO';

  IF v_activos_count <> v_inscripto_count THEN
    RAISE EXCEPTION 'INVALID_OR_BAJA_INSCRIPTO' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.galerias_comprobantes (
    slug,
    titulo,
    password_hash,
    session_version,
    estado,
    creada_por
  )
  VALUES (
    p_slug,
    v_titulo,
    p_password_hash,
    1,
    'ACTIVA',
    v_creada_por
  )
  RETURNING id INTO v_galeria_id;

  -- Insertar participantes respetando el orden provisto
  v_orden := 0;
  FOREACH v_ins_id IN ARRAY p_inscripto_ids LOOP
    INSERT INTO public.galeria_inscriptos (galeria_id, inscripto_id, orden)
    VALUES (v_galeria_id, v_ins_id, v_orden);
    v_orden := v_orden + 1;
  END LOOP;

  -- Validar e insertar ítems de comprobantes si existen
  IF p_items IS NOT NULL AND pg_catalog.jsonb_typeof(p_items) = 'array' THEN
    FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(p_items) LOOP
      v_item_inscripto_id := (v_item ->> 'inscripto_id')::UUID;
      v_item_pago_id := (v_item ->> 'pago_id')::UUID;
      v_item_storage_path := pg_catalog.btrim(COALESCE(v_item ->> 'storage_path', ''));

      IF v_item_inscripto_id IS NULL OR NOT (v_item_inscripto_id = ANY(p_inscripto_ids)) THEN
        RAISE EXCEPTION 'ITEM_INSCRIPTO_OUT_OF_SCOPE' USING ERRCODE = '22023';
      END IF;

      IF v_item_storage_path !~ '^(familias|[1-7])/[^[:cntrl:]]+$'
         OR pg_catalog.strpos(v_item_storage_path, '..') > 0 THEN
        RAISE EXCEPTION 'INVALID_ITEM_STORAGE_PATH' USING ERRCODE = '22023';
      END IF;

      -- Verificar que el pago existe, pertenece al participante, tiene comprobante y NO está RECHAZADO
      SELECT p.id, p.inscripto_id, p.monto, p.created_at, p.comprobante_url, COALESCE(p.estado, 'APROBADO') AS estado, COALESCE(p.es_efectivo, FALSE) AS es_efectivo
        INTO v_pago_row
      FROM public.pagos AS p
      WHERE p.id = v_item_pago_id
        AND p.inscripto_id = v_item_inscripto_id;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'ITEM_PAGO_MISMATCH' USING ERRCODE = '22023';
      END IF;

      IF v_pago_row.estado NOT IN ('APROBADO', 'PENDIENTE') THEN
        RAISE EXCEPTION 'ITEM_PAGO_RECHAZADO_NOT_ALLOWED' USING ERRCODE = '22023';
      END IF;

      IF v_pago_row.comprobante_url IS NULL OR pg_catalog.btrim(v_pago_row.comprobante_url) = '' THEN
        RAISE EXCEPTION 'ITEM_PAGO_NO_COMPROBANTE' USING ERRCODE = '22023';
      END IF;

      INSERT INTO public.galeria_comprobantes_items (
        galeria_id,
        inscripto_id,
        pago_id,
        storage_path,
        monto,
        fecha_pago,
        estado_pago,
        es_efectivo,
        orden
      )
      VALUES (
        v_galeria_id,
        v_item_inscripto_id,
        v_pago_row.id,
        v_item_storage_path,
        v_pago_row.monto,
        v_pago_row.created_at,
        v_pago_row.estado,
        v_pago_row.es_efectivo,
        COALESCE((v_item ->> 'orden')::INTEGER, 0)
      )
      ON CONFLICT ON CONSTRAINT galeria_comprobantes_items_unique_doc DO NOTHING;

      IF FOUND THEN
        v_inserted_items := v_inserted_items + 1;
      END IF;
    END LOOP;
  END IF;

  RETURN QUERY SELECT v_galeria_id, v_inscripto_count, v_inserted_items;
END;
$$;

ALTER FUNCTION public.campa_crear_galeria_comprobantes(TEXT, TEXT, TEXT, TEXT, UUID[], JSONB) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_crear_galeria_comprobantes(TEXT, TEXT, TEXT, TEXT, UUID[], JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.campa_crear_galeria_comprobantes(TEXT, TEXT, TEXT, TEXT, UUID[], JSONB) FROM anon;
REVOKE ALL ON FUNCTION public.campa_crear_galeria_comprobantes(TEXT, TEXT, TEXT, TEXT, UUID[], JSONB) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.campa_crear_galeria_comprobantes(TEXT, TEXT, TEXT, TEXT, UUID[], JSONB) TO service_role;

COMMIT;
