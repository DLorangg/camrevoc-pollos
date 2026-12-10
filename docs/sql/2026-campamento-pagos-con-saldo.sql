-- ==============================================================================
-- MIGRACIÓN 9: SOLICITUDES Y APLICACIÓN ATÓMICA DE SALDOS A FAVOR A CAMPAMENTOS,
-- CENTRALIZACIÓN DE ESCRITURAS DE `public.pagos`, M-03 INTEGRAL Y CAPACIDADES
-- TRANSACCIONALES EN ESQUEMA PRIVADO `campa_internal`
-- Proyecto Supabase destino: camrevoc-campa
--
-- ESTADO: PENDIENTE DE EJECUCIÓN MANUAL EN SUPABASE PRODUCTION (camrevoc-campa).
-- Script forward idempotente — NO altera los archivos de Migraciones 1 a 8.
-- Post-despliegue de PR #12, ejecutar `docs/sql/2026-campamento-pagos-revoke-direct-writes.sql`
-- (Migración 9b) para revocar `INSERT, UPDATE` directos sobre `public.pagos` a `service_role`.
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
--  9b. docs/sql/2026-campamento-pagos-revoke-direct-writes.sql (post-deploy)
--
-- Jerarquía global de bloqueos (DAG estricto sin inversiones):
--   R0a: advisory('idemp:' || K) -> campa_pago_idempotency            (M2)
--   R0b: advisory('sol_idem:' || K)                                   (M9 crear solicitud)
--   R0c: public.ravioles_pedidos                                      (M7)
--   R0d: public.galerias_comprobantes                                 (M5)
--   R1 : public.inscriptos
--   R2 : public.solicitudes_pago_saldo (filas existentes FOR UPDATE)
--   R3 : public.personas
--   R4 : public.pagos | public.devoluciones (componentes disjuntos)
--   R5 : public.saldos_movimientos | campa_internal.tx_capabilities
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

  IF pg_catalog.to_regclass('public.devoluciones') IS NULL THEN
    RAISE EXCEPTION 'MIGRACION_9_PREREQUISITE_MISSING: falta la tabla public.devoluciones (aplicar Migración 4 primero).'
      USING ERRCODE = '55000';
  END IF;

  IF pg_catalog.to_regclass('public.campa_rate_limits') IS NULL THEN
    RAISE EXCEPTION 'MIGRACION_9_PREREQUISITE_MISSING: falta la tabla public.campa_rate_limits (aplicar Migración 2 primero).'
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
-- 1. Esquema privado `campa_internal` y tabla de capacidades transaccionales (A-03)
--    No expuesto por PostgREST; cero privilegios para PUBLIC, anon, authenticated
--    y service_role. Solo accesible por funciones SECURITY DEFINER propiedad de postgres.
-- ------------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS campa_internal AUTHORIZATION postgres;
REVOKE ALL ON SCHEMA campa_internal FROM PUBLIC;
REVOKE ALL ON SCHEMA campa_internal FROM anon;
REVOKE ALL ON SCHEMA campa_internal FROM authenticated;
REVOKE ALL ON SCHEMA campa_internal FROM service_role;

