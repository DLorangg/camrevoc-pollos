-- ==============================================================================
-- MIGRACIÓN 9: SOLICITUDES Y APLICACIÓN ATÓMICA DE SALDOS A FAVOR A CAMPAMENTOS
-- Proyecto Supabase destino: camrevoc-campa
--
-- ESTADO: PENDIENTE DE EJECUCIÓN MANUAL EN SUPABASE PRODUCTION (camrevoc-campa).
-- Script forward idempotente — NO altera las migraciones 1 a 8 ya aplicadas.
-- ==============================================================================
--
-- Cadena oficial de prerrequisitos en `camrevoc-campa` (ya aplicadas 1..8):
--   1. docs/sql/2026-campamento-rls-remediation.sql
--   2. docs/sql/2026-campamento-rate-limit.sql
--   3. docs/sql/2026-campamento-storage-hardening.sql
--   4. docs/sql/2026-campamento-bajas-devoluciones.sql
--   5. docs/sql/2026-campamento-galerias-privadas.sql
--   6. docs/sql/2026-campamento-saldos-favor.sql
--   7. docs/sql/2026-ravioles-pedidos.sql
--   8. docs/sql/2026-campamento-identidad-importador.sql
--   9. docs/sql/2026-campamento-pagos-con-saldo.sql  (ESTE SCRIPT)
--
-- Propósito:
--   1. Permitir a las familias solicitar la aplicación de su saldo a favor
--      (total o parcial con transferencia/efectivo complementaria) a la cuota de
--      Campamentos 2027 en estado `PENDIENTE`, sin debitar nunca el saldo
--      directamente desde el portal público (`/campamento/pagos`).
--   2. Proveer aprobación administrativa atómica desde `/campamento/admin-general`
--      que, en UNA sola transacción PostgreSQL con bloqueo `FOR UPDATE` sobre
--      solicitud, inscripto y persona:
--        - revalida saldo disponible en `public.saldos_movimientos` y deuda real
--          del campamento en `public.pagos`;
--        - genera el débito en `public.saldos_movimientos` (`categoria = 'CAMPAMENTO'`)
--          delegando en `public.campa_registrar_movimiento_saldo`;
--        - registra el pago `APROBADO` en `public.pagos` (y el pago complementario
--          con comprobante si `monto_complemento > 0`);
--        - actualiza la solicitud a `APROBADA` impidiendo doble aprobación y doble débito.
--   3. Proveer rechazo administrativo (sin impacto contable) y reversión atómica
--      compensatoria (crea crédito compensatorio en `public.saldos_movimientos` vía
--      `public.campa_revertir_movimiento_saldo` y marca los `pagos` vinculados como
--      `REVERTIDO`, sin eliminar jamás registros históricos).
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 0. Guard de prerrequisitos (exige Migraciones 1 a 8 ya aplicadas)
-- ------------------------------------------------------------------------------
DO $$
BEGIN
  IF pg_catalog.to_regclass('public.inscriptos') IS NULL THEN
    RAISE EXCEPTION 'MIGRACION_9_PREREQUISITE_MISSING: falta la tabla public.inscriptos.'
      USING ERRCODE = '55000';
  END IF;

  IF pg_catalog.to_regclass('public.pagos') IS NULL THEN
    RAISE EXCEPTION 'MIGRACION_9_PREREQUISITE_MISSING: falta la tabla public.pagos.'
      USING ERRCODE = '55000';
  END IF;

  IF pg_catalog.to_regclass('public.personas') IS NULL THEN
    RAISE EXCEPTION 'MIGRACION_9_PREREQUISITE_MISSING: falta la tabla public.personas (aplicar Migración 6 primero).'
      USING ERRCODE = '55000';
  END IF;

  IF pg_catalog.to_regclass('public.saldos_movimientos') IS NULL THEN
    RAISE EXCEPTION 'MIGRACION_9_PREREQUISITE_MISSING: falta la tabla public.saldos_movimientos (aplicar Migración 6 primero).'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'inscriptos'
      AND a.attname = 'persona_id'
      AND NOT a.attisdropped
  ) THEN
    RAISE EXCEPTION 'MIGRACION_9_PREREQUISITE_MISSING: falta public.inscriptos.persona_id (aplicar Migración 6 primero).'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'inscriptos'
      AND a.attname = 'estado_inscripcion'
      AND NOT a.attisdropped
  ) THEN
    RAISE EXCEPTION 'MIGRACION_9_PREREQUISITE_MISSING: falta public.inscriptos.estado_inscripcion (aplicar Migración 4 primero).'
      USING ERRCODE = '55000';
  END IF;

  IF pg_catalog.to_regprocedure('public.campa_registrar_movimiento_saldo(uuid,text,bigint,text,text,text,text,text,jsonb)') IS NULL THEN
    RAISE EXCEPTION 'MIGRACION_9_PREREQUISITE_MISSING: falta la RPC public.campa_registrar_movimiento_saldo (aplicar Migraciones 6 y 8 primero).'
      USING ERRCODE = '55000';
  END IF;

  IF pg_catalog.to_regprocedure('public.campa_revertir_movimiento_saldo(uuid,text,text,text)') IS NULL THEN
    RAISE EXCEPTION 'MIGRACION_9_PREREQUISITE_MISSING: falta la RPC public.campa_revertir_movimiento_saldo (aplicar Migración 6 primero).'
      USING ERRCODE = '55000';
  END IF;

  IF pg_catalog.to_regprocedure('public.campa_importar_ravioles_historico_atomico(jsonb,text,text)') IS NULL THEN
    RAISE EXCEPTION 'MIGRACION_9_PREREQUISITE_MISSING: falta la RPC public.campa_importar_ravioles_historico_atomico (aplicar Migración 8 primero).'
      USING ERRCODE = '55000';
  END IF;
