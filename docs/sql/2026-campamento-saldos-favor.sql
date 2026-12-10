-- ==============================================================================
-- MIGRACIÓN: IDENTIDAD DE PERSONAS Y SALDOS A FAVOR (HISTORIAL ECONÓMICO)
-- Proyecto Supabase destino: camrevoc-campa (Admin General / Transversal)
--
-- ⚠️ ESTADO: PENDIENTE DE EJECUCIÓN MANUAL EN SUPABASE.
-- ⚠️ ESTE SCRIPT NO FUE EJECUTADO AUTOMÁTICAMENTE POR EL AGENTE.
-- ==============================================================================
--
-- Propósito:
--   1. Crear la entidad canónica `public.personas` (identificada por DNI único
--      normalizado de 7 a 9 dígitos) desacoplada de las inscripciones a un
--      campamento puntual, y vincular `public.inscriptos.persona_id` mediante
--      backfill idempotente.
--   2. Crear el libro mayor inmutable `public.saldos_movimientos` (solo CRÉDITO
--      y DÉBITO en unidades monetarias enteras BIGINT > 0).
--      El saldo disponible SIEMPRE se calcula como SUM(CREDITO) - SUM(DEBITO).
--   3. Bloquear mutaciones silenciosas (UPDATE/DELETE) mediante trigger de
--      inmutabilidad y privilegios mínimos (`service_role` solo SELECT/INSERT).
--   4. Proveer 3 RPCs atómicas (`SECURITY DEFINER`, `SET search_path = pg_catalog`,
--      `OWNER TO postgres`, `GRANT EXECUTE` exclusivo a `service_role`):
--      - `public.campa_registrar_movimiento_saldo`: crédito/débito idempotente con
--        bloqueo `FOR UPDATE` sobre `public.personas` (impide saldos negativos).
--      - `public.campa_revertir_movimiento_saldo`: genera exactamente un
--        movimiento compensatorio inverso auditable.
--      - `public.campa_importar_lote_saldos`: importa lotes de créditos en una
--        sola transacción atómica e idempotente por `idempotency_key`.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Tabla canónica public.personas (identidad independiente de inscripciones)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.personas (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  dni TEXT NOT NULL UNIQUE CHECK (dni ~ '^[0-9]{7,9}$'),
  apellido TEXT NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(apellido)) BETWEEN 1 AND 120),
  nombre TEXT NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(nombre)) BETWEEN 1 AND 120),
  etapa_referencia TEXT NULL
);

CREATE INDEX IF NOT EXISTS idx_personas_apellido_nombre
  ON public.personas (apellido, nombre);

COMMENT ON TABLE public.personas IS
  'Identidad canónica de personas en CAMREVOC (clave única por DNI normalizado), independiente de inscripciones a campamentos o módulos puntuales.';

ALTER TABLE public.personas ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.personas FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.personas FROM PUBLIC;
REVOKE ALL ON TABLE public.personas FROM anon;
REVOKE ALL ON TABLE public.personas FROM authenticated;
REVOKE ALL ON TABLE public.personas FROM service_role;

-- Sin DELETE: las identidades canónicas no se eliminan físicamente.
GRANT SELECT, INSERT, UPDATE ON TABLE public.personas TO service_role;
ALTER TABLE public.personas OWNER TO postgres;

-- ------------------------------------------------------------------------------
-- 2. Vincular public.inscriptos -> public.personas (retrocompatible e idempotente)
-- ------------------------------------------------------------------------------
ALTER TABLE public.inscriptos
  ADD COLUMN IF NOT EXISTS persona_id UUID NULL REFERENCES public.personas(id) ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS idx_inscriptos_persona_id
  ON public.inscriptos (persona_id);