CREATE TABLE IF NOT EXISTS campa_internal.tx_capabilities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  txid BIGINT NOT NULL,
  backend_pid INTEGER NOT NULL,
  action TEXT NOT NULL CHECK (
    action IN ('REVERT_SOLICITUD_PAGO', 'REVERT_SOLICITUD_SALDO', 'APPROVE_PAGO')
  ),
  solicitud_id UUID NULL,
  target_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  CONSTRAINT tx_capabilities_action_solicitud_check CHECK (
    (action IN ('REVERT_SOLICITUD_PAGO', 'REVERT_SOLICITUD_SALDO') AND solicitud_id IS NOT NULL)
    OR (action = 'APPROVE_PAGO' AND solicitud_id IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tx_capabilities_oneshot
  ON campa_internal.tx_capabilities (
    txid,
    backend_pid,
    action,
    COALESCE(solicitud_id, '00000000-0000-0000-0000-000000000000'::uuid),
    target_id
  );

ALTER TABLE campa_internal.tx_capabilities OWNER TO postgres;
ALTER TABLE campa_internal.tx_capabilities ENABLE ROW LEVEL SECURITY;
ALTER TABLE campa_internal.tx_capabilities FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE campa_internal.tx_capabilities FROM PUBLIC;
REVOKE ALL ON TABLE campa_internal.tx_capabilities FROM anon;
REVOKE ALL ON TABLE campa_internal.tx_capabilities FROM authenticated;
REVOKE ALL ON TABLE campa_internal.tx_capabilities FROM service_role;

-- ------------------------------------------------------------------------------
-- 2. Ampliar estado permitido en `public.pagos` para soportar `'REVERTIDO'`
--    y revocar `DELETE` a `service_role` (cero impacto en producción vigente)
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

REVOKE DELETE ON TABLE public.pagos FROM service_role;

-- ------------------------------------------------------------------------------
-- 3. Ampliar `public.campa_rate_limits` de 12 a 14 scopes (M-01)
--    Conserva intactos los 12 scopes de Migraciones 2, 5 y 7 y suma 2 scopes
--    exclusivos para `consultarDisponibilidadSaldoCampamento`.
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
      'familia_consultar_saldo_ip',
      'familia_consultar_saldo_dni',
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
    'familia_consultar_saldo_ip',
    'familia_consultar_saldo_dni',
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
      scope,
      subject_hash,
      attempt_count,
      window_started_at,
      blocked_until,
      updated_at
    ) VALUES (
      p_scope,
      p_subject_hash,
      1,
      v_now,
      NULL,
      v_now
    );

    RETURN QUERY SELECT TRUE, GREATEST(0, p_max_attempts - 1), 0;
    RETURN;
  END IF;

  IF v_row.blocked_until IS NOT NULL AND v_row.blocked_until > v_now THEN
    RETURN QUERY SELECT
      FALSE,
      0,
      GREATEST(1, pg_catalog.ceil(EXTRACT(EPOCH FROM (v_row.blocked_until - v_now)))::INTEGER);
    RETURN;
  END IF;

  IF v_row.window_started_at + pg_catalog.make_interval(secs => p_window_seconds) <= v_now
     OR (v_row.blocked_until IS NOT NULL AND v_row.blocked_until <= v_now) THEN
    UPDATE public.campa_rate_limits
    SET attempt_count = 1,
        window_started_at = v_now,
        blocked_until = NULL,
        updated_at = v_now
    WHERE scope = p_scope
      AND subject_hash = p_subject_hash;

    RETURN QUERY SELECT TRUE, GREATEST(0, p_max_attempts - 1), 0;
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

    RETURN QUERY SELECT FALSE, 0, p_block_seconds;
    RETURN;
  END IF;

  UPDATE public.campa_rate_limits
  SET attempt_count = v_new_count,
      updated_at = v_now
  WHERE scope = p_scope
    AND subject_hash = p_subject_hash;

  RETURN QUERY SELECT TRUE, GREATEST(0, p_max_attempts - v_new_count), 0;
END;
$$;

ALTER FUNCTION public.campa_check_and_increment_rate_limit(TEXT, TEXT, INTEGER, INTEGER, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_check_and_increment_rate_limit(TEXT, TEXT, INTEGER, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.campa_check_and_increment_rate_limit(TEXT, TEXT, INTEGER, INTEGER, INTEGER) TO service_role;

-- ------------------------------------------------------------------------------
-- 4. Tabla `public.solicitudes_pago_saldo` + índices (incl. M-05 sha256)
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
  ON public.solicitudes_pago_saldo (estado, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_solicitudes_pago_saldo_inscripto_estado
  ON public.solicitudes_pago_saldo (inscripto_id, estado, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_solicitudes_pago_saldo_persona_estado
  ON public.solicitudes_pago_saldo (persona_id, estado, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_solicitudes_pago_saldo_comp_sha256
  ON public.solicitudes_pago_saldo (comprobante_sha256)
  WHERE comprobante_sha256 IS NOT NULL;

ALTER TABLE public.solicitudes_pago_saldo OWNER TO postgres;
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
REVOKE ALL ON FUNCTION public.campa_prevent_delete_solicitud_pago_saldo() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_solicitudes_pago_saldo_no_delete ON public.solicitudes_pago_saldo;
CREATE TRIGGER trg_solicitudes_pago_saldo_no_delete
  BEFORE DELETE ON public.solicitudes_pago_saldo
  FOR EACH ROW
  EXECUTE FUNCTION public.campa_prevent_delete_solicitud_pago_saldo();

-- ------------------------------------------------------------------------------
-- 5. Triggers de integridad en `public.pagos` dentro del esquema `campa_internal`
--    (A-03 + M-03 — cubren también escrituras directas en la ventana M9 -> M9b)
--
--    - `guard_pagos_insert()` (BEFORE INSERT):
--        Se dispara antes de insertar en heap (sin lock previo en `pagos`).
--        Para `APROBADO` / `NULL`: bloquea `inscriptos FOR UPDATE` (R1), impide
--        `BAJA` y valida `SUM(APROBADO) + NEW.monto <= tarifa` serializado.
--        Para `PENDIENTE`: bloquea `inscriptos FOR SHARE` (R1) e impide `BAJA`.
--        Rechaza `NEW.estado = 'REVERTIDO'` en INSERT.
--    - `guard_pagos_update()` (BEFORE UPDATE):
--        JAMÁS bloquea `public.inscriptos` (cero aristas R4 -> R1).
--        Impide mutar `monto`/`inscripto_id`, inmutabiliza `OLD.estado = 'REVERTIDO'`,
--        exige capacidad de un solo uso `'APPROVE_PAGO'` para transicionar a
--        `'APROBADO'`, exige capacidad `'REVERT_SOLICITUD_PAGO'` para pagos ligados
--        a `solicitudes_pago_saldo` o transición a `'REVERTIDO'`, y restringe
--        `'RECHAZADO'` exclusivamente desde `OLD.estado = 'PENDIENTE'`.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION campa_internal.guard_pagos_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_estado_nuevo TEXT;
  v_ins RECORD;
  v_total_aprobado NUMERIC(12, 2);
BEGIN
  v_estado_nuevo := COALESCE(NEW.estado, 'APROBADO');

  IF v_estado_nuevo = 'REVERTIDO' THEN
    RAISE EXCEPTION 'PAGO_INSERT_REVERTIDO_FORBIDDEN: no se permite insertar un pago en estado REVERTIDO.'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.monto IS NULL OR NEW.monto <= 0 THEN
    RAISE EXCEPTION 'INVALID_PAGO_MONTO: el monto del pago debe ser positivo.'
      USING ERRCODE = '22023';
  END IF;

  IF v_estado_nuevo = 'APROBADO' THEN
    SELECT i.id, i.tarifa, i.estado_inscripcion
      INTO v_ins
    FROM public.inscriptos AS i
    WHERE i.id = NEW.inscripto_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'INSCRIPTO_NOT_FOUND' USING ERRCODE = '23503';
    END IF;

    IF COALESCE(v_ins.estado_inscripcion, 'ACTIVO') = 'BAJA' THEN
      RAISE EXCEPTION 'INSCRIPTO_DADO_DE_BAJA: no se permiten pagos aprobados sobre un participante dado de baja.'
        USING ERRCODE = '42501';
    END IF;

    IF COALESCE(v_ins.tarifa, 0) > 0 THEN
      SELECT COALESCE(pg_catalog.sum(pg.monto), 0)::NUMERIC(12, 2)
        INTO v_total_aprobado
      FROM public.pagos AS pg
      WHERE pg.inscripto_id = NEW.inscripto_id
        AND (pg.estado = 'APROBADO' OR pg.estado IS NULL);

      IF (v_total_aprobado + NEW.monto::NUMERIC(12, 2)) > v_ins.tarifa::NUMERIC(12, 2) THEN
        RAISE EXCEPTION 'EXCEEDS_CAMPAMENTO_DEBT: el monto aprobado supera la tarifa pendiente del campamento.'
          USING ERRCODE = '23514';
      END IF;
    END IF;
  ELSIF v_estado_nuevo = 'PENDIENTE' THEN
    SELECT i.id, i.estado_inscripcion
      INTO v_ins
    FROM public.inscriptos AS i
    WHERE i.id = NEW.inscripto_id
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'INSCRIPTO_NOT_FOUND' USING ERRCODE = '23503';
    END IF;

    IF COALESCE(v_ins.estado_inscripcion, 'ACTIVO') = 'BAJA' THEN
      RAISE EXCEPTION 'INSCRIPTO_DADO_DE_BAJA: no se permiten nuevos pagos sobre un participante dado de baja.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION campa_internal.guard_pagos_insert() OWNER TO postgres;
REVOKE ALL ON FUNCTION campa_internal.guard_pagos_insert() FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION campa_internal.guard_pagos_update()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_old_estado TEXT := COALESCE(OLD.estado, 'APROBADO');
  v_new_estado TEXT := COALESCE(NEW.estado, 'APROBADO');
  v_linked_sol_id UUID := NULL;
  v_cap_id UUID := NULL;
BEGIN
  IF NEW.monto IS DISTINCT FROM OLD.monto OR NEW.inscripto_id IS DISTINCT FROM OLD.inscripto_id THEN
    RAISE EXCEPTION 'PAGO_IMMUTABLE_AMOUNT_OR_INSCRIPTO: no se permite modificar monto ni inscripto_id en public.pagos.'
      USING ERRCODE = '42501';
  END IF;

  IF v_old_estado = 'REVERTIDO' THEN
    RAISE EXCEPTION 'PAGO_REVERTIDO_INMUTABLE: un pago en estado REVERTIDO es inmutable y no puede modificarse.'
      USING ERRCODE = '42501';
  END IF;

  SELECT s.id
    INTO v_linked_sol_id
  FROM public.solicitudes_pago_saldo AS s
  WHERE s.pago_saldo_id = OLD.id
     OR s.pago_complemento_id = OLD.id
  LIMIT 1;

  -- Rama 1: pago vinculado a una solicitud de saldo o transición hacia REVERTIDO
  IF v_linked_sol_id IS NOT NULL OR v_new_estado = 'REVERTIDO' THEN
    IF v_linked_sol_id IS NULL OR v_old_estado <> 'APROBADO' OR v_new_estado <> 'REVERTIDO' THEN
      RAISE EXCEPTION 'PAGO_SALDO_TRANSITION_FORBIDDEN: los pagos vinculados a saldo solo pueden transicionar de APROBADO a REVERTIDO mediante reversión atómica de su solicitud.'
        USING ERRCODE = '42501';
    END IF;

    DELETE FROM campa_internal.tx_capabilities AS c
    WHERE c.txid = pg_catalog.txid_current()
      AND c.backend_pid = pg_catalog.pg_backend_pid()
      AND c.action = 'REVERT_SOLICITUD_PAGO'
      AND c.solicitud_id = v_linked_sol_id
      AND c.target_id = OLD.id
    RETURNING c.id INTO v_cap_id;

    IF v_cap_id IS NULL THEN
      RAISE EXCEPTION 'PAGO_TX_CAPABILITY_REQUIRED: falta capacidad transaccional válida para revertir este pago.'
        USING ERRCODE = '42501';
    END IF;

    RETURN NEW;
  END IF;

  -- Rama 2: transición hacia APROBADO (exige capacidad de un solo uso emitida por campa_aprobar_pago_campamento)
  IF v_new_estado = 'APROBADO' AND v_old_estado <> 'APROBADO' THEN
    IF v_old_estado NOT IN ('PENDIENTE', 'RECHAZADO') THEN
      RAISE EXCEPTION 'PAGO_INVALID_APPROVAL_STATE: solo pueden aprobarse pagos en estado PENDIENTE o RECHAZADO.'
        USING ERRCODE = '42501';
    END IF;

    DELETE FROM campa_internal.tx_capabilities AS c
    WHERE c.txid = pg_catalog.txid_current()
      AND c.backend_pid = pg_catalog.pg_backend_pid()
      AND c.action = 'APPROVE_PAGO'
      AND c.solicitud_id IS NULL
      AND c.target_id = OLD.id
    RETURNING c.id INTO v_cap_id;

    IF v_cap_id IS NULL THEN
      RAISE EXCEPTION 'PAGO_APPROVAL_CAPABILITY_REQUIRED: las aprobaciones de pagos deben ejecutarse exclusivamente mediante campa_aprobar_pago_campamento.'
        USING ERRCODE = '42501';
    END IF;

    RETURN NEW;
  END IF;

  -- Rama 3: transición hacia RECHAZADO (solo permitido desde PENDIENTE)
  IF v_new_estado = 'RECHAZADO' AND v_old_estado <> 'RECHAZADO' THEN
    IF v_old_estado <> 'PENDIENTE' THEN
      RAISE EXCEPTION 'PAGO_REJECT_REQUIRES_PENDIENTE: solo pueden rechazarse pagos en estado PENDIENTE.'
        USING ERRCODE = '42501';
    END IF;

    RETURN NEW;
  END IF;

  -- Rama 4: impedir volver a PENDIENTE un pago ya resuelto
  IF v_new_estado = 'PENDIENTE' AND v_old_estado <> 'PENDIENTE' THEN
    RAISE EXCEPTION 'PAGO_INVALID_STATE_REGRESSION: no se permite revertir un pago a estado PENDIENTE.'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION campa_internal.guard_pagos_update() OWNER TO postgres;
REVOKE ALL ON FUNCTION campa_internal.guard_pagos_update() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_pagos_guard_insert ON public.pagos;
CREATE TRIGGER trg_pagos_guard_insert
  BEFORE INSERT ON public.pagos
  FOR EACH ROW
  EXECUTE FUNCTION campa_internal.guard_pagos_insert();

DROP TRIGGER IF EXISTS trg_pagos_guard_update ON public.pagos;
CREATE TRIGGER trg_pagos_guard_update
  BEFORE UPDATE ON public.pagos
  FOR EACH ROW
  EXECUTE FUNCTION campa_internal.guard_pagos_update();

-- ------------------------------------------------------------------------------
-- 6. Endurecimiento de RPCs preexistentes (misma firma, sin tocar archivos M1..M8)
--    6.1 `public.campa_importar_lote_saldos` (D-04): orden determinista por
--        `(persona_id ASC, idempotency_key ASC)` + preservación de H-08.
--    6.2 `public.campa_revertir_movimiento_saldo` (A-03): exige capacidad
--        `'REVERT_SOLICITUD_SALDO'` si el movimiento está ligado a solicitud.
--    6.3 `public.campa_dar_de_baja_inscripto` (M-04): auto-rechaza solicitudes
--        PENDIENTE del inscripto en orden `inscriptos -> solicitudes (id ASC)`.
--    6.4 `public.campa_aprobar_pago_campamento` (A-03 + M-03): orden `R1 -> R4`,
--        chequeo de estado/saldo/tarifa + capacidad `'APPROVE_PAGO'`.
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
  v_existing_persona_id UUID;
  v_procesados INTEGER := 0;
  v_acreditados INTEGER := 0;
  v_omitidos INTEGER := 0;
  v_total BIGINT := 0;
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

  -- Orden determinista por (persona_id ASC, idempotency_key ASC) para prevenir
  -- deadlocks intra-tabla en llamadas concurrentes directas (D-04).
  FOR v_item IN
    SELECT elem
    FROM pg_catalog.jsonb_array_elements(p_items) AS elem
    ORDER BY
      pg_catalog.btrim(COALESCE(elem ->> 'persona_id', '')) ASC,
      pg_catalog.btrim(COALESCE(elem ->> 'idempotency_key', '')) ASC
  LOOP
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

    IF FOUND THEN
      IF v_existing_persona_id <> v_persona_id THEN
        RAISE EXCEPTION 'IDEMPOTENCY_KEY_PERSONA_MISMATCH' USING ERRCODE = '22023';
      END IF;
      v_omitidos := v_omitidos + 1;
      CONTINUE;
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
      SELECT m.persona_id
        INTO v_existing_persona_id
      FROM public.saldos_movimientos AS m
      WHERE m.idempotency_key = v_idem;

      IF v_existing_persona_id IS DISTINCT FROM v_persona_id THEN
        RAISE EXCEPTION 'IDEMPOTENCY_KEY_PERSONA_MISMATCH' USING ERRCODE = '22023';
      END IF;

      v_omitidos := v_omitidos + 1;
    END IF;
  END LOOP;

  RETURN QUERY SELECT v_procesados, v_acreditados, v_omitidos, v_total;
END;
$$;

ALTER FUNCTION public.campa_importar_lote_saldos(JSONB, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_importar_lote_saldos(JSONB, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.campa_importar_lote_saldos(JSONB, TEXT, TEXT) TO service_role;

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
  v_linked_sol_id UUID := NULL;
  v_cap_id UUID := NULL;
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

  -- Protección A-03 en PostgreSQL: impedir reversión directa de un débito
  -- asociado a una solicitud de pago con saldo salvo que exista capacidad
  -- transaccional de un solo uso emitida por `campa_revertir_solicitud_pago_saldo`.
  SELECT s.id
    INTO v_linked_sol_id
  FROM public.solicitudes_pago_saldo AS s
  WHERE s.saldo_movimiento_id = v_orig.id
  LIMIT 1;

  IF v_linked_sol_id IS NOT NULL
     OR COALESCE(v_orig.referencia_origen, '') LIKE 'campamento:solicitud-saldo:%' THEN
    IF v_linked_sol_id IS NULL THEN
      RETURN QUERY SELECT FALSE, 'LINKED_TO_SOLICITUD_PAGO_SALDO'::TEXT, NULL::UUID, 0::BIGINT;
      RETURN;
    END IF;

    DELETE FROM campa_internal.tx_capabilities AS c
    WHERE c.txid = pg_catalog.txid_current()
      AND c.backend_pid = pg_catalog.pg_backend_pid()
      AND c.action = 'REVERT_SOLICITUD_SALDO'
      AND c.solicitud_id = v_linked_sol_id
      AND c.target_id = v_orig.id
    RETURNING c.id INTO v_cap_id;

    IF v_cap_id IS NULL THEN
      RETURN QUERY SELECT FALSE, 'LINKED_TO_SOLICITUD_PAGO_SALDO'::TEXT, NULL::UUID, 0::BIGINT;
      RETURN;
    END IF;
  END IF;

  -- Bloquear la persona (R3) para serializar el chequeo de saldo y reversión única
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
REVOKE ALL ON FUNCTION public.campa_revertir_movimiento_saldo(UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.campa_revertir_movimiento_saldo(UUID, TEXT, TEXT, TEXT) TO service_role;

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
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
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

  -- R1: inscriptos FOR UPDATE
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

  -- R2: bloquear en orden determinista (id ASC) y cancelar automáticamente
  -- toda solicitud PENDIENTE de uso de saldo para liberar saldo comprometido (M-04)
  PERFORM 1
  FROM public.solicitudes_pago_saldo AS s
  WHERE s.inscripto_id = p_inscripto_id
    AND s.estado = 'PENDIENTE'
  ORDER BY s.id ASC
  FOR UPDATE;

  UPDATE public.solicitudes_pago_saldo
  SET
    estado = 'RECHAZADA',
    resuelto_por = v_coordinador,
    resuelto_at = v_now,
    motivo_rechazo = 'Cancelada automáticamente por baja administrativa del participante',
    updated_at = v_now
  WHERE inscripto_id = p_inscripto_id
    AND estado = 'PENDIENTE';

  -- Calcular el total efectivamente cobrado (pagos APROBADO o legados sin estado)
  SELECT COALESCE(pg_catalog.sum(p.monto), 0)::NUMERIC(12, 2)
    INTO v_total_aprobado
  FROM public.pagos AS p
  WHERE p.inscripto_id = p_inscripto_id
    AND (p.estado = 'APROBADO' OR p.estado IS NULL);

  UPDATE public.inscriptos
  SET
    estado_inscripcion = 'BAJA',
    baja_at = v_now,
    baja_por = v_coordinador,
    baja_motivo = v_motivo
  WHERE id = p_inscripto_id;

  v_devolucion_id := NULL;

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
REVOKE ALL ON FUNCTION public.campa_dar_de_baja_inscripto(UUID, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.campa_dar_de_baja_inscripto(UUID, TEXT, TEXT, TEXT, TEXT) TO service_role;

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
  v_tarifa NUMERIC(12, 2);
  v_coordinador TEXT;
  v_etapa_esperada TEXT;
  v_recibido_por TEXT;
  v_obs TEXT;
  v_pago RECORD;
  v_total_aprobado NUMERIC(12, 2);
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

  -- Descubrimiento sin lock
  SELECT p.inscripto_id
    INTO v_inscripto_id
  FROM public.pagos AS p
  WHERE p.id = p_pago_id;

  IF NOT FOUND OR v_inscripto_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'PAGO_NOT_FOUND'::TEXT;
    RETURN;
  END IF;

  -- R1: inscriptos FOR UPDATE primero (serializa con bajas, solicitudes y carga manual)
  SELECT i.estado_inscripcion, i.etapa, COALESCE(i.tarifa, 0)::NUMERIC(12, 2)
    INTO v_estado_inscripcion, v_etapa_row, v_tarifa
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

  -- R4: bloquear fila de pago y revalidar pertenencia + estado
  SELECT p.id, p.inscripto_id, p.monto::NUMERIC(12, 2) AS monto, COALESCE(p.estado, 'APROBADO') AS estado
    INTO v_pago
  FROM public.pagos AS p
  WHERE p.id = p_pago_id
  FOR UPDATE;

  IF NOT FOUND OR v_pago.inscripto_id <> v_inscripto_id THEN
    RETURN QUERY SELECT FALSE, 'PAGO_NOT_FOUND'::TEXT;
    RETURN;
  END IF;

  IF v_pago.estado = 'REVERTIDO' THEN
    RETURN QUERY SELECT FALSE, 'PAGO_REVERTIDO'::TEXT;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.solicitudes_pago_saldo AS s
    WHERE s.pago_saldo_id = v_pago.id
       OR s.pago_complemento_id = v_pago.id
  ) THEN
    RETURN QUERY SELECT FALSE, 'PAGO_LINKED_TO_SALDO_SOLICITUD'::TEXT;
    RETURN;
  END IF;

  IF v_pago.estado = 'APROBADO' THEN
    RETURN QUERY SELECT FALSE, 'ALREADY_APPROVED'::TEXT;
    RETURN;
  END IF;

  IF v_pago.estado NOT IN ('PENDIENTE', 'RECHAZADO') THEN
    RETURN QUERY SELECT FALSE, 'INVALID_PAGO_STATE'::TEXT;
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

  -- M-03: validar límite de tarifa bajo `inscriptos FOR UPDATE`
  IF v_tarifa > 0 THEN
    SELECT COALESCE(pg_catalog.sum(pg.monto), 0)::NUMERIC(12, 2)
      INTO v_total_aprobado
    FROM public.pagos AS pg
    WHERE pg.inscripto_id = v_inscripto_id
      AND pg.id <> v_pago.id
      AND (pg.estado = 'APROBADO' OR pg.estado IS NULL);

    IF (v_total_aprobado + v_pago.monto) > v_tarifa THEN
      RETURN QUERY SELECT FALSE, 'EXCEEDS_CAMPAMENTO_DEBT'::TEXT;
      RETURN;
    END IF;
  END IF;

  -- R5: emitir capacidad de un solo uso para el trigger `guard_pagos_update`
  INSERT INTO campa_internal.tx_capabilities (txid, backend_pid, action, solicitud_id, target_id)
  VALUES (pg_catalog.txid_current(), pg_catalog.pg_backend_pid(), 'APPROVE_PAGO', NULL, v_pago.id);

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
  WHERE id = v_pago.id
    AND inscripto_id = v_inscripto_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PAGO_APPROVAL_UPDATE_FAILED' USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM campa_internal.tx_capabilities AS c
    WHERE c.txid = pg_catalog.txid_current()
      AND c.backend_pid = pg_catalog.pg_backend_pid()
      AND c.action = 'APPROVE_PAGO'
      AND c.target_id = v_pago.id
  ) THEN
    RAISE EXCEPTION 'TX_CAPABILITY_NOT_CONSUMED' USING ERRCODE = 'P0001';
  END IF;

  RETURN QUERY SELECT TRUE, NULL::TEXT;
END;
$$;

ALTER FUNCTION public.campa_aprobar_pago_campamento(UUID, TEXT, TEXT, BOOLEAN, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_aprobar_pago_campamento(UUID, TEXT, TEXT, BOOLEAN, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.campa_aprobar_pago_campamento(UUID, TEXT, TEXT, BOOLEAN, TEXT, TEXT) TO service_role;

-- ------------------------------------------------------------------------------
-- 7. Nuevas RPCs centralizadas para `public.pagos` (coordinación de etapa)
--    Reemplazan todas las escrituras directas en `coordinacion-pagos.ts`
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.campa_registrar_pago_coordinador(
  p_inscripto_id UUID,
  p_etapa_esperada TEXT,
  p_monto BIGINT,
  p_coordinador TEXT,
  p_es_efectivo BOOLEAN DEFAULT FALSE,
  p_recibido_por TEXT DEFAULT NULL,
  p_comprobante_url TEXT DEFAULT NULL,
  p_observaciones TEXT DEFAULT NULL
)
RETURNS TABLE (
  ok BOOLEAN,
  error_code TEXT,
  pago_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_coordinador TEXT;
  v_etapa_esperada TEXT;
  v_ins RECORD;
  v_es_efectivo BOOLEAN := COALESCE(p_es_efectivo, FALSE);
  v_recibido_por TEXT;
  v_comp_url TEXT;
  v_obs TEXT;
  v_total_aprobado NUMERIC(12, 2);
  v_pago_id UUID;
BEGIN
  IF p_inscripto_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'INVALID_INSCRIPTO_ID'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  v_coordinador := pg_catalog.btrim(COALESCE(p_coordinador, ''));
  IF pg_catalog.length(v_coordinador) < 2 OR pg_catalog.length(v_coordinador) > 120 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_COORDINADOR'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  v_etapa_esperada := pg_catalog.btrim(COALESCE(p_etapa_esperada, ''));
  IF v_etapa_esperada !~ '^[1-7]$' THEN
    RETURN QUERY SELECT FALSE, 'INVALID_ETAPA'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  IF p_monto IS NULL OR p_monto <= 0 OR p_monto > 5000000 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_MONTO'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  v_recibido_por := CASE
    WHEN v_es_efectivo THEN COALESCE(NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_recibido_por, '')), 120), ''), v_coordinador)
    ELSE NULL
  END;
  v_comp_url := NULLIF(pg_catalog.btrim(COALESCE(p_comprobante_url, '')), '');
  v_obs := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_observaciones, '')), 500), '');

  -- R1: inscriptos FOR UPDATE
  SELECT i.id, i.etapa, i.estado_inscripcion, COALESCE(i.tarifa, 0)::NUMERIC(12, 2) AS tarifa
    INTO v_ins
  FROM public.inscriptos AS i
  WHERE i.id = p_inscripto_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'INSCRIPTO_NOT_FOUND'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  IF pg_catalog.left(pg_catalog.btrim(COALESCE(v_ins.etapa, '')), 1) <> v_etapa_esperada THEN
    RETURN QUERY SELECT FALSE, 'WRONG_ETAPA'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  IF COALESCE(v_ins.estado_inscripcion, 'ACTIVO') = 'BAJA' THEN
    RETURN QUERY SELECT FALSE, 'INSCRIPTO_BAJA'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  -- M-03: validar límite de tarifa bajo `inscriptos FOR UPDATE`
  IF v_ins.tarifa > 0 THEN
    SELECT COALESCE(pg_catalog.sum(pg.monto), 0)::NUMERIC(12, 2)
      INTO v_total_aprobado
    FROM public.pagos AS pg
    WHERE pg.inscripto_id = v_ins.id
      AND (pg.estado = 'APROBADO' OR pg.estado IS NULL);

    IF (v_total_aprobado + p_monto::NUMERIC(12, 2)) > v_ins.tarifa THEN
      RETURN QUERY SELECT FALSE, 'EXCEEDS_CAMPAMENTO_DEBT'::TEXT, NULL::UUID;
      RETURN;
    END IF;
  END IF;

  INSERT INTO public.pagos (
    inscripto_id,
    monto,
    comprobante_url,
    observaciones,
    registrado_por,
    estado,
    subido_por,
    verificado_por,
    verificado_at,
    es_efectivo,
    recibido_por
  ) VALUES (
    v_ins.id,
    p_monto,
    v_comp_url,
    v_obs,
    v_coordinador,
    'APROBADO',
    'COORDINADOR',
    v_coordinador,
    pg_catalog.clock_timestamp(),
    v_es_efectivo,
    v_recibido_por
  )
  RETURNING id INTO v_pago_id;

  RETURN QUERY SELECT TRUE, NULL::TEXT, v_pago_id;
END;
$$;

ALTER FUNCTION public.campa_registrar_pago_coordinador(UUID, TEXT, BIGINT, TEXT, BOOLEAN, TEXT, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_registrar_pago_coordinador(UUID, TEXT, BIGINT, TEXT, BOOLEAN, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.campa_registrar_pago_coordinador(UUID, TEXT, BIGINT, TEXT, BOOLEAN, TEXT, TEXT, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.campa_actualizar_pago_campamento(
  p_pago_id UUID,
  p_etapa_esperada TEXT,
  p_es_efectivo BOOLEAN,
  p_recibido_por TEXT DEFAULT NULL,
  p_observaciones TEXT DEFAULT NULL,
  p_actualizar_observaciones BOOLEAN DEFAULT FALSE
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
  v_etapa_esperada TEXT;
  v_inscripto_id UUID;
  v_ins RECORD;
  v_pago RECORD;
  v_es_efectivo BOOLEAN := COALESCE(p_es_efectivo, FALSE);
  v_recibido_por TEXT;
  v_obs TEXT;
BEGIN
  IF p_pago_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'PAGO_NOT_FOUND'::TEXT;
    RETURN;
  END IF;

  v_etapa_esperada := pg_catalog.btrim(COALESCE(p_etapa_esperada, ''));
  IF v_etapa_esperada !~ '^[1-7]$' THEN
    RETURN QUERY SELECT FALSE, 'INVALID_ETAPA'::TEXT;
    RETURN;
  END IF;

  IF v_es_efectivo THEN
    v_recibido_por := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_recibido_por, '')), 120), '');
    IF v_recibido_por IS NULL THEN
      RETURN QUERY SELECT FALSE, 'MISSING_RECIBIDO_POR'::TEXT;
      RETURN;
    END IF;
  ELSE
    v_recibido_por := NULL;
  END IF;

  v_obs := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_observaciones, '')), 500), '');

  -- Descubrimiento sin lock
  SELECT p.inscripto_id INTO v_inscripto_id FROM public.pagos AS p WHERE p.id = p_pago_id;
  IF NOT FOUND OR v_inscripto_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'PAGO_NOT_FOUND'::TEXT;
    RETURN;
  END IF;

  -- R1: inscriptos FOR UPDATE
  SELECT i.id, i.etapa, i.estado_inscripcion
    INTO v_ins
  FROM public.inscriptos AS i
  WHERE i.id = v_inscripto_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'INSCRIPTO_NOT_FOUND'::TEXT;
    RETURN;
  END IF;

  IF pg_catalog.left(pg_catalog.btrim(COALESCE(v_ins.etapa, '')), 1) <> v_etapa_esperada THEN
    RETURN QUERY SELECT FALSE, 'WRONG_ETAPA'::TEXT;
    RETURN;
  END IF;

  IF COALESCE(v_ins.estado_inscripcion, 'ACTIVO') = 'BAJA' THEN
    RETURN QUERY SELECT FALSE, 'INSCRIPTO_BAJA'::TEXT;
    RETURN;
  END IF;

  -- R4: pagos FOR UPDATE + revalidaciones
  SELECT p.id, p.inscripto_id, COALESCE(p.estado, 'APROBADO') AS estado
    INTO v_pago
  FROM public.pagos AS p
  WHERE p.id = p_pago_id
  FOR UPDATE;

  IF NOT FOUND OR v_pago.inscripto_id <> v_inscripto_id THEN
    RETURN QUERY SELECT FALSE, 'PAGO_NOT_FOUND'::TEXT;
    RETURN;
  END IF;

  IF v_pago.estado = 'REVERTIDO' THEN
    RETURN QUERY SELECT FALSE, 'PAGO_REVERTIDO'::TEXT;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.solicitudes_pago_saldo AS s
    WHERE s.pago_saldo_id = v_pago.id
       OR s.pago_complemento_id = v_pago.id
  ) THEN
    RETURN QUERY SELECT FALSE, 'PAGO_LINKED_TO_SALDO_SOLICITUD'::TEXT;
    RETURN;
  END IF;

  UPDATE public.pagos
  SET
    es_efectivo = v_es_efectivo,
    recibido_por = v_recibido_por,
    observaciones = CASE WHEN COALESCE(p_actualizar_observaciones, FALSE) THEN v_obs ELSE observaciones END
  WHERE id = v_pago.id
    AND inscripto_id = v_inscripto_id;

  RETURN QUERY SELECT TRUE, NULL::TEXT;