END;
$$;

-- ------------------------------------------------------------------------------
-- 1. Ampliar estado permitido en `public.pagos` para soportar `'REVERTIDO'`
--    (compatibilidad con pagos legados con `estado IS NULL` y sin tocar datos)
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_con RECORD;
BEGIN
  FOR v_con IN
    SELECT con.conname
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_class rel ON rel.oid = con.conrelid
    JOIN pg_catalog.pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'pagos'
      AND con.contype = 'c'
      AND pg_catalog.pg_get_constraintdef(con.oid) ~* '\yestado\y'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.pagos DROP CONSTRAINT IF EXISTS %I', v_con.conname);
  END LOOP;

  ALTER TABLE public.pagos
    DROP CONSTRAINT IF EXISTS pagos_estado_check;

  ALTER TABLE public.pagos
    ADD CONSTRAINT pagos_estado_check CHECK (
      estado IS NULL OR estado IN ('PENDIENTE', 'APROBADO', 'RECHAZADO', 'REVERTIDO')
    );
END;
$$;

-- ------------------------------------------------------------------------------
-- 2. Tabla `public.solicitudes_pago_saldo`
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.solicitudes_pago_saldo (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  inscripto_id UUID NOT NULL REFERENCES public.inscriptos(id) ON DELETE RESTRICT,
  persona_id UUID NOT NULL REFERENCES public.personas(id) ON DELETE RESTRICT,
  destino TEXT NOT NULL,
  etapa TEXT NOT NULL,
  tarifa_snapshot BIGINT NOT NULL CHECK (tarifa_snapshot > 0),
  deuda_snapshot BIGINT NOT NULL CHECK (deuda_snapshot >= 0),
  monto_saldo BIGINT NOT NULL CHECK (monto_saldo > 0 AND monto_saldo <= 5000000),
  monto_complemento BIGINT NOT NULL DEFAULT 0 CHECK (monto_complemento >= 0 AND monto_complemento <= 5000000),
  es_efectivo BOOLEAN NOT NULL DEFAULT FALSE,
  recibido_por TEXT NULL,
  comprobante_url TEXT NULL,
  comprobante_sha256 TEXT NULL,
  contacto_telefono TEXT NULL,
  observaciones TEXT NULL,
  estado TEXT NOT NULL DEFAULT 'PENDIENTE'
    CHECK (estado IN ('PENDIENTE', 'APROBADA', 'RECHAZADA', 'REVERTIDA')),
  idempotency_key TEXT NOT NULL UNIQUE,
  saldo_movimiento_id UUID NULL UNIQUE REFERENCES public.saldos_movimientos(id) ON DELETE RESTRICT,
  pago_saldo_id UUID NULL UNIQUE REFERENCES public.pagos(id) ON DELETE RESTRICT,
  pago_complemento_id UUID NULL UNIQUE REFERENCES public.pagos(id) ON DELETE RESTRICT,
  reversion_movimiento_id UUID NULL UNIQUE REFERENCES public.saldos_movimientos(id) ON DELETE RESTRICT,
  resuelto_por TEXT NULL,
  resuelto_at TIMESTAMPTZ NULL,
  motivo_rechazo TEXT NULL,
  revertido_por TEXT NULL,
  revertido_at TIMESTAMPTZ NULL,
  motivo_reversion TEXT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT solicitudes_pago_saldo_complemento_comprobante_check CHECK (
    (
      monto_complemento = 0
      AND comprobante_url IS NULL
      AND es_efectivo = FALSE
      AND recibido_por IS NULL
    )
    OR (
      monto_complemento > 0
      AND comprobante_url IS NOT NULL
      AND pg_catalog.length(pg_catalog.btrim(comprobante_url)) > 0
    )
  ),
  CONSTRAINT solicitudes_pago_saldo_efectivo_cobrador_check CHECK (
    NOT es_efectivo
    OR (recibido_por IS NOT NULL AND pg_catalog.length(pg_catalog.btrim(recibido_por)) > 0)
  ),
  CONSTRAINT solicitudes_pago_saldo_aprobada_invariants_check CHECK (
    estado <> 'APROBADA'
    OR (
      saldo_movimiento_id IS NOT NULL
      AND pago_saldo_id IS NOT NULL
      AND resuelto_por IS NOT NULL
      AND resuelto_at IS NOT NULL
      AND (monto_complemento = 0 OR pago_complemento_id IS NOT NULL)
    )
  ),
  CONSTRAINT solicitudes_pago_saldo_rechazada_invariants_check CHECK (
    estado <> 'RECHAZADA'
    OR (
      resuelto_por IS NOT NULL
      AND resuelto_at IS NOT NULL
      AND motivo_rechazo IS NOT NULL
      AND pg_catalog.length(pg_catalog.btrim(motivo_rechazo)) >= 3
      AND saldo_movimiento_id IS NULL
      AND pago_saldo_id IS NULL
      AND pago_complemento_id IS NULL
    )
  ),
  CONSTRAINT solicitudes_pago_saldo_revertida_invariants_check CHECK (
    estado <> 'REVERTIDA'
    OR (
      saldo_movimiento_id IS NOT NULL
      AND pago_saldo_id IS NOT NULL
      AND reversion_movimiento_id IS NOT NULL
      AND revertido_por IS NOT NULL
      AND revertido_at IS NOT NULL
      AND motivo_reversion IS NOT NULL
      AND pg_catalog.length(pg_catalog.btrim(motivo_reversion)) >= 3
    )
  )
);

