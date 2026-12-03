-- ==============================================================================
-- MIGRACIÓN: BAJAS ADMINISTRATIVAS Y DEVOLUCIONES (CAMPAMENTOS 2027)
-- Proyecto Supabase destino: camrevoc-campa (Módulo Campamentos)
--
-- ⚠️ ESTADO: PENDIENTE DE EJECUCIÓN MANUAL EN SUPABASE.
-- ⚠️ ESTE SCRIPT NO FUE EJECUTADO AUTOMÁTICAMENTE POR EL AGENTE.
-- ==============================================================================
--
-- Propósito:
--   1. Incorporar baja administrativa lógica (`estado_inscripcion = 'BAJA'`) en
--      `public.inscriptos` sin eliminar físicamente participantes ni pagos.
--   2. Crear la tabla independiente `public.devoluciones` para registrar
--      movimientos de devolución (`PENDIENTE` -> `REALIZADA`) sin modificar
--      ni borrar jamás los registros históricos de `public.pagos`.
--   3. Proveer dos funciones RPC atómicas (`SECURITY DEFINER`, `search_path = pg_catalog`):
--      - `public.campa_dar_de_baja_inscripto`: marca la baja y, si existen pagos
--        aprobados, crea exactamente una devolución pendiente por el total cobrado.
--      - `public.campa_confirmar_devolucion`: confirma una devolución pendiente
--        una única vez con bloqueo `FOR UPDATE` (evita doble registro concurrente).
--   4. Aplicar RLS + FORCE RLS y principio de mínimo privilegio (`service_role`
--      sin permiso DELETE en `public.devoluciones`).
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Columnas de baja administrativa en public.inscriptos (retrocompatible)
-- ------------------------------------------------------------------------------
ALTER TABLE public.inscriptos
  ADD COLUMN IF NOT EXISTS estado_inscripcion TEXT NOT NULL DEFAULT 'ACTIVO',
  ADD COLUMN IF NOT EXISTS baja_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS baja_por TEXT NULL,
  ADD COLUMN IF NOT EXISTS baja_motivo TEXT NULL;

ALTER TABLE public.inscriptos
  DROP CONSTRAINT IF EXISTS inscriptos_estado_inscripcion_check;

ALTER TABLE public.inscriptos
  ADD CONSTRAINT inscriptos_estado_inscripcion_check
  CHECK (estado_inscripcion IN ('ACTIVO', 'BAJA'));

ALTER TABLE public.inscriptos
  DROP CONSTRAINT IF EXISTS inscriptos_baja_consistencia_check;

ALTER TABLE public.inscriptos
  ADD CONSTRAINT inscriptos_baja_consistencia_check
  CHECK (
    (estado_inscripcion = 'ACTIVO' AND baja_at IS NULL)
    OR (estado_inscripcion = 'BAJA' AND baja_at IS NOT NULL)
  );

CREATE INDEX IF NOT EXISTS idx_inscriptos_activos_etapa
  ON public.inscriptos (etapa)
  WHERE estado_inscripcion = 'ACTIVO';

CREATE INDEX IF NOT EXISTS idx_inscriptos_baja_at
  ON public.inscriptos (baja_at DESC)
  WHERE estado_inscripcion = 'BAJA';

-- ------------------------------------------------------------------------------
-- 2. Tabla independiente public.devoluciones
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.devoluciones (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  inscripto_id UUID NOT NULL REFERENCES public.inscriptos(id) ON DELETE RESTRICT,
  monto NUMERIC(12, 2) NOT NULL CHECK (monto > 0),
  estado TEXT NOT NULL DEFAULT 'PENDIENTE' CHECK (estado IN ('PENDIENTE', 'REALIZADA')),
  medio_devolucion TEXT NOT NULL DEFAULT 'EFECTIVO' CHECK (
    medio_devolucion IN ('EFECTIVO', 'TRANSFERENCIA', 'OTRO')
  ),
  observaciones TEXT NULL,
  creado_por TEXT NOT NULL,
  confirmado_por TEXT NULL,
  confirmado_at TIMESTAMPTZ NULL,
  CONSTRAINT devoluciones_estado_consistencia_check CHECK (
    (estado = 'PENDIENTE' AND confirmado_at IS NULL AND confirmado_por IS NULL)
    OR (estado = 'REALIZADA' AND confirmado_at IS NOT NULL AND confirmado_por IS NOT NULL)
  )
);

-- Garantiza a nivel de base de datos que no se generen devoluciones duplicadas
-- para el mismo inscripto dado de baja.
CREATE UNIQUE INDEX IF NOT EXISTS idx_devoluciones_inscripto_unique
  ON public.devoluciones (inscripto_id);