-- Backfill idempotente desde inscriptos existentes hacia public.personas.
-- Solo incluye DNIs con caracteres válidos (dígitos, puntos, guiones, espacios),
-- normalizados a 7..9 dígitos y SIN ambigüedad (exactamente 1 fila en inscriptos
-- por DNI normalizado). Cualquier DNI ambiguo o malformado queda con persona_id NULL
-- para revisión humana y nunca se vincula arbitrariamente.
WITH dnis_unicos AS (
  SELECT
    pg_catalog.regexp_replace(i.dni, '[^0-9]', '', 'g') AS dni_norm
  FROM public.inscriptos AS i
  WHERE i.dni ~ '^[0-9.\-\s]+$'
    AND pg_catalog.regexp_replace(i.dni, '[^0-9]', '', 'g') ~ '^[0-9]{7,9}$'
  GROUP BY pg_catalog.regexp_replace(i.dni, '[^0-9]', '', 'g')
  HAVING pg_catalog.count(*) = 1
)
INSERT INTO public.personas (dni, apellido, nombre, etapa_referencia)
SELECT
  pg_catalog.regexp_replace(i.dni, '[^0-9]', '', 'g') AS dni_norm,
  pg_catalog.btrim(i.apellido),
  pg_catalog.btrim(i.nombre),
  NULLIF(pg_catalog.btrim(i.etapa), '')
FROM public.inscriptos AS i
JOIN dnis_unicos AS u
  ON u.dni_norm = pg_catalog.regexp_replace(i.dni, '[^0-9]', '', 'g')
WHERE i.dni ~ '^[0-9.\-\s]+$'
ON CONFLICT (dni) DO NOTHING;

WITH dnis_unicos AS (
  SELECT
    pg_catalog.regexp_replace(i.dni, '[^0-9]', '', 'g') AS dni_norm
  FROM public.inscriptos AS i
  WHERE i.dni ~ '^[0-9.\-\s]+$'
    AND pg_catalog.regexp_replace(i.dni, '[^0-9]', '', 'g') ~ '^[0-9]{7,9}$'
  GROUP BY pg_catalog.regexp_replace(i.dni, '[^0-9]', '', 'g')
  HAVING pg_catalog.count(*) = 1
)
UPDATE public.inscriptos AS i
SET persona_id = p.id
FROM public.personas AS p
JOIN dnis_unicos AS u
  ON u.dni_norm = p.dni
WHERE i.persona_id IS NULL
  AND i.dni ~ '^[0-9.\-\s]+$'
  AND p.dni = pg_catalog.regexp_replace(i.dni, '[^0-9]', '', 'g');

-- Trigger para vincular automáticamente futuras inscripciones con public.personas
-- sin sobrescribir jamás datos personales de una persona ya existente.
CREATE OR REPLACE FUNCTION public.campa_sync_inscripto_persona()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_dni_norm TEXT;
  v_persona_id UUID;
BEGIN
  IF NEW.dni IS NULL OR NEW.dni !~ '^[0-9.\-\s]+$' THEN
    NEW.persona_id := NULL;
    RETURN NEW;
  END IF;

  v_dni_norm := pg_catalog.regexp_replace(NEW.dni, '[^0-9]', '', 'g');
  IF v_dni_norm !~ '^[0-9]{7,9}$' THEN
    NEW.persona_id := NULL;
    RETURN NEW;
  END IF;

  SELECT per.id
    INTO v_persona_id
  FROM public.personas AS per
  WHERE per.dni = v_dni_norm;

  IF NOT FOUND THEN
    INSERT INTO public.personas (dni, apellido, nombre, etapa_referencia)
    VALUES (
      v_dni_norm,
      pg_catalog.btrim(NEW.apellido),
      pg_catalog.btrim(NEW.nombre),
      NULLIF(pg_catalog.btrim(NEW.etapa), '')
    )
    ON CONFLICT (dni) DO NOTHING
    RETURNING id INTO v_persona_id;

    IF v_persona_id IS NULL THEN
      SELECT per.id
        INTO v_persona_id
      FROM public.personas AS per
      WHERE per.dni = v_dni_norm;
    END IF;
  END IF;

  NEW.persona_id := v_persona_id;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.campa_sync_inscripto_persona() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_sync_inscripto_persona() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.campa_sync_inscripto_persona() FROM anon;
REVOKE ALL ON FUNCTION public.campa_sync_inscripto_persona() FROM authenticated;