CREATE INDEX IF NOT EXISTS idx_solicitudes_pago_saldo_estado_created
  ON public.solicitudes_pago_saldo (estado, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_solicitudes_pago_saldo_inscripto_estado
  ON public.solicitudes_pago_saldo (inscripto_id, estado, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_solicitudes_pago_saldo_persona_estado
  ON public.solicitudes_pago_saldo (persona_id, estado, created_at DESC);

ALTER TABLE public.solicitudes_pago_saldo ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.solicitudes_pago_saldo FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.solicitudes_pago_saldo FROM PUBLIC;
REVOKE ALL ON TABLE public.solicitudes_pago_saldo FROM anon;
REVOKE ALL ON TABLE public.solicitudes_pago_saldo FROM authenticated;
REVOKE ALL ON TABLE public.solicitudes_pago_saldo FROM service_role;
GRANT SELECT ON TABLE public.solicitudes_pago_saldo TO service_role;

CREATE OR REPLACE FUNCTION public.campa_prevent_delete_solicitud_pago_saldo()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'SOLICITUDES_PAGO_SALDO_NO_DELETE: no se permite eliminar solicitudes históricas de pago con saldo.'
    USING ERRCODE = '42501';
END;
$$;

ALTER FUNCTION public.campa_prevent_delete_solicitud_pago_saldo() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_prevent_delete_solicitud_pago_saldo() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_solicitudes_pago_saldo_no_delete ON public.solicitudes_pago_saldo;
CREATE TRIGGER trg_solicitudes_pago_saldo_no_delete
  BEFORE DELETE ON public.solicitudes_pago_saldo
  FOR EACH ROW
  EXECUTE FUNCTION public.campa_prevent_delete_solicitud_pago_saldo();

-- ------------------------------------------------------------------------------
-- 3. RPC 1: public.campa_crear_solicitud_pago_saldo
--    Crea una solicitud PENDIENTE validando identidad canónica, saldo disponible
--    (descontando solicitudes pendientes), deuda del campamento e idempotencia.
--    NUNCA debita saldo ni inserta en `public.pagos`.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.campa_crear_solicitud_pago_saldo(
  p_dni TEXT,
  p_monto_saldo BIGINT,
  p_monto_complemento BIGINT DEFAULT 0,
  p_es_efectivo BOOLEAN DEFAULT FALSE,
  p_recibido_por TEXT DEFAULT NULL,
  p_comprobante_url TEXT DEFAULT NULL,
  p_comprobante_sha256 TEXT DEFAULT NULL,
  p_contacto_telefono TEXT DEFAULT NULL,
  p_observaciones TEXT DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL,
  p_metadata JSONB DEFAULT '{}'::jsonb
)
RETURNS TABLE (
  ok BOOLEAN,
  error_code TEXT,
  already_existed BOOLEAN,
  solicitud_id UUID,
  deuda_actual BIGINT,
  saldo_disponible BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_dni TEXT;
  v_idem TEXT;
  v_comp_url TEXT;
  v_comp_sha TEXT;
  v_recibido_por TEXT;
  v_telefono TEXT;
  v_obs TEXT;
  v_ins RECORD;
  v_persona_id UUID;
  v_saldo_actual BIGINT;
  v_saldo_comprometido BIGINT;
  v_saldo_disponible_solicitar BIGINT;
  v_total_aprobado BIGINT;
  v_deuda_actual BIGINT;
  v_existing RECORD;
  v_inserted_id UUID;
  v_es_efectivo BOOLEAN;
BEGIN
  v_dni := pg_catalog.regexp_replace(COALESCE(p_dni, ''), '[^0-9]', '', 'g');
  IF v_dni !~ '^[0-9]{7,9}$' THEN
    RETURN QUERY SELECT FALSE, 'INVALID_DNI'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  IF p_monto_saldo IS NULL OR p_monto_saldo <= 0 OR p_monto_saldo > 5000000 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_MONTO_SALDO'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  IF p_monto_complemento IS NULL OR p_monto_complemento < 0 OR p_monto_complemento > 5000000 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_MONTO_COMPLEMENTO'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  v_idem := pg_catalog.btrim(COALESCE(p_idempotency_key, ''));
  IF pg_catalog.length(v_idem) < 8 OR pg_catalog.length(v_idem) > 160 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_IDEMPOTENCY_KEY'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  v_comp_url := NULLIF(pg_catalog.btrim(COALESCE(p_comprobante_url, '')), '');
  v_comp_sha := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_comprobante_sha256, ''))), '');
  v_es_efectivo := COALESCE(p_es_efectivo, FALSE);
  v_recibido_por := CASE
    WHEN v_es_efectivo THEN NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_recibido_por, '')), 120), '')
    ELSE NULL
  END;
  v_telefono := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_contacto_telefono, '')), 80), '');
  v_obs := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_observaciones, '')), 500), '');

  IF p_monto_complemento = 0 THEN
    IF v_comp_url IS NOT NULL OR v_es_efectivo THEN
      RETURN QUERY SELECT FALSE, 'UNEXPECTED_COMPLEMENTO_FIELDS'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT;
      RETURN;
    END IF;
    v_comp_sha := NULL;
  ELSE
    IF v_comp_url IS NULL THEN
      RETURN QUERY SELECT FALSE, 'COMPROBANTE_REQUIRED'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT;
      RETURN;
    END IF;
    IF v_es_efectivo AND v_recibido_por IS NULL THEN
      RETURN QUERY SELECT FALSE, 'RECIBIDO_POR_REQUIRED'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT;
      RETURN;
    END IF;
  END IF;

  -- Orden de bloqueo consistente: inscriptos -> personas
  SELECT
    i.id,
    i.dni,
    i.destino,
    i.etapa,
    i.tarifa,
    i.estado_inscripcion,
    i.persona_id
  INTO v_ins
  FROM public.inscriptos AS i
  WHERE i.dni = v_dni
  FOR SHARE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'INSCRIPTO_NOT_FOUND'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  -- Verificación rápida de idempotencia antes de rechazar por saldo agotado en reintentos
  SELECT s.id, s.inscripto_id, s.deuda_snapshot
    INTO v_existing
  FROM public.solicitudes_pago_saldo AS s
  WHERE s.idempotency_key = v_idem;

  IF FOUND THEN
    IF v_existing.inscripto_id <> v_ins.id THEN
      RETURN QUERY SELECT FALSE, 'IDEMPOTENCY_KEY_CONFLICT'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT;
      RETURN;
    END IF;
    RETURN QUERY SELECT TRUE, NULL::TEXT, TRUE, v_existing.id, v_existing.deuda_snapshot, 0::BIGINT;
    RETURN;
  END IF;

  IF COALESCE(v_ins.estado_inscripcion, 'ACTIVO') = 'BAJA' THEN
    RETURN QUERY SELECT FALSE, 'INSCRIPTO_DADO_DE_BAJA'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  v_persona_id := v_ins.persona_id;
  IF v_persona_id IS NULL THEN
    SELECT p.id
      INTO v_persona_id
    FROM public.personas AS p
    WHERE p.dni = v_dni;
  END IF;

  IF v_persona_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'PERSONA_NOT_LINKED'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  -- Serializar por identidad canónica para evitar solicitudes concurrentes por encima del saldo
  PERFORM 1
  FROM public.personas AS p
  WHERE p.id = v_persona_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'PERSONA_NOT_LINKED'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  SELECT COALESCE(
    SUM(CASE WHEN m.tipo = 'CREDITO' THEN m.importe ELSE -m.importe END),
    0
  )::BIGINT
    INTO v_saldo_actual
  FROM public.saldos_movimientos AS m
  WHERE m.persona_id = v_persona_id;

  SELECT COALESCE(SUM(s.monto_saldo), 0)::BIGINT
    INTO v_saldo_comprometido
  FROM public.solicitudes_pago_saldo AS s
  WHERE s.persona_id = v_persona_id
    AND s.estado = 'PENDIENTE';

  v_saldo_disponible_solicitar := GREATEST(0::BIGINT, v_saldo_actual - v_saldo_comprometido);

  SELECT COALESCE(SUM(pg.monto), 0)::BIGINT
    INTO v_total_aprobado
  FROM public.pagos AS pg
  WHERE pg.inscripto_id = v_ins.id
    AND (pg.estado = 'APROBADO' OR pg.estado IS NULL);

  v_deuda_actual := GREATEST(0::BIGINT, COALESCE(v_ins.tarifa, 0)::BIGINT - v_total_aprobado);

  IF v_deuda_actual <= 0 THEN
    RETURN QUERY SELECT FALSE, 'CAMPAMENTO_YA_PAGADO'::TEXT, FALSE, NULL::UUID, v_deuda_actual, v_saldo_disponible_solicitar;
    RETURN;
  END IF;

  IF v_saldo_actual <= 0 THEN
    RETURN QUERY SELECT FALSE, 'NO_SALDO_DISPONIBLE'::TEXT, FALSE, NULL::UUID, v_deuda_actual, 0::BIGINT;
    RETURN;
  END IF;

  IF p_monto_saldo > v_saldo_disponible_solicitar THEN
    RETURN QUERY SELECT FALSE, 'INSUFFICIENT_BALANCE'::TEXT, FALSE, NULL::UUID, v_deuda_actual, v_saldo_disponible_solicitar;
    RETURN;
  END IF;

  IF (p_monto_saldo + p_monto_complemento) > v_deuda_actual THEN
    RETURN QUERY SELECT FALSE, 'EXCEEDS_CAMPAMENTO_DEBT'::TEXT, FALSE, NULL::UUID, v_deuda_actual, v_saldo_disponible_solicitar;
    RETURN;
  END IF;

  INSERT INTO public.solicitudes_pago_saldo (
    inscripto_id,
    persona_id,
    destino,
    etapa,
    tarifa_snapshot,
    deuda_snapshot,
    monto_saldo,
    monto_complemento,
    es_efectivo,
    recibido_por,
    comprobante_url,
    comprobante_sha256,
    contacto_telefono,
    observaciones,
    estado,
    idempotency_key,
    metadata
  ) VALUES (
    v_ins.id,
    v_persona_id,
    v_ins.destino,
    v_ins.etapa,
    v_ins.tarifa::BIGINT,
    v_deuda_actual,
    p_monto_saldo,
    p_monto_complemento,
    v_es_efectivo,
    v_recibido_por,
    v_comp_url,
    v_comp_sha,
    v_telefono,
    v_obs,
    'PENDIENTE',
    v_idem,
    COALESCE(p_metadata, '{}'::jsonb)
  )
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING id INTO v_inserted_id;

  IF v_inserted_id IS NULL THEN
    SELECT s.id, s.inscripto_id, s.deuda_snapshot
      INTO v_existing
    FROM public.solicitudes_pago_saldo AS s
    WHERE s.idempotency_key = v_idem;

    IF NOT FOUND OR v_existing.inscripto_id <> v_ins.id THEN
      RETURN QUERY SELECT FALSE, 'IDEMPOTENCY_KEY_CONFLICT'::TEXT, FALSE, NULL::UUID, v_deuda_actual, v_saldo_disponible_solicitar;
      RETURN;
    END IF;

    RETURN QUERY SELECT TRUE, NULL::TEXT, TRUE, v_existing.id, v_existing.deuda_snapshot, v_saldo_disponible_solicitar;
    RETURN;
  END IF;

  RETURN QUERY SELECT
    TRUE,
    NULL::TEXT,
    FALSE,
    v_inserted_id,
    v_deuda_actual,
    GREATEST(0::BIGINT, v_saldo_disponible_solicitar - p_monto_saldo);