CREATE INDEX IF NOT EXISTS idx_devoluciones_estado_created_at
  ON public.devoluciones (estado, created_at DESC);

COMMENT ON TABLE public.devoluciones IS
  'Movimientos independientes de devolución asociados a bajas administrativas de Campamentos. No modifica ni elimina pagos históricos.';

ALTER TABLE public.devoluciones ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.devoluciones FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.devoluciones FROM PUBLIC;
REVOKE ALL ON TABLE public.devoluciones FROM anon;
REVOKE ALL ON TABLE public.devoluciones FROM authenticated;
REVOKE ALL ON TABLE public.devoluciones FROM service_role;

-- Sin DELETE: los movimientos contables de devolución no se eliminan físicamente.
GRANT SELECT, INSERT, UPDATE ON TABLE public.devoluciones TO service_role;
ALTER TABLE public.devoluciones OWNER TO postgres;

-- ------------------------------------------------------------------------------
-- 3. RPC atómica: dar de baja a un inscripto y generar devolución si corresponde
--    Bloquea la fila de `public.inscriptos` con `FOR UPDATE` (mismo orden de
--    bloqueo que `campa_aprobar_pago_campamento` para serializar concurrencia).
-- ------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.campa_dar_de_baja_inscripto(UUID, TEXT, TEXT, TEXT) RESTRICT;