DROP TRIGGER IF EXISTS trg_inscriptos_sync_persona ON public.inscriptos;
CREATE TRIGGER trg_inscriptos_sync_persona
  BEFORE INSERT OR UPDATE OF dni
  ON public.inscriptos
  FOR EACH ROW
  EXECUTE FUNCTION public.campa_sync_inscripto_persona();

-- ------------------------------------------------------------------------------
-- 3. Libro mayor inmutable: public.saldos_movimientos
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.saldos_movimientos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  persona_id UUID NOT NULL REFERENCES public.personas(id) ON DELETE RESTRICT,
  tipo TEXT NOT NULL CHECK (tipo IN ('CREDITO', 'DEBITO')),
  importe BIGINT NOT NULL CHECK (importe > 0),
  concepto TEXT NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(concepto)) BETWEEN 2 AND 240),
  categoria TEXT NOT NULL CHECK (
    categoria IN ('VENTA_RAVIOLES', 'CAMPAMENTO', 'DEVOLUCION', 'BUZOS', 'OTRO')
  ),
  responsable TEXT NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(responsable)) BETWEEN 2 AND 120),
  referencia_origen TEXT NULL CHECK (
    referencia_origen IS NULL OR pg_catalog.length(pg_catalog.btrim(referencia_origen)) BETWEEN 1 AND 200
  ),
  reversion_de_id UUID NULL REFERENCES public.saldos_movimientos(id) ON DELETE RESTRICT,
  idempotency_key TEXT NOT NULL UNIQUE CHECK (
    pg_catalog.length(pg_catalog.btrim(idempotency_key)) BETWEEN 8 AND 160
  ),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_saldos_movimientos_persona_fecha
  ON public.saldos_movimientos (persona_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_saldos_movimientos_categoria_fecha
  ON public.saldos_movimientos (categoria, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_saldos_movimientos_referencia_origen
  ON public.saldos_movimientos (referencia_origen)
  WHERE referencia_origen IS NOT NULL;

-- Garantiza que un mismo movimiento solo pueda ser revertido una única vez
CREATE UNIQUE INDEX IF NOT EXISTS idx_saldos_movimientos_reversion_unica
  ON public.saldos_movimientos (reversion_de_id)
  WHERE reversion_de_id IS NOT NULL;

COMMENT ON TABLE public.saldos_movimientos IS
  'Libro mayor inmutable de créditos y débitos por persona. El saldo disponible se calcula siempre como SUM(CREDITO) - SUM(DEBITO). Las correcciones se realizan exclusivamente mediante movimientos compensatorios.';

-- Trigger de inmutabilidad: prohíbe UPDATE y DELETE sobre movimientos confirmados
CREATE OR REPLACE FUNCTION public.campa_bloquear_mutacion_saldo()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'SALDOS_MOVIMIENTOS_IMMUTABLE: Los movimientos confirmados no pueden editarse ni eliminarse. Utilice un movimiento compensatorio de reversión.'
    USING ERRCODE = '55000';
END;
$$;

ALTER FUNCTION public.campa_bloquear_mutacion_saldo() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_bloquear_mutacion_saldo() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.campa_bloquear_mutacion_saldo() FROM anon;
REVOKE ALL ON FUNCTION public.campa_bloquear_mutacion_saldo() FROM authenticated;

DROP TRIGGER IF EXISTS trg_saldos_movimientos_immutable ON public.saldos_movimientos;
CREATE TRIGGER trg_saldos_movimientos_immutable
  BEFORE UPDATE OR DELETE
  ON public.saldos_movimientos
  FOR EACH ROW
  EXECUTE FUNCTION public.campa_bloquear_mutacion_saldo();

ALTER TABLE public.saldos_movimientos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saldos_movimientos FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.saldos_movimientos FROM PUBLIC;
REVOKE ALL ON TABLE public.saldos_movimientos FROM anon;
REVOKE ALL ON TABLE public.saldos_movimientos FROM authenticated;
REVOKE ALL ON TABLE public.saldos_movimientos FROM service_role;

-- Mínimo privilegio estricto: solo SELECT e INSERT para service_role (sin UPDATE ni DELETE)
GRANT SELECT, INSERT ON TABLE public.saldos_movimientos TO service_role;
ALTER TABLE public.saldos_movimientos OWNER TO postgres;

-- ------------------------------------------------------------------------------
-- 4. RPC atómica: registrar crédito o débito individual con idempotencia
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.campa_registrar_movimiento_saldo(
  p_persona_id UUID,
  p_tipo TEXT,
  p_importe BIGINT,
  p_concepto TEXT,
  p_categoria TEXT,
  p_responsable TEXT,
  p_idempotency_key TEXT,
  p_referencia_origen TEXT DEFAULT NULL,
  p_metadata JSONB DEFAULT '{}'::jsonb
)
RETURNS TABLE (
  ok BOOLEAN,
  error_code TEXT,
  already_existed BOOLEAN,
  movimiento_id UUID,
  nuevo_saldo BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_tipo TEXT;
  v_categoria TEXT;
  v_concepto TEXT;
  v_responsable TEXT;
  v_idem TEXT;
  v_ref TEXT;
  v_existing_id UUID;
  v_existing_persona_id UUID;
  v_saldo_actual BIGINT;
  v_nuevo_id UUID;
BEGIN
  v_tipo := pg_catalog.upper(pg_catalog.btrim(COALESCE(p_tipo, '')));
  IF v_tipo NOT IN ('CREDITO', 'DEBITO') THEN
    RETURN QUERY SELECT FALSE, 'INVALID_TIPO'::TEXT, FALSE, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  IF p_importe IS NULL OR p_importe <= 0 OR p_importe > 100000000 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_IMPORTE'::TEXT, FALSE, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  v_categoria := pg_catalog.upper(pg_catalog.btrim(COALESCE(p_categoria, '')));
  IF v_categoria NOT IN ('VENTA_RAVIOLES', 'CAMPAMENTO', 'DEVOLUCION', 'BUZOS', 'OTRO') THEN
    RETURN QUERY SELECT FALSE, 'INVALID_CATEGORIA'::TEXT, FALSE, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  v_concepto := pg_catalog.btrim(COALESCE(p_concepto, ''));
  IF pg_catalog.length(v_concepto) < 2 OR pg_catalog.length(v_concepto) > 240 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_CONCEPTO'::TEXT, FALSE, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  v_responsable := pg_catalog.btrim(COALESCE(p_responsable, ''));
  IF pg_catalog.length(v_responsable) < 2 OR pg_catalog.length(v_responsable) > 120 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_RESPONSABLE'::TEXT, FALSE, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  v_idem := pg_catalog.btrim(COALESCE(p_idempotency_key, ''));
  IF pg_catalog.length(v_idem) < 8 OR pg_catalog.length(v_idem) > 160 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_IDEMPOTENCY_KEY'::TEXT, FALSE, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  v_ref := NULLIF(pg_catalog.btrim(COALESCE(p_referencia_origen, '')), '');

  -- Bloquear la fila de la persona para serializar operaciones concurrentes
  PERFORM 1
  FROM public.personas AS per
  WHERE per.id = p_persona_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'PERSONA_NOT_FOUND'::TEXT, FALSE, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  -- Calcular saldo actual desde el libro mayor
  SELECT COALESCE(
    pg_catalog.sum(CASE WHEN m.tipo = 'CREDITO' THEN m.importe ELSE -m.importe END),
    0
  )::BIGINT
    INTO v_saldo_actual
  FROM public.saldos_movimientos AS m
  WHERE m.persona_id = p_persona_id;

  -- Idempotencia: si la clave ya fue registrada, verificar que pertenezca a la misma persona
  SELECT m.id, m.persona_id
    INTO v_existing_id, v_existing_persona_id
  FROM public.saldos_movimientos AS m
  WHERE m.idempotency_key = v_idem;

  IF FOUND THEN
    IF v_existing_persona_id <> p_persona_id THEN
      RETURN QUERY SELECT FALSE, 'IDEMPOTENCY_KEY_CONFLICT'::TEXT, FALSE, NULL::UUID, v_saldo_actual;
      RETURN;
    END IF;
    RETURN QUERY SELECT TRUE, NULL::TEXT, TRUE, v_existing_id, v_saldo_actual;
    RETURN;
  END IF;

  -- Los débitos nunca pueden superar el saldo disponible
  IF v_tipo = 'DEBITO' AND p_importe > v_saldo_actual THEN
    RETURN QUERY SELECT FALSE, 'INSUFFICIENT_BALANCE'::TEXT, FALSE, NULL::UUID, v_saldo_actual;
    RETURN;
  END IF;

  INSERT INTO public.saldos_movimientos (
    persona_id,
    tipo,
    importe,
    concepto,
    categoria,
    responsable,
    referencia_origen,
    idempotency_key,
    metadata
  )
  VALUES (
    p_persona_id,
    v_tipo,
    p_importe,
    v_concepto,
    v_categoria,
    v_responsable,
    v_ref,
    v_idem,
    COALESCE(p_metadata, '{}'::jsonb)
  )
  RETURNING id INTO v_nuevo_id;

  IF v_tipo = 'CREDITO' THEN
    v_saldo_actual := v_saldo_actual + p_importe;
  ELSE
    v_saldo_actual := v_saldo_actual - p_importe;
  END IF;

  RETURN QUERY SELECT TRUE, NULL::TEXT, FALSE, v_nuevo_id, v_saldo_actual;
END;
$$;

ALTER FUNCTION public.campa_registrar_movimiento_saldo(UUID, TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_registrar_movimiento_saldo(UUID, TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.campa_registrar_movimiento_saldo(UUID, TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB) FROM anon;
REVOKE ALL ON FUNCTION public.campa_registrar_movimiento_saldo(UUID, TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.campa_registrar_movimiento_saldo(UUID, TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB) TO service_role;

-- ------------------------------------------------------------------------------
-- 5. RPC atómica: revertir un movimiento mediante movimiento compensatorio
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.campa_revertir_movimiento_saldo(
  p_movimiento_id UUID,
  p_responsable TEXT,
  p_motivo TEXT,
  p_idempotency_key TEXT
)
RETURNS TABLE (
  ok BOOLEAN,
  error_code TEXT,
  movimiento_id UUID,
  nuevo_saldo BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_orig public.saldos_movimientos%ROWTYPE;
  v_responsable TEXT;
  v_motivo TEXT;
  v_idem TEXT;
  v_tipo_inverso TEXT;
  v_saldo_actual BIGINT;
  v_nuevo_id UUID;
BEGIN
  v_responsable := pg_catalog.btrim(COALESCE(p_responsable, ''));
  IF pg_catalog.length(v_responsable) < 2 OR pg_catalog.length(v_responsable) > 120 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_RESPONSABLE'::TEXT, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  v_motivo := pg_catalog.btrim(COALESCE(p_motivo, ''));
  IF pg_catalog.length(v_motivo) < 3 OR pg_catalog.length(v_motivo) > 180 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_MOTIVO'::TEXT, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  v_idem := pg_catalog.btrim(COALESCE(p_idempotency_key, ''));
  IF pg_catalog.length(v_idem) < 8 OR pg_catalog.length(v_idem) > 160 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_IDEMPOTENCY_KEY'::TEXT, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  SELECT *
    INTO v_orig
  FROM public.saldos_movimientos AS m
  WHERE m.id = p_movimiento_id;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'MOVIMIENTO_NOT_FOUND'::TEXT, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  IF v_orig.reversion_de_id IS NOT NULL THEN
    RETURN QUERY SELECT FALSE, 'CANNOT_REVERT_REVERSAL'::TEXT, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  -- Bloquear la persona para serializar el chequeo de saldo y reversión única
  PERFORM 1
  FROM public.personas AS per
  WHERE per.id = v_orig.persona_id
  FOR UPDATE;

  IF EXISTS (
    SELECT 1 FROM public.saldos_movimientos AS rev
    WHERE rev.reversion_de_id = p_movimiento_id
  ) THEN
    RETURN QUERY SELECT FALSE, 'ALREADY_REVERSED'::TEXT, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  SELECT COALESCE(
    pg_catalog.sum(CASE WHEN m.tipo = 'CREDITO' THEN m.importe ELSE -m.importe END),
    0
  )::BIGINT
    INTO v_saldo_actual
  FROM public.saldos_movimientos AS m
  WHERE m.persona_id = v_orig.persona_id;

  IF v_orig.tipo = 'CREDITO' THEN
    v_tipo_inverso := 'DEBITO';
    IF v_orig.importe > v_saldo_actual THEN
      RETURN QUERY SELECT FALSE, 'INSUFFICIENT_BALANCE_FOR_REVERSAL'::TEXT, NULL::UUID, v_saldo_actual;
      RETURN;
    END IF;
  ELSE
    v_tipo_inverso := 'CREDITO';
  END IF;

  INSERT INTO public.saldos_movimientos (
    persona_id,
    tipo,
    importe,
    concepto,
    categoria,
    responsable,
    referencia_origen,
    reversion_de_id,
    idempotency_key,
    metadata
  )
  VALUES (
    v_orig.persona_id,
    v_tipo_inverso,
    v_orig.importe,
    pg_catalog.left('Reversión: ' || v_orig.concepto || ' (' || v_motivo || ')', 240),
    v_orig.categoria,
    v_responsable,
    v_orig.referencia_origen,
    v_orig.id,
    v_idem,
    pg_catalog.jsonb_build_object(
      'reversion_motivo', v_motivo,
      'movimiento_original_id', v_orig.id
    )
  )
  RETURNING id INTO v_nuevo_id;

  IF v_tipo_inverso = 'CREDITO' THEN
    v_saldo_actual := v_saldo_actual + v_orig.importe;
  ELSE
    v_saldo_actual := v_saldo_actual - v_orig.importe;
  END IF;

  RETURN QUERY SELECT TRUE, NULL::TEXT, v_nuevo_id, v_saldo_actual;
END;
$$;

ALTER FUNCTION public.campa_revertir_movimiento_saldo(UUID, TEXT, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_revertir_movimiento_saldo(UUID, TEXT, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.campa_revertir_movimiento_saldo(UUID, TEXT, TEXT, TEXT) FROM anon;
REVOKE ALL ON FUNCTION public.campa_revertir_movimiento_saldo(UUID, TEXT, TEXT, TEXT) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.campa_revertir_movimiento_saldo(UUID, TEXT, TEXT, TEXT) TO service_role;

-- ------------------------------------------------------------------------------
-- 6. RPC atómica: importar lote de créditos (idempotente por idempotency_key)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.campa_importar_lote_saldos(
  p_items JSONB,
  p_responsable TEXT,
  p_batch_id TEXT
)
RETURNS TABLE (
  procesados INTEGER,
  acreditados INTEGER,
  omitidos_duplicados INTEGER,
  total_acreditado BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_responsable TEXT;
  v_batch_id TEXT;
  v_item JSONB;
  v_persona_id UUID;
  v_importe BIGINT;
  v_concepto TEXT;
  v_categoria TEXT;
  v_ref TEXT;
  v_idem TEXT;
  v_meta JSONB;
  v_procesados INTEGER := 0;
  v_acreditados INTEGER := 0;
  v_omitidos INTEGER := 0;
  v_total BIGINT := 0;
  v_existing_persona_id UUID;
BEGIN
  v_responsable := pg_catalog.btrim(COALESCE(p_responsable, ''));
  IF pg_catalog.length(v_responsable) < 2 OR pg_catalog.length(v_responsable) > 120 THEN
    RAISE EXCEPTION 'INVALID_RESPONSABLE' USING ERRCODE = '22023';
  END IF;

  v_batch_id := pg_catalog.btrim(COALESCE(p_batch_id, ''));
  IF pg_catalog.length(v_batch_id) < 4 OR pg_catalog.length(v_batch_id) > 120 THEN
    RAISE EXCEPTION 'INVALID_BATCH_ID' USING ERRCODE = '22023';
  END IF;

  IF p_items IS NULL OR pg_catalog.jsonb_typeof(p_items) <> 'array' OR pg_catalog.jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'EMPTY_IMPORT_ITEMS' USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.jsonb_array_length(p_items) > 500 THEN
    RAISE EXCEPTION 'TOO_MANY_IMPORT_ITEMS' USING ERRCODE = '22023';
  END IF;

  FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(p_items) LOOP
    v_procesados := v_procesados + 1;
    v_persona_id := (v_item ->> 'persona_id')::UUID;
    v_importe := (v_item ->> 'importe')::BIGINT;
    v_concepto := pg_catalog.btrim(COALESCE(v_item ->> 'concepto', ''));
    v_categoria := pg_catalog.upper(pg_catalog.btrim(COALESCE(v_item ->> 'categoria', 'VENTA_RAVIOLES')));
    v_ref := NULLIF(pg_catalog.btrim(COALESCE(v_item ->> 'referencia_origen', '')), '');
    v_idem := pg_catalog.btrim(COALESCE(v_item ->> 'idempotency_key', ''));
    v_meta := COALESCE(v_item -> 'metadata', '{}'::jsonb) || pg_catalog.jsonb_build_object('batch_id', v_batch_id);

    IF v_persona_id IS NULL THEN
      RAISE EXCEPTION 'INVALID_PERSONA_ID' USING ERRCODE = '22023';
    END IF;
    IF v_importe IS NULL OR v_importe <= 0 OR v_importe > 100000000 THEN
      RAISE EXCEPTION 'INVALID_IMPORTE' USING ERRCODE = '22023';
    END IF;
    IF pg_catalog.length(v_concepto) < 2 OR pg_catalog.length(v_concepto) > 240 THEN
      RAISE EXCEPTION 'INVALID_CONCEPTO' USING ERRCODE = '22023';
    END IF;
    IF v_categoria NOT IN ('VENTA_RAVIOLES', 'CAMPAMENTO', 'DEVOLUCION', 'BUZOS', 'OTRO') THEN
      RAISE EXCEPTION 'INVALID_CATEGORIA' USING ERRCODE = '22023';
    END IF;
    IF pg_catalog.length(v_idem) < 8 OR pg_catalog.length(v_idem) > 160 THEN
      RAISE EXCEPTION 'INVALID_IDEMPOTENCY_KEY' USING ERRCODE = '22023';
    END IF;

    PERFORM 1 FROM public.personas AS per WHERE per.id = v_persona_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'PERSONA_NOT_FOUND' USING ERRCODE = '22023';
    END IF;

    SELECT m.persona_id
      INTO v_existing_persona_id
    FROM public.saldos_movimientos AS m
    WHERE m.idempotency_key = v_idem;

    IF FOUND AND v_existing_persona_id <> v_persona_id THEN
      RAISE EXCEPTION 'IDEMPOTENCY_KEY_CONFLICT' USING ERRCODE = '23505';
    END IF;

    INSERT INTO public.saldos_movimientos (
      persona_id,
      tipo,
      importe,
      concepto,
      categoria,
      responsable,
      referencia_origen,
      idempotency_key,
      metadata
    )
    VALUES (
      v_persona_id,
      'CREDITO',
      v_importe,
      v_concepto,
      v_categoria,
      v_responsable,
      v_ref,
      v_idem,
      v_meta
    )
    ON CONFLICT (idempotency_key) DO NOTHING;

    IF FOUND THEN
      v_acreditados := v_acreditados + 1;
      v_total := v_total + v_importe;
    ELSE
      v_omitidos := v_omitidos + 1;
    END IF;
  END LOOP;

  RETURN QUERY SELECT v_procesados, v_acreditados, v_omitidos, v_total;
END;
$$;

ALTER FUNCTION public.campa_importar_lote_saldos(JSONB, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_importar_lote_saldos(JSONB, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.campa_importar_lote_saldos(JSONB, TEXT, TEXT) FROM anon;
REVOKE ALL ON FUNCTION public.campa_importar_lote_saldos(JSONB, TEXT, TEXT) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.campa_importar_lote_saldos(JSONB, TEXT, TEXT) TO service_role;

COMMIT;