END;
$$;

ALTER FUNCTION public.campa_crear_solicitud_pago_saldo(
  TEXT, BIGINT, BIGINT, BOOLEAN, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB
) OWNER TO postgres;

REVOKE ALL ON FUNCTION public.campa_crear_solicitud_pago_saldo(
  TEXT, BIGINT, BIGINT, BOOLEAN, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.campa_crear_solicitud_pago_saldo(
  TEXT, BIGINT, BIGINT, BOOLEAN, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB
) TO service_role;

-- ------------------------------------------------------------------------------
-- 4. RPC 2: public.campa_aprobar_solicitud_pago_saldo
--    Ejecuta en UNA transacción atómica:
--      - bloqueo FOR UPDATE de solicitud, inscripto y persona;
--      - validación en vivo de saldo disponible y deuda del campamento;
--      - débito en `public.saldos_movimientos` (`CAMPAMENTO`);
--      - alta en `public.pagos` (`APROBADO`) por el saldo y (si aplica) complemento;
--      - transición de la solicitud a `APROBADA`.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.campa_aprobar_solicitud_pago_saldo(
  p_solicitud_id UUID,
  p_responsable TEXT,
  p_observacion_admin TEXT DEFAULT NULL
)
RETURNS TABLE (
  ok BOOLEAN,
  error_code TEXT,
  solicitud_id UUID,
  saldo_movimiento_id UUID,
  pago_saldo_id UUID,
  pago_complemento_id UUID,
  nuevo_saldo BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_responsable TEXT;
  v_obs_admin TEXT;
  v_sol public.solicitudes_pago_saldo%ROWTYPE;
  v_ins RECORD;
  v_persona_esperada UUID;
  v_saldo_actual BIGINT;
  v_total_aprobado BIGINT;
  v_deuda_actual BIGINT;
  v_debit_res RECORD;
  v_pago_saldo_id UUID;
  v_pago_complemento_id UUID := NULL;
  v_short_id TEXT;
  v_obs_pago_saldo TEXT;
  v_obs_pago_comp TEXT;
BEGIN
  IF p_solicitud_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'INVALID_SOLICITUD_ID'::TEXT, NULL::UUID, NULL::UUID, NULL::UUID, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  v_responsable := pg_catalog.btrim(COALESCE(p_responsable, ''));
  IF pg_catalog.length(v_responsable) < 2 OR pg_catalog.length(v_responsable) > 120 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_RESPONSABLE'::TEXT, p_solicitud_id, NULL::UUID, NULL::UUID, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  v_obs_admin := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_observacion_admin, '')), 300), '');

  -- 1. Bloquear la solicitud (impide doble aprobación concurrente)
  SELECT *
    INTO v_sol
  FROM public.solicitudes_pago_saldo AS s
  WHERE s.id = p_solicitud_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'SOLICITUD_NOT_FOUND'::TEXT, p_solicitud_id, NULL::UUID, NULL::UUID, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  IF v_sol.estado = 'APROBADA' THEN
    RETURN QUERY SELECT FALSE, 'ALREADY_APPROVED'::TEXT, v_sol.id, v_sol.saldo_movimiento_id, v_sol.pago_saldo_id, v_sol.pago_complemento_id, 0::BIGINT;
    RETURN;
  END IF;

  IF v_sol.estado <> 'PENDIENTE' THEN
    RETURN QUERY SELECT FALSE, 'INVALID_STATE'::TEXT, v_sol.id, NULL::UUID, NULL::UUID, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  -- 2. Bloquear inscripto (FOR SHARE) y verificar vigencia e identidad canónica
  SELECT i.id, i.dni, i.destino, i.etapa, i.tarifa, i.estado_inscripcion, i.persona_id
    INTO v_ins
  FROM public.inscriptos AS i
  WHERE i.id = v_sol.inscripto_id
  FOR SHARE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'INSCRIPTO_NOT_FOUND'::TEXT, v_sol.id, NULL::UUID, NULL::UUID, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  IF COALESCE(v_ins.estado_inscripcion, 'ACTIVO') = 'BAJA' THEN
    RETURN QUERY SELECT FALSE, 'INSCRIPTO_DADO_DE_BAJA'::TEXT, v_sol.id, NULL::UUID, NULL::UUID, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  v_persona_esperada := v_ins.persona_id;
  IF v_persona_esperada IS NULL THEN
    SELECT p.id
      INTO v_persona_esperada
    FROM public.personas AS p
    WHERE p.dni = pg_catalog.regexp_replace(COALESCE(v_ins.dni, ''), '[^0-9]', '', 'g');
  END IF;

  IF v_persona_esperada IS NULL OR v_persona_esperada <> v_sol.persona_id THEN
    RETURN QUERY SELECT FALSE, 'PERSONA_MISMATCH'::TEXT, v_sol.id, NULL::UUID, NULL::UUID, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  -- 3. Bloquear persona FOR UPDATE (serializa aprobaciones concurrentes sobre el mismo saldo)
  PERFORM 1
  FROM public.personas AS p
  WHERE p.id = v_sol.persona_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'PERSONA_NOT_FOUND'::TEXT, v_sol.id, NULL::UUID, NULL::UUID, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  -- 4. Revalidar saldo disponible real en `public.saldos_movimientos`
  SELECT COALESCE(
    SUM(CASE WHEN m.tipo = 'CREDITO' THEN m.importe ELSE -m.importe END),
    0
  )::BIGINT
    INTO v_saldo_actual
  FROM public.saldos_movimientos AS m
  WHERE m.persona_id = v_sol.persona_id;

  IF v_sol.monto_saldo > v_saldo_actual THEN
    RETURN QUERY SELECT FALSE, 'INSUFFICIENT_BALANCE'::TEXT, v_sol.id, NULL::UUID, NULL::UUID, NULL::UUID, v_saldo_actual;
    RETURN;
  END IF;

  -- 5. Revalidar deuda real del campamento en `public.pagos`
  SELECT COALESCE(SUM(pg.monto), 0)::BIGINT
    INTO v_total_aprobado
  FROM public.pagos AS pg
  WHERE pg.inscripto_id = v_ins.id
    AND (pg.estado = 'APROBADO' OR pg.estado IS NULL);

  v_deuda_actual := GREATEST(0::BIGINT, COALESCE(v_ins.tarifa, 0)::BIGINT - v_total_aprobado);

  IF (v_sol.monto_saldo + v_sol.monto_complemento) > v_deuda_actual THEN
    RETURN QUERY SELECT FALSE, 'EXCEEDS_CAMPAMENTO_DEBT'::TEXT, v_sol.id, NULL::UUID, NULL::UUID, NULL::UUID, v_saldo_actual;
    RETURN;
  END IF;

  v_short_id := pg_catalog.left(v_sol.id::TEXT, 8);

  -- 6. Registrar débito en `public.saldos_movimientos` mediante la RPC canónica
  SELECT *
    INTO v_debit_res
  FROM public.campa_registrar_movimiento_saldo(
    v_sol.persona_id,
    'DEBITO',
    v_sol.monto_saldo,
    'Aplicación de saldo a favor a Campamento ' || v_ins.destino || ' (' || v_ins.etapa || ')',
    'CAMPAMENTO',
    v_responsable,
    'campa-sol-saldo:' || v_sol.id::TEXT,
    'campamento:solicitud-saldo:' || v_sol.id::TEXT,
    pg_catalog.jsonb_build_object(
      'solicitud_pago_saldo_id', v_sol.id,
      'inscripto_id', v_ins.id,
      'destino', v_ins.destino,
      'etapa', v_ins.etapa,
      'monto_complemento', v_sol.monto_complemento,
      'observacion_admin', v_obs_admin
    )
  );

  IF NOT FOUND OR NOT COALESCE(v_debit_res.ok, FALSE) OR v_debit_res.movimiento_id IS NULL THEN
    RAISE EXCEPTION 'SALDO_DEBIT_FAILED: %', COALESCE(v_debit_res.error_code, 'UNKNOWN')
      USING ERRCODE = 'P0001';
  END IF;

  -- 7. Registrar pago APROBADO por la porción cubierta con saldo a favor
  v_obs_pago_saldo := '[Saldo a favor · Sol. ' || v_short_id || '] Aplicación aprobada de saldo disponible';
  IF v_obs_admin IS NOT NULL THEN
    v_obs_pago_saldo := v_obs_pago_saldo || ' · ' || v_obs_admin;
  ELSIF v_sol.observaciones IS NOT NULL THEN
    v_obs_pago_saldo := v_obs_pago_saldo || ' · Familia: ' || v_sol.observaciones;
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
    verificado_por,
    verificado_at,
    es_efectivo,
    recibido_por
  ) VALUES (
    v_ins.id,
    v_sol.monto_saldo,
    NULL,
    pg_catalog.left(v_obs_pago_saldo, 500),
    v_responsable,
    'APROBADO',
    'FAMILIA',
    v_sol.contacto_telefono,
    v_responsable,
    now(),
    FALSE,
    NULL
  )
  RETURNING id INTO v_pago_saldo_id;

  -- 8. Si existe complemento (transferencia/efectivo), registrar pago APROBADO con su comprobante
  IF v_sol.monto_complemento > 0 THEN
    v_obs_pago_comp := '[Complemento saldo · Sol. ' || v_short_id || '] Remanente abonado por ' ||
      CASE WHEN v_sol.es_efectivo THEN 'efectivo' ELSE 'transferencia' END;
    IF v_obs_admin IS NOT NULL THEN
      v_obs_pago_comp := v_obs_pago_comp || ' · ' || v_obs_admin;
    ELSIF v_sol.observaciones IS NOT NULL THEN
      v_obs_pago_comp := v_obs_pago_comp || ' · Familia: ' || v_sol.observaciones;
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
      verificado_por,
      verificado_at,
      es_efectivo,
      recibido_por
    ) VALUES (
      v_ins.id,
      v_sol.monto_complemento,
      v_sol.comprobante_url,
      pg_catalog.left(v_obs_pago_comp, 500),
      v_responsable,
      'APROBADO',
      'FAMILIA',
      v_sol.contacto_telefono,
      v_responsable,
      now(),
      v_sol.es_efectivo,
      v_sol.recibido_por
    )
    RETURNING id INTO v_pago_complemento_id;
  END IF;

  -- 9. Marcar solicitud como APROBADA con trazabilidad completa
  UPDATE public.solicitudes_pago_saldo
  SET
    estado = 'APROBADA',
    saldo_movimiento_id = v_debit_res.movimiento_id,
    pago_saldo_id = v_pago_saldo_id,
    pago_complemento_id = v_pago_complemento_id,
    resuelto_por = v_responsable,
    resuelto_at = now(),
    updated_at = now(),
    metadata = COALESCE(metadata, '{}'::jsonb) || pg_catalog.jsonb_build_object(
      'observacion_admin_aprobacion', v_obs_admin
    )
  WHERE id = v_sol.id;

  RETURN QUERY SELECT
    TRUE,
    NULL::TEXT,
    v_sol.id,
    v_debit_res.movimiento_id,
    v_pago_saldo_id,
    v_pago_complemento_id,
    v_debit_res.nuevo_saldo;