CREATE OR REPLACE FUNCTION public.campa_dar_de_baja_inscripto(
  p_inscripto_id UUID,
  p_coordinador TEXT,
  p_motivo TEXT DEFAULT NULL,
  p_medio_devolucion TEXT DEFAULT 'EFECTIVO',
  p_etapa_esperada TEXT DEFAULT NULL
)
RETURNS TABLE (
  ok BOOLEAN,
  error_code TEXT,
  devolucion_id UUID,
  monto_devolucion NUMERIC
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_estado TEXT;
  v_etapa_row TEXT;
  v_etapa_esperada TEXT;
  v_total_aprobado NUMERIC(12, 2);
  v_coordinador TEXT;
  v_motivo TEXT;
  v_medio TEXT;
  v_devolucion_id UUID;
BEGIN
  v_coordinador := pg_catalog.btrim(COALESCE(p_coordinador, ''));
  IF pg_catalog.length(v_coordinador) < 2 OR pg_catalog.length(v_coordinador) > 120 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_COORDINADOR'::TEXT, NULL::UUID, 0::NUMERIC;
    RETURN;
  END IF;

  v_motivo := NULLIF(pg_catalog.btrim(COALESCE(p_motivo, '')), '');
  IF v_motivo IS NOT NULL AND pg_catalog.length(v_motivo) > 500 THEN
    v_motivo := pg_catalog.left(v_motivo, 500);
  END IF;

  v_medio := pg_catalog.upper(pg_catalog.btrim(COALESCE(p_medio_devolucion, 'EFECTIVO')));
  IF v_medio NOT IN ('EFECTIVO', 'TRANSFERENCIA', 'OTRO') THEN
    v_medio := 'EFECTIVO';
  END IF;

  v_etapa_esperada := NULLIF(pg_catalog.btrim(COALESCE(p_etapa_esperada, '')), '');

  SELECT i.estado_inscripcion, i.etapa
    INTO v_estado, v_etapa_row
  FROM public.inscriptos AS i
  WHERE i.id = p_inscripto_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'NOT_FOUND'::TEXT, NULL::UUID, 0::NUMERIC;
    RETURN;
  END IF;

  IF v_etapa_esperada IS NOT NULL AND pg_catalog.left(pg_catalog.btrim(COALESCE(v_etapa_row, '')), 1) <> pg_catalog.left(v_etapa_esperada, 1) THEN
    RETURN QUERY SELECT FALSE, 'WRONG_ETAPA'::TEXT, NULL::UUID, 0::NUMERIC;
    RETURN;
  END IF;

  IF v_estado = 'BAJA' THEN
    RETURN QUERY SELECT FALSE, 'ALREADY_BAJA'::TEXT, NULL::UUID, 0::NUMERIC;
    RETURN;
  END IF;

  -- Calcular el total efectivamente cobrado (pagos APROBADO o legados sin estado)
  SELECT COALESCE(pg_catalog.sum(p.monto), 0)::NUMERIC(12, 2)
    INTO v_total_aprobado
  FROM public.pagos AS p
  WHERE p.inscripto_id = p_inscripto_id
    AND (p.estado = 'APROBADO' OR p.estado IS NULL);

  -- Marcar baja administrativa preservando la fila del participante y todos sus pagos
  UPDATE public.inscriptos
  SET
    estado_inscripcion = 'BAJA',
    baja_at = pg_catalog.clock_timestamp(),
    baja_por = v_coordinador,
    baja_motivo = v_motivo
  WHERE id = p_inscripto_id;

  v_devolucion_id := NULL;

  -- Solo generar movimiento de devolución pendiente si hubo dinero cobrado aprobado
  IF v_total_aprobado > 0 THEN
    INSERT INTO public.devoluciones (
      inscripto_id,
      monto,
      estado,
      medio_devolucion,
      observaciones,
      creado_por
    )
    VALUES (
      p_inscripto_id,
      v_total_aprobado,
      'PENDIENTE',
      v_medio,
      v_motivo,
      v_coordinador
    )
    RETURNING id INTO v_devolucion_id;
  END IF;

  RETURN QUERY SELECT TRUE, NULL::TEXT, v_devolucion_id, v_total_aprobado;
END;
$$;

ALTER FUNCTION public.campa_dar_de_baja_inscripto(UUID, TEXT, TEXT, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_dar_de_baja_inscripto(UUID, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.campa_dar_de_baja_inscripto(UUID, TEXT, TEXT, TEXT, TEXT) FROM anon;
REVOKE ALL ON FUNCTION public.campa_dar_de_baja_inscripto(UUID, TEXT, TEXT, TEXT, TEXT) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.campa_dar_de_baja_inscripto(UUID, TEXT, TEXT, TEXT, TEXT) TO service_role;

-- ------------------------------------------------------------------------------
-- 3b. RPC atómica: aprobar pago serializado contra bajas concurrentes
--     Bloquea primero `public.inscriptos` con `FOR UPDATE` (mismo orden que la
--     baja) para garantizar que una aprobación y una baja simultáneas jamás
--     dejen un pago aprobado fuera del importe de devolución.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.campa_aprobar_pago_campamento(
  p_pago_id UUID,
  p_etapa_esperada TEXT,
  p_coordinador TEXT,
  p_es_efectivo BOOLEAN DEFAULT NULL,
  p_recibido_por TEXT DEFAULT NULL,
  p_observaciones TEXT DEFAULT NULL
)
RETURNS TABLE (
  ok BOOLEAN,
  error_code TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_inscripto_id UUID;
  v_estado_inscripcion TEXT;
  v_etapa_row TEXT;
  v_coordinador TEXT;
  v_etapa_esperada TEXT;
  v_recibido_por TEXT;
  v_obs TEXT;
BEGIN
  v_coordinador := pg_catalog.btrim(COALESCE(p_coordinador, ''));
  v_etapa_esperada := pg_catalog.btrim(COALESCE(p_etapa_esperada, ''));

  IF pg_catalog.length(v_coordinador) < 2 OR pg_catalog.length(v_coordinador) > 120 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_COORDINADOR'::TEXT;
    RETURN;
  END IF;

  IF v_etapa_esperada !~ '^[1-7]$' THEN
    RETURN QUERY SELECT FALSE, 'INVALID_ETAPA'::TEXT;
    RETURN;
  END IF;

  SELECT p.inscripto_id
    INTO v_inscripto_id
  FROM public.pagos AS p
  WHERE p.id = p_pago_id;

  IF NOT FOUND OR v_inscripto_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'PAGO_NOT_FOUND'::TEXT;
    RETURN;
  END IF;

  -- Mismo orden de bloqueo que `campa_dar_de_baja_inscripto`: inscriptos FOR UPDATE primero
  SELECT i.estado_inscripcion, i.etapa
    INTO v_estado_inscripcion, v_etapa_row
  FROM public.inscriptos AS i
  WHERE i.id = v_inscripto_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'INSCRIPTO_NOT_FOUND'::TEXT;
    RETURN;
  END IF;

  IF pg_catalog.left(pg_catalog.btrim(COALESCE(v_etapa_row, '')), 1) <> v_etapa_esperada THEN
    RETURN QUERY SELECT FALSE, 'WRONG_ETAPA'::TEXT;
    RETURN;
  END IF;

  IF v_estado_inscripcion = 'BAJA' THEN
    RETURN QUERY SELECT FALSE, 'INSCRIPTO_BAJA'::TEXT;
    RETURN;
  END IF;

  IF p_es_efectivo IS TRUE THEN
    v_recibido_por := NULLIF(pg_catalog.btrim(COALESCE(p_recibido_por, '')), '');
    IF v_recibido_por IS NULL THEN
      RETURN QUERY SELECT FALSE, 'MISSING_RECIBIDO_POR'::TEXT;
      RETURN;
    END IF;
  ELSE
    v_recibido_por := NULL;
  END IF;

  v_obs := NULLIF(pg_catalog.btrim(COALESCE(p_observaciones, '')), '');
  IF v_obs IS NOT NULL AND pg_catalog.length(v_obs) > 500 THEN
    v_obs := pg_catalog.left(v_obs, 500);
  END IF;

  UPDATE public.pagos
  SET
    estado = 'APROBADO',
    verificado_por = v_coordinador,
    verificado_at = pg_catalog.clock_timestamp(),
    motivo_rechazo = NULL,
    es_efectivo = COALESCE(p_es_efectivo, es_efectivo),
    recibido_por = CASE
      WHEN p_es_efectivo IS NULL THEN recibido_por
      WHEN p_es_efectivo IS TRUE THEN v_recibido_por
      ELSE NULL
    END,
    observaciones = COALESCE(v_obs, observaciones)
  WHERE id = p_pago_id
    AND inscripto_id = v_inscripto_id;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'PAGO_NOT_FOUND'::TEXT;
    RETURN;
  END IF;

  RETURN QUERY SELECT TRUE, NULL::TEXT;
END;
$$;

ALTER FUNCTION public.campa_aprobar_pago_campamento(UUID, TEXT, TEXT, BOOLEAN, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_aprobar_pago_campamento(UUID, TEXT, TEXT, BOOLEAN, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.campa_aprobar_pago_campamento(UUID, TEXT, TEXT, BOOLEAN, TEXT, TEXT) FROM anon;
REVOKE ALL ON FUNCTION public.campa_aprobar_pago_campamento(UUID, TEXT, TEXT, BOOLEAN, TEXT, TEXT) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.campa_aprobar_pago_campamento(UUID, TEXT, TEXT, BOOLEAN, TEXT, TEXT) TO service_role;

-- ------------------------------------------------------------------------------
-- 4. RPC atómica: confirmar devolución pendiente (una única vez)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.campa_confirmar_devolucion(
  p_devolucion_id UUID,
  p_coordinador TEXT,
  p_observaciones TEXT DEFAULT NULL
)
RETURNS TABLE (
  ok BOOLEAN,
  error_code TEXT,
  monto NUMERIC,
  confirmado_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_estado TEXT;
  v_monto NUMERIC(12, 2);
  v_obs_actual TEXT;
  v_coordinador TEXT;
  v_obs_nueva TEXT;
  v_obs_final TEXT;
  v_confirmado_at TIMESTAMPTZ;
BEGIN
  v_coordinador := pg_catalog.btrim(COALESCE(p_coordinador, ''));
  IF pg_catalog.length(v_coordinador) < 2 OR pg_catalog.length(v_coordinador) > 120 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_COORDINADOR'::TEXT, 0::NUMERIC, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  SELECT d.estado, d.monto, d.observaciones
    INTO v_estado, v_monto, v_obs_actual
  FROM public.devoluciones AS d
  WHERE d.id = p_devolucion_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'NOT_FOUND'::TEXT, 0::NUMERIC, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  IF v_estado = 'REALIZADA' THEN
    RETURN QUERY SELECT FALSE, 'ALREADY_CONFIRMED'::TEXT, v_monto, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  v_obs_nueva := NULLIF(pg_catalog.btrim(COALESCE(p_observaciones, '')), '');
  IF v_obs_nueva IS NOT NULL AND pg_catalog.length(v_obs_nueva) > 500 THEN
    v_obs_nueva := pg_catalog.left(v_obs_nueva, 500);
  END IF;

  IF v_obs_nueva IS NULL THEN
    v_obs_final := v_obs_actual;
  ELSIF v_obs_actual IS NULL THEN
    v_obs_final := v_obs_nueva;
  ELSE
    v_obs_final := pg_catalog.left(v_obs_actual || ' | Confirmación: ' || v_obs_nueva, 1000);
  END IF;

  v_confirmado_at := pg_catalog.clock_timestamp();

  UPDATE public.devoluciones
  SET
    estado = 'REALIZADA',
    confirmado_por = v_coordinador,
    confirmado_at = v_confirmado_at,
    observaciones = v_obs_final
  WHERE id = p_devolucion_id
    AND estado = 'PENDIENTE';

  RETURN QUERY SELECT TRUE, NULL::TEXT, v_monto, v_confirmado_at;
END;
$$;

ALTER FUNCTION public.campa_confirmar_devolucion(UUID, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_confirmar_devolucion(UUID, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.campa_confirmar_devolucion(UUID, TEXT, TEXT) FROM anon;
REVOKE ALL ON FUNCTION public.campa_confirmar_devolucion(UUID, TEXT, TEXT) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.campa_confirmar_devolucion(UUID, TEXT, TEXT) TO service_role;

COMMIT;