END;
$$;

ALTER FUNCTION public.campa_actualizar_pago_campamento(UUID, TEXT, BOOLEAN, TEXT, TEXT, BOOLEAN) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_actualizar_pago_campamento(UUID, TEXT, BOOLEAN, TEXT, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.campa_actualizar_pago_campamento(UUID, TEXT, BOOLEAN, TEXT, TEXT, BOOLEAN) TO service_role;

CREATE OR REPLACE FUNCTION public.campa_observar_pago_campamento(
  p_pago_id UUID,
  p_etapa_esperada TEXT,
  p_coordinador TEXT,
  p_motivo TEXT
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
  v_etapa_esperada TEXT;
  v_coordinador TEXT;
  v_motivo TEXT;
  v_inscripto_id UUID;
  v_ins RECORD;
  v_pago RECORD;
BEGIN
  IF p_pago_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'PAGO_NOT_FOUND'::TEXT;
    RETURN;
  END IF;

  v_coordinador := pg_catalog.btrim(COALESCE(p_coordinador, ''));
  IF pg_catalog.length(v_coordinador) < 2 OR pg_catalog.length(v_coordinador) > 120 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_COORDINADOR'::TEXT;
    RETURN;
  END IF;

  v_etapa_esperada := pg_catalog.btrim(COALESCE(p_etapa_esperada, ''));
  IF v_etapa_esperada !~ '^[1-7]$' THEN
    RETURN QUERY SELECT FALSE, 'INVALID_ETAPA'::TEXT;
    RETURN;
  END IF;

  v_motivo := COALESCE(
    NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_motivo, '')), 300), ''),
    'Pago observado o rechazado por coordinación.'
  );

  -- Descubrimiento sin lock
  SELECT p.inscripto_id INTO v_inscripto_id FROM public.pagos AS p WHERE p.id = p_pago_id;
  IF NOT FOUND OR v_inscripto_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'PAGO_NOT_FOUND'::TEXT;
    RETURN;
  END IF;

  -- R1: inscriptos FOR UPDATE
  SELECT i.id, i.etapa, i.estado_inscripcion
    INTO v_ins
  FROM public.inscriptos AS i
  WHERE i.id = v_inscripto_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'INSCRIPTO_NOT_FOUND'::TEXT;
    RETURN;
  END IF;

  IF pg_catalog.left(pg_catalog.btrim(COALESCE(v_ins.etapa, '')), 1) <> v_etapa_esperada THEN
    RETURN QUERY SELECT FALSE, 'WRONG_ETAPA'::TEXT;
    RETURN;
  END IF;

  IF COALESCE(v_ins.estado_inscripcion, 'ACTIVO') = 'BAJA' THEN
    RETURN QUERY SELECT FALSE, 'INSCRIPTO_BAJA'::TEXT;
    RETURN;
  END IF;

  -- R4: pagos FOR UPDATE + exigir estado PENDIENTE y sin vínculo a saldo
  SELECT p.id, p.inscripto_id, COALESCE(p.estado, 'APROBADO') AS estado
    INTO v_pago
  FROM public.pagos AS p
  WHERE p.id = p_pago_id
  FOR UPDATE;

  IF NOT FOUND OR v_pago.inscripto_id <> v_inscripto_id THEN
    RETURN QUERY SELECT FALSE, 'PAGO_NOT_FOUND'::TEXT;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.solicitudes_pago_saldo AS s
    WHERE s.pago_saldo_id = v_pago.id
       OR s.pago_complemento_id = v_pago.id
  ) THEN
    RETURN QUERY SELECT FALSE, 'PAGO_LINKED_TO_SALDO_SOLICITUD'::TEXT;
    RETURN;
  END IF;

  IF v_pago.estado <> 'PENDIENTE' THEN
    RETURN QUERY SELECT FALSE, 'INVALID_PAGO_STATE'::TEXT;
    RETURN;
  END IF;

  UPDATE public.pagos
  SET
    estado = 'RECHAZADO',
    motivo_rechazo = v_motivo,
    verificado_por = v_coordinador,
    verificado_at = pg_catalog.clock_timestamp()
  WHERE id = v_pago.id
    AND inscripto_id = v_inscripto_id
    AND estado = 'PENDIENTE';

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'INVALID_PAGO_STATE'::TEXT;
    RETURN;
  END IF;

  RETURN QUERY SELECT TRUE, NULL::TEXT;