END;
$$;

ALTER FUNCTION public.campa_aprobar_solicitud_pago_saldo(UUID, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_aprobar_solicitud_pago_saldo(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.campa_aprobar_solicitud_pago_saldo(UUID, TEXT, TEXT) TO service_role;

-- ------------------------------------------------------------------------------
-- 5. RPC 3: public.campa_rechazar_solicitud_pago_saldo
--    Rechaza una solicitud PENDIENTE con motivo obligatorio, sin tocar saldos ni pagos.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.campa_rechazar_solicitud_pago_saldo(
  p_solicitud_id UUID,
  p_motivo TEXT,
  p_responsable TEXT
)
RETURNS TABLE (
  ok BOOLEAN,
  error_code TEXT,
  solicitud_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_responsable TEXT;
  v_motivo TEXT;
  v_sol public.solicitudes_pago_saldo%ROWTYPE;
BEGIN
  IF p_solicitud_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'INVALID_SOLICITUD_ID'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  v_responsable := pg_catalog.btrim(COALESCE(p_responsable, ''));
  IF pg_catalog.length(v_responsable) < 2 OR pg_catalog.length(v_responsable) > 120 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_RESPONSABLE'::TEXT, p_solicitud_id;
    RETURN;
  END IF;

  v_motivo := pg_catalog.btrim(COALESCE(p_motivo, ''));
  IF pg_catalog.length(v_motivo) < 3 OR pg_catalog.length(v_motivo) > 300 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_MOTIVO'::TEXT, p_solicitud_id;
    RETURN;
  END IF;

  SELECT *
    INTO v_sol
  FROM public.solicitudes_pago_saldo AS s
  WHERE s.id = p_solicitud_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'SOLICITUD_NOT_FOUND'::TEXT, p_solicitud_id;
    RETURN;
  END IF;

  IF v_sol.estado <> 'PENDIENTE' THEN
    RETURN QUERY SELECT FALSE, 'INVALID_STATE'::TEXT, v_sol.id;
    RETURN;
  END IF;

  UPDATE public.solicitudes_pago_saldo
  SET
    estado = 'RECHAZADA',
    resuelto_por = v_responsable,
    resuelto_at = now(),
    motivo_rechazo = v_motivo,
    updated_at = now()
  WHERE id = v_sol.id;

  RETURN QUERY SELECT TRUE, NULL::TEXT, v_sol.id;
END;
$$;

ALTER FUNCTION public.campa_rechazar_solicitud_pago_saldo(UUID, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_rechazar_solicitud_pago_saldo(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.campa_rechazar_solicitud_pago_saldo(UUID, TEXT, TEXT) TO service_role;

-- ------------------------------------------------------------------------------
-- 6. RPC 4: public.campa_revertir_solicitud_pago_saldo
--    Reversión atómica compensatoria de una solicitud APROBADA:
--      - genera CREDITO compensatorio en `public.saldos_movimientos` vía
--        `public.campa_revertir_movimiento_saldo` (sin borrar historial);
--      - marca `public.pagos` asociados como `REVERTIDO` (sin borrar filas);
--      - actualiza la solicitud a `REVERTIDA`.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.campa_revertir_solicitud_pago_saldo(
  p_solicitud_id UUID,
  p_motivo TEXT,
  p_responsable TEXT
)
RETURNS TABLE (
  ok BOOLEAN,
  error_code TEXT,
  solicitud_id UUID,
  reversion_movimiento_id UUID,
  nuevo_saldo BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_responsable TEXT;
  v_motivo TEXT;
  v_sol public.solicitudes_pago_saldo%ROWTYPE;
  v_rev_res RECORD;
BEGIN
  IF p_solicitud_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'INVALID_SOLICITUD_ID'::TEXT, NULL::UUID, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  v_responsable := pg_catalog.btrim(COALESCE(p_responsable, ''));
  IF pg_catalog.length(v_responsable) < 2 OR pg_catalog.length(v_responsable) > 120 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_RESPONSABLE'::TEXT, p_solicitud_id, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  v_motivo := pg_catalog.btrim(COALESCE(p_motivo, ''));
  IF pg_catalog.length(v_motivo) < 3 OR pg_catalog.length(v_motivo) > 180 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_MOTIVO'::TEXT, p_solicitud_id, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  SELECT *
    INTO v_sol
  FROM public.solicitudes_pago_saldo AS s
  WHERE s.id = p_solicitud_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'SOLICITUD_NOT_FOUND'::TEXT, p_solicitud_id, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  IF v_sol.estado = 'REVERTIDA' THEN
    RETURN QUERY SELECT FALSE, 'ALREADY_REVERSED'::TEXT, v_sol.id, v_sol.reversion_movimiento_id, 0::BIGINT;
    RETURN;
  END IF;

  IF v_sol.estado <> 'APROBADA' OR v_sol.saldo_movimiento_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'INVALID_STATE'::TEXT, v_sol.id, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  -- Serializar por identidad canónica
  PERFORM 1
  FROM public.personas AS p
  WHERE p.id = v_sol.persona_id
  FOR UPDATE;

  -- 1. Crear movimiento compensatorio CREDITO en el libro mayor inmutable
  SELECT *
    INTO v_rev_res
  FROM public.campa_revertir_movimiento_saldo(
    v_sol.saldo_movimiento_id,
    v_responsable,
    v_motivo,
    'rev-campa-sol-saldo:' || v_sol.id::TEXT
  );

  IF NOT FOUND OR NOT COALESCE(v_rev_res.ok, FALSE) OR v_rev_res.movimiento_id IS NULL THEN
    RAISE EXCEPTION 'SALDO_REVERSAL_FAILED: %', COALESCE(v_rev_res.error_code, 'UNKNOWN')
      USING ERRCODE = 'P0001';
  END IF;

  -- 2. Marcar los pagos asociados como REVERTIDO (sin borrar registros históricos)
  UPDATE public.pagos
  SET
    estado = 'REVERTIDO',
    motivo_rechazo = pg_catalog.left('Reversión de pago con saldo: ' || v_motivo, 300),
    verificado_por = v_responsable,
    verificado_at = now()
  WHERE id = v_sol.pago_saldo_id
     OR (v_sol.pago_complemento_id IS NOT NULL AND id = v_sol.pago_complemento_id);

  -- 3. Actualizar la solicitud a REVERTIDA
  UPDATE public.solicitudes_pago_saldo
  SET
    estado = 'REVERTIDA',
    reversion_movimiento_id = v_rev_res.movimiento_id,
    revertido_por = v_responsable,
    revertido_at = now(),
    motivo_reversion = v_motivo,
    updated_at = now()
  WHERE id = v_sol.id;

  RETURN QUERY SELECT
    TRUE,
    NULL::TEXT,
    v_sol.id,
    v_rev_res.movimiento_id,
    v_rev_res.nuevo_saldo;
END;
$$;

ALTER FUNCTION public.campa_revertir_solicitud_pago_saldo(UUID, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_revertir_solicitud_pago_saldo(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.campa_revertir_solicitud_pago_saldo(UUID, TEXT, TEXT) TO service_role;

COMMIT;