END;
$$;

ALTER FUNCTION public.campa_observar_pago_campamento(UUID, TEXT, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_observar_pago_campamento(UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.campa_observar_pago_campamento(UUID, TEXT, TEXT, TEXT) TO service_role;

-- ------------------------------------------------------------------------------
-- 8. RPC 1: public.campa_crear_solicitud_pago_saldo
--    Orden estricto: R0b (advisory sol_idem) -> discovery sin lock ->
--    R1 (inscriptos FOR SHARE) -> R3 (personas FOR UPDATE) -> INSERT nueva fila.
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
  v_lock_key BIGINT;
  v_comp_url TEXT;
  v_comp_sha TEXT;
  v_recibido_por TEXT;
  v_telefono TEXT;
  v_obs TEXT;
  v_inscripto_id UUID;
  v_ins RECORD;
  v_persona_id UUID;
  v_persona_dni TEXT;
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

  -- R0b: serializar concurrencia sobre la misma `idempotency_key` ANTES de R1/R3
  v_lock_key := pg_catalog.hashtextextended('sol_idem:' || v_idem, 20261210);
  PERFORM pg_catalog.pg_advisory_xact_lock(v_lock_key);

  -- Descubrimiento sin lock
  SELECT i.id
    INTO v_inscripto_id
  FROM public.inscriptos AS i
  WHERE i.dni = v_dni;

  IF NOT FOUND OR v_inscripto_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'INSCRIPTO_NOT_FOUND'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  -- R1: bloquear inscripto FOR SHARE y revalidar DNI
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
  WHERE i.id = v_inscripto_id
  FOR SHARE;

  IF NOT FOUND OR pg_catalog.regexp_replace(COALESCE(v_ins.dni, ''), '[^0-9]', '', 'g') <> v_dni THEN
    RETURN QUERY SELECT FALSE, 'INSCRIPTO_NOT_FOUND'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT;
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

  -- R3: serializar por identidad canónica
  SELECT p.dni
    INTO v_persona_dni
  FROM public.personas AS p
  WHERE p.id = v_persona_id
  FOR UPDATE;

  IF NOT FOUND OR v_persona_dni <> v_dni THEN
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

  -- Verificación de idempotencia serializada por R0b + R3 (incluye chequeo de payload)
  SELECT s.id, s.inscripto_id, s.deuda_snapshot, s.monto_saldo, s.monto_complemento
    INTO v_existing
  FROM public.solicitudes_pago_saldo AS s
  WHERE s.idempotency_key = v_idem;

  IF FOUND THEN
    IF v_existing.inscripto_id <> v_ins.id THEN
      RETURN QUERY SELECT FALSE, 'IDEMPOTENCY_KEY_CONFLICT'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT;
      RETURN;
    END IF;
    IF v_existing.monto_saldo <> p_monto_saldo OR v_existing.monto_complemento <> p_monto_complemento THEN
      RETURN QUERY SELECT FALSE, 'IDEMPOTENCY_KEY_PAYLOAD_MISMATCH'::TEXT, FALSE, NULL::UUID, v_existing.deuda_snapshot, v_saldo_disponible_solicitar;
      RETURN;
    END IF;
    RETURN QUERY SELECT TRUE, NULL::TEXT, TRUE, v_existing.id, v_existing.deuda_snapshot, v_saldo_disponible_solicitar;
    RETURN;
  END IF;

  IF COALESCE(v_ins.estado_inscripcion, 'ACTIVO') = 'BAJA' THEN
    RETURN QUERY SELECT FALSE, 'INSCRIPTO_DADO_DE_BAJA'::TEXT, FALSE, NULL::UUID, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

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
  RETURNING id INTO v_inserted_id;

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
-- 9. RPC 2: public.campa_aprobar_solicitud_pago_saldo
--    Orden estricto: discovery sin lock -> R1 (inscriptos FOR UPDATE) ->
--    R2 (solicitudes FOR UPDATE) -> R3 (personas FOR UPDATE) ->
--    R4 (INSERT pagos) -> R5 (campa_registrar_movimiento_saldo) -> UPDATE solicitud.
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
  v_inscripto_id UUID;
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

  -- Descubrimiento sin lock
  SELECT s.inscripto_id
    INTO v_inscripto_id
  FROM public.solicitudes_pago_saldo AS s
  WHERE s.id = p_solicitud_id;

  IF NOT FOUND OR v_inscripto_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'SOLICITUD_NOT_FOUND'::TEXT, p_solicitud_id, NULL::UUID, NULL::UUID, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  -- R1: bloquear inscripto FOR UPDATE (serializa contra bajas, pagos tradicionales y carga manual)
  SELECT i.id, i.dni, i.destino, i.etapa, i.tarifa, i.estado_inscripcion, i.persona_id
    INTO v_ins
  FROM public.inscriptos AS i
  WHERE i.id = v_inscripto_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'INSCRIPTO_NOT_FOUND'::TEXT, p_solicitud_id, NULL::UUID, NULL::UUID, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  -- R2: bloquear solicitud FOR UPDATE y revalidar pertenencia + estado
  SELECT *
    INTO v_sol
  FROM public.solicitudes_pago_saldo AS s
  WHERE s.id = p_solicitud_id
  FOR UPDATE;

  IF NOT FOUND OR v_sol.inscripto_id <> v_ins.id THEN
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

  -- R3: bloquear persona FOR UPDATE
  PERFORM 1
  FROM public.personas AS p
  WHERE p.id = v_sol.persona_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'PERSONA_NOT_FOUND'::TEXT, v_sol.id, NULL::UUID, NULL::UUID, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  -- Revalidar saldo disponible real en `public.saldos_movimientos`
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

  -- Revalidar deuda real del campamento en `public.pagos`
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

  -- R4: registrar pago(s) APROBADO en `public.pagos` (antes de R5 para respetar R1->R2->R3->R4->R5)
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

  -- R5: registrar débito en `public.saldos_movimientos` mediante la RPC canónica
  --     (si falla, RAISE EXCEPTION revierte también los INSERT en `public.pagos`)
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

  -- Marcar solicitud como APROBADA (fila ya bloqueada en R2)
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
-- 10. RPC 3: public.campa_rechazar_solicitud_pago_saldo
--     Orden estricto: discovery sin lock -> R1 (inscriptos FOR SHARE) ->
--     R2 (solicitudes FOR UPDATE) -> UPDATE.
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
  v_inscripto_id UUID;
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

  -- Descubrimiento sin lock
  SELECT s.inscripto_id
    INTO v_inscripto_id
  FROM public.solicitudes_pago_saldo AS s
  WHERE s.id = p_solicitud_id;

  IF NOT FOUND OR v_inscripto_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'SOLICITUD_NOT_FOUND'::TEXT, p_solicitud_id;
    RETURN;
  END IF;

  -- R1: inscriptos FOR SHARE
  PERFORM 1
  FROM public.inscriptos AS i
  WHERE i.id = v_inscripto_id
  FOR SHARE;

  -- R2: solicitudes FOR UPDATE + revalidación
  SELECT *
    INTO v_sol
  FROM public.solicitudes_pago_saldo AS s
  WHERE s.id = p_solicitud_id
  FOR UPDATE;

  IF NOT FOUND OR v_sol.inscripto_id <> v_inscripto_id THEN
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
-- 11. RPC 4: public.campa_revertir_solicitud_pago_saldo
--     Orden estricto: discovery sin lock -> R1 (inscriptos FOR UPDATE) ->
--     R2 (solicitudes FOR UPDATE) -> chequeos A-02 (BAJA / devoluciones) ->
--     R3 (personas FOR UPDATE) -> R4 (pagos ORDER BY id ASC FOR UPDATE) ->
--     R5 (capacidades en `campa_internal.tx_capabilities` + reversión saldo +
--         UPDATE pagos consumiendo capacidades + verificación 0 remanentes).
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
  v_inscripto_id UUID;
  v_ins RECORD;
  v_sol public.solicitudes_pago_saldo%ROWTYPE;
  v_expected_pagos INTEGER;
  v_locked_pagos INTEGER;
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

  -- Descubrimiento sin lock
  SELECT s.inscripto_id
    INTO v_inscripto_id
  FROM public.solicitudes_pago_saldo AS s
  WHERE s.id = p_solicitud_id;

  IF NOT FOUND OR v_inscripto_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'SOLICITUD_NOT_FOUND'::TEXT, p_solicitud_id, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  -- R1: inscriptos FOR UPDATE (serializa con `campa_dar_de_baja_inscripto`)
  SELECT i.id, i.estado_inscripcion
    INTO v_ins
  FROM public.inscriptos AS i
  WHERE i.id = v_inscripto_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'INSCRIPTO_NOT_FOUND'::TEXT, p_solicitud_id, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  -- R2: solicitudes FOR UPDATE + revalidaciones
  SELECT *
    INTO v_sol
  FROM public.solicitudes_pago_saldo AS s
  WHERE s.id = p_solicitud_id
  FOR UPDATE;

  IF NOT FOUND OR v_sol.inscripto_id <> v_ins.id THEN
    RETURN QUERY SELECT FALSE, 'SOLICITUD_NOT_FOUND'::TEXT, p_solicitud_id, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  IF v_sol.estado = 'REVERTIDA' THEN
    RETURN QUERY SELECT FALSE, 'ALREADY_REVERSED'::TEXT, v_sol.id, v_sol.reversion_movimiento_id, 0::BIGINT;
    RETURN;
  END IF;

  IF v_sol.estado <> 'APROBADA' OR v_sol.saldo_movimiento_id IS NULL OR v_sol.pago_saldo_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'INVALID_STATE'::TEXT, v_sol.id, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  -- A-02: impedir doble devolución si el inscripto ya fue dado de baja o posee devolución
  IF COALESCE(v_ins.estado_inscripcion, 'ACTIVO') = 'BAJA' THEN
    RETURN QUERY SELECT FALSE, 'INSCRIPTO_DADO_DE_BAJA'::TEXT, v_sol.id, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.devoluciones AS d
    WHERE d.inscripto_id = v_sol.inscripto_id
  ) THEN
    RETURN QUERY SELECT FALSE, 'DEVOLUCION_EXISTENTE'::TEXT, v_sol.id, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  -- R3: personas FOR UPDATE (antes de R4)
  PERFORM 1
  FROM public.personas AS p
  WHERE p.id = v_sol.persona_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'PERSONA_NOT_FOUND'::TEXT, v_sol.id, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  -- R4: bloquear pagos vinculados en orden determinista `id ASC` y revalidar estado APROBADO
  v_expected_pagos := CASE WHEN v_sol.pago_complemento_id IS NOT NULL THEN 2 ELSE 1 END;

  SELECT pg_catalog.count(*)::INTEGER
    INTO v_locked_pagos
  FROM (
    SELECT pg.id
    FROM public.pagos AS pg
    WHERE (pg.id = v_sol.pago_saldo_id
           OR (v_sol.pago_complemento_id IS NOT NULL AND pg.id = v_sol.pago_complemento_id))
      AND pg.inscripto_id = v_sol.inscripto_id
      AND COALESCE(pg.estado, 'APROBADO') = 'APROBADO'
    ORDER BY pg.id ASC
    FOR UPDATE
  ) AS locked_rows;

  IF v_locked_pagos <> v_expected_pagos THEN
    RETURN QUERY SELECT FALSE, 'PAGOS_STATE_INCONSISTENT'::TEXT, v_sol.id, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  -- R5: acuñar capacidades de un solo uso vinculadas a (txid, pid, solicitud_id, target_id)
  INSERT INTO campa_internal.tx_capabilities (txid, backend_pid, action, solicitud_id, target_id)
  VALUES (
    pg_catalog.txid_current(),
    pg_catalog.pg_backend_pid(),
    'REVERT_SOLICITUD_SALDO',
    v_sol.id,
    v_sol.saldo_movimiento_id
  );

  INSERT INTO campa_internal.tx_capabilities (txid, backend_pid, action, solicitud_id, target_id)
  VALUES (
    pg_catalog.txid_current(),
    pg_catalog.pg_backend_pid(),
    'REVERT_SOLICITUD_PAGO',
    v_sol.id,
    v_sol.pago_saldo_id
  );

  IF v_sol.pago_complemento_id IS NOT NULL THEN
    INSERT INTO campa_internal.tx_capabilities (txid, backend_pid, action, solicitud_id, target_id)
    VALUES (
      pg_catalog.txid_current(),
      pg_catalog.pg_backend_pid(),
      'REVERT_SOLICITUD_PAGO',
      v_sol.id,
      v_sol.pago_complemento_id
    );
  END IF;

  -- 1. Crear movimiento compensatorio CREDITO (consume capacidad `REVERT_SOLICITUD_SALDO`)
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

  -- 2. Marcar pagos asociados como REVERTIDO (trigger consume cada capacidad `REVERT_SOLICITUD_PAGO`)
  UPDATE public.pagos
  SET
    estado = 'REVERTIDO',
    motivo_rechazo = pg_catalog.left('Reversión de pago con saldo: ' || v_motivo, 300),
    verificado_por = v_responsable,
    verificado_at = now()
  WHERE id = v_sol.pago_saldo_id
     OR (v_sol.pago_complemento_id IS NOT NULL AND id = v_sol.pago_complemento_id);

  -- 3. Asegurar consumo completo de todas las capacidades acuñadas en esta transacción
  IF EXISTS (
    SELECT 1
    FROM campa_internal.tx_capabilities AS c
    WHERE c.txid = pg_catalog.txid_current()
      AND c.backend_pid = pg_catalog.pg_backend_pid()
      AND c.solicitud_id = v_sol.id
  ) THEN
    RAISE EXCEPTION 'TX_CAPABILITY_NOT_CONSUMED' USING ERRCODE = 'P0001';
  END IF;

  -- 4. Actualizar la solicitud a REVERTIDA (fila ya bloqueada en R2)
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
