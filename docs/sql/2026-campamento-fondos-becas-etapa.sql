-- ==============================================================================
-- MIGRACIÓN 10: FONDO DE DONACIONES / BECAS POR ETAPA (LEDGER COLECTIVO)
-- Proyecto Supabase destino: camrevoc-campa (Módulo Campamentos)
--
-- ESTADO: PENDIENTE DE EJECUCIÓN MANUAL EN SUPABASE PRODUCTION (camrevoc-campa).
-- Script forward idempotente (ejecutable 2x) — NO altera Migraciones 1 a 9b.
-- NO modifica ni interactúa con `public.saldos_movimientos` (saldos individuales).
-- ==============================================================================
--
-- Jerarquía global de bloqueos (DAG estricto, extensión de M9 sin inversiones):
--   R0  : advisory locks (idemp / sol_idem / fondo_idem)
--   R1  : public.inscriptos (ORDER BY id ASC FOR UPDATE)
--   R2  : public.solicitudes_pago_saldo (ORDER BY id ASC FOR UPDATE)
--   R3a : public.personas (ORDER BY id ASC FOR UPDATE)
--   R3b : public.fondos_etapa (ORDER BY etapa ASC FOR UPDATE)  [disjunto de R3a]
--   R4  : public.pagos (ORDER BY id ASC FOR UPDATE) | public.devoluciones
--   R5  : public.saldos_movimientos | public.fondos_etapa_movimientos
--         | campa_internal.tx_capabilities
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 0. Guard de prerrequisitos (exige Migraciones 1 a 9b ya aplicadas)
-- ------------------------------------------------------------------------------
DO $$
BEGIN
  IF pg_catalog.to_regclass('public.inscriptos') IS NULL THEN
    RAISE EXCEPTION 'MIGRACION_10_PREREQUISITE_MISSING: falta public.inscriptos.'
      USING ERRCODE = '55000';
  END IF;

  IF pg_catalog.to_regclass('public.pagos') IS NULL THEN
    RAISE EXCEPTION 'MIGRACION_10_PREREQUISITE_MISSING: falta public.pagos.'
      USING ERRCODE = '55000';
  END IF;

  IF pg_catalog.to_regclass('public.devoluciones') IS NULL THEN
    RAISE EXCEPTION 'MIGRACION_10_PREREQUISITE_MISSING: falta public.devoluciones (M4).'
      USING ERRCODE = '55000';
  END IF;

  IF pg_catalog.to_regclass('public.solicitudes_pago_saldo') IS NULL THEN
    RAISE EXCEPTION 'MIGRACION_10_PREREQUISITE_MISSING: falta public.solicitudes_pago_saldo (M9).'
      USING ERRCODE = '55000';
  END IF;

  IF pg_catalog.to_regclass('campa_internal.tx_capabilities') IS NULL THEN
    RAISE EXCEPTION 'MIGRACION_10_PREREQUISITE_MISSING: falta campa_internal.tx_capabilities (M9).'
      USING ERRCODE = '55000';
  END IF;

  IF pg_catalog.to_regprocedure('public.campa_aprobar_pago_campamento(uuid,text,text,boolean,text,text)') IS NULL THEN
    RAISE EXCEPTION 'MIGRACION_10_PREREQUISITE_MISSING: falta public.campa_aprobar_pago_campamento (M9).'
      USING ERRCODE = '55000';
  END IF;

  IF pg_catalog.to_regprocedure('public.campa_dar_de_baja_inscripto(uuid,text,text,text,text)') IS NULL THEN
    RAISE EXCEPTION 'MIGRACION_10_PREREQUISITE_MISSING: falta public.campa_dar_de_baja_inscripto (M9).'
      USING ERRCODE = '55000';
  END IF;
END;
$$;

-- ------------------------------------------------------------------------------
-- 1. Catálogo / ancla de bloqueo `public.fondos_etapa` (7 etapas)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.fondos_etapa (
  etapa TEXT PRIMARY KEY CHECK (etapa ~ '^[1-7]$'),
  nombre_etapa TEXT NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(nombre_etapa)) BETWEEN 3 AND 40),
  destino TEXT NOT NULL CHECK (destino IN ('Junín', 'Regina')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.fondos_etapa IS
  'Catálogo canónico y ancla de serialización (FOR UPDATE) de los fondos colectivos de donaciones/becas por etapa (1 a 7).';

INSERT INTO public.fondos_etapa (etapa, nombre_etapa, destino)
VALUES
  ('1', '1ra Etapa', 'Junín'),
  ('2', '2da Etapa', 'Junín'),
  ('3', '3ra Etapa', 'Junín'),
  ('4', '4ta Etapa', 'Regina'),
  ('5', '5ta Etapa', 'Regina'),
  ('6', '6ta Etapa', 'Junín'),
  ('7', '7ma Etapa', 'Junín')
ON CONFLICT (etapa) DO NOTHING;

ALTER TABLE public.fondos_etapa OWNER TO postgres;
ALTER TABLE public.fondos_etapa ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fondos_etapa FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.fondos_etapa FROM PUBLIC;
REVOKE ALL ON TABLE public.fondos_etapa FROM anon;
REVOKE ALL ON TABLE public.fondos_etapa FROM authenticated;
REVOKE ALL ON TABLE public.fondos_etapa FROM service_role;
GRANT SELECT ON TABLE public.fondos_etapa TO service_role;

CREATE OR REPLACE FUNCTION public.campa_prevent_delete_fondos_etapa()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'FONDOS_ETAPA_NO_DELETE: no se permite eliminar etapas del catálogo de fondos.'
    USING ERRCODE = '42501';
END;
$$;

ALTER FUNCTION public.campa_prevent_delete_fondos_etapa() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_prevent_delete_fondos_etapa() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_fondos_etapa_no_delete ON public.fondos_etapa;
CREATE TRIGGER trg_fondos_etapa_no_delete
  BEFORE DELETE ON public.fondos_etapa
  FOR EACH ROW
  EXECUTE FUNCTION public.campa_prevent_delete_fondos_etapa();

-- ------------------------------------------------------------------------------
-- 2. Libro mayor colectivo inmutable `public.fondos_etapa_movimientos`
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.fondos_etapa_movimientos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  etapa TEXT NOT NULL REFERENCES public.fondos_etapa(etapa) ON DELETE RESTRICT,
  tipo TEXT NOT NULL CHECK (tipo IN ('INGRESO', 'EGRESO')),
  categoria TEXT NOT NULL CHECK (
    categoria IN (
      'DONACION_MANUAL',
      'EXCEDENTE_PAGO',
      'ASIGNACION_BECA',
      'REVERSION_BECA',
      'REINTEGRO_BAJA',
      'TRANSFERENCIA_ENTRADA',
      'TRANSFERENCIA_SALIDA'
    )
  ),
  monto BIGINT NOT NULL CHECK (monto > 0 AND monto <= 100000000),
  concepto TEXT NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(concepto)) BETWEEN 2 AND 240),
  responsable TEXT NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(responsable)) BETWEEN 2 AND 120),
  donante_privado TEXT NULL CHECK (
    donante_privado IS NULL OR pg_catalog.length(pg_catalog.btrim(donante_privado)) BETWEEN 1 AND 160
  ),
  nota_interna TEXT NULL CHECK (
    nota_interna IS NULL OR pg_catalog.length(pg_catalog.btrim(nota_interna)) <= 500
  ),
  comprobante_url TEXT NULL CHECK (
    comprobante_url IS NULL OR pg_catalog.length(pg_catalog.btrim(comprobante_url)) BETWEEN 1 AND 512
  ),
  comprobante_sha256 TEXT NULL CHECK (
    comprobante_sha256 IS NULL OR comprobante_sha256 ~ '^[0-9a-f]{64}$'
  ),
  inscripto_id UUID NULL REFERENCES public.inscriptos(id) ON DELETE RESTRICT,
  pago_origen_id UUID NULL REFERENCES public.pagos(id) ON DELETE RESTRICT,
  etapa_contraparte TEXT NULL REFERENCES public.fondos_etapa(etapa) ON DELETE RESTRICT,
  transferencia_grupo_id UUID NULL,
  reversion_de_id UUID NULL REFERENCES public.fondos_etapa_movimientos(id) ON DELETE RESTRICT,
  idempotency_key TEXT NOT NULL UNIQUE CHECK (
    pg_catalog.length(pg_catalog.btrim(idempotency_key)) BETWEEN 8 AND 160
  ),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT fondos_mov_tipo_categoria_check CHECK (
    (
      tipo = 'INGRESO'
      AND categoria IN (
        'DONACION_MANUAL',
        'EXCEDENTE_PAGO',
        'REVERSION_BECA',
        'REINTEGRO_BAJA',
        'TRANSFERENCIA_ENTRADA'
      )
    )
    OR (
      tipo = 'EGRESO'
      AND categoria IN ('ASIGNACION_BECA', 'TRANSFERENCIA_SALIDA')
    )
  ),
  CONSTRAINT fondos_mov_excedente_check CHECK (
    categoria <> 'EXCEDENTE_PAGO'
    OR (
      pago_origen_id IS NOT NULL
      AND inscripto_id IS NOT NULL
      AND comprobante_url IS NULL
      AND comprobante_sha256 IS NULL
      AND reversion_de_id IS NULL
    )
  ),
  CONSTRAINT fondos_mov_asignacion_beca_check CHECK (
    categoria <> 'ASIGNACION_BECA'
    OR (
      inscripto_id IS NOT NULL
      AND reversion_de_id IS NULL
      AND pago_origen_id IS NULL
      AND comprobante_url IS NULL
    )
  ),
  CONSTRAINT fondos_mov_reversion_check CHECK (
    categoria NOT IN ('REVERSION_BECA', 'REINTEGRO_BAJA')
    OR (
      reversion_de_id IS NOT NULL
      AND inscripto_id IS NOT NULL
      AND comprobante_url IS NULL
    )
  ),
  CONSTRAINT fondos_mov_transferencia_check CHECK (
    categoria NOT IN ('TRANSFERENCIA_ENTRADA', 'TRANSFERENCIA_SALIDA')
    OR (
      etapa_contraparte IS NOT NULL
      AND etapa_contraparte <> etapa
      AND transferencia_grupo_id IS NOT NULL
      AND inscripto_id IS NULL
      AND pago_origen_id IS NULL
      AND reversion_de_id IS NULL
      AND comprobante_url IS NULL
    )
  )
);

CREATE INDEX IF NOT EXISTS idx_fondos_mov_etapa_fecha
  ON public.fondos_etapa_movimientos (etapa, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_fondos_mov_inscripto_fecha
  ON public.fondos_etapa_movimientos (inscripto_id, created_at DESC)
  WHERE inscripto_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_fondos_mov_reversion_unica
  ON public.fondos_etapa_movimientos (reversion_de_id)
  WHERE reversion_de_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_fondos_mov_pago_origen_unica
  ON public.fondos_etapa_movimientos (pago_origen_id)
  WHERE pago_origen_id IS NOT NULL AND categoria = 'EXCEDENTE_PAGO';

CREATE INDEX IF NOT EXISTS idx_fondos_mov_transferencia_grupo
  ON public.fondos_etapa_movimientos (transferencia_grupo_id)
  WHERE transferencia_grupo_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_fondos_mov_comp_sha256
  ON public.fondos_etapa_movimientos (comprobante_sha256)
  WHERE comprobante_sha256 IS NOT NULL;

COMMENT ON TABLE public.fondos_etapa_movimientos IS
  'Libro mayor colectivo inmutable (append-only) de donaciones y becas por etapa. Saldo disponible = SUM(INGRESO) - SUM(EGRESO). Separado de public.saldos_movimientos.';

ALTER TABLE public.fondos_etapa_movimientos OWNER TO postgres;
ALTER TABLE public.fondos_etapa_movimientos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fondos_etapa_movimientos FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.fondos_etapa_movimientos FROM PUBLIC;
REVOKE ALL ON TABLE public.fondos_etapa_movimientos FROM anon;
REVOKE ALL ON TABLE public.fondos_etapa_movimientos FROM authenticated;
REVOKE ALL ON TABLE public.fondos_etapa_movimientos FROM service_role;
GRANT SELECT ON TABLE public.fondos_etapa_movimientos TO service_role;

CREATE OR REPLACE FUNCTION public.campa_prevent_mutate_fondos_etapa_movimientos()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'FONDOS_ETAPA_MOVIMIENTOS_IMMUTABLE: el libro mayor de fondos de etapa es append-only; no se permite UPDATE ni DELETE.'
    USING ERRCODE = '42501';
END;
$$;

ALTER FUNCTION public.campa_prevent_mutate_fondos_etapa_movimientos() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_prevent_mutate_fondos_etapa_movimientos() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_fondos_etapa_movimientos_immutable ON public.fondos_etapa_movimientos;
CREATE TRIGGER trg_fondos_etapa_movimientos_immutable
  BEFORE UPDATE OR DELETE ON public.fondos_etapa_movimientos
  FOR EACH ROW
  EXECUTE FUNCTION public.campa_prevent_mutate_fondos_etapa_movimientos();

-- ------------------------------------------------------------------------------
-- 3. Columnas retrocompatibles en `public.pagos` para becas de fondo de etapa
--    (conserva intacto M9b: `service_role` posee únicamente `SELECT`)
-- ------------------------------------------------------------------------------
ALTER TABLE public.pagos
  ADD COLUMN IF NOT EXISTS origen_tipo TEXT NOT NULL DEFAULT 'REGULAR',
  ADD COLUMN IF NOT EXISTS fondo_beca_movimiento_id UUID NULL
    REFERENCES public.fondos_etapa_movimientos(id) ON DELETE RESTRICT;

ALTER TABLE public.pagos
  DROP CONSTRAINT IF EXISTS pagos_origen_tipo_check;

ALTER TABLE public.pagos
  ADD CONSTRAINT pagos_origen_tipo_check CHECK (
    origen_tipo IN ('REGULAR', 'BECA_FONDO_ETAPA')
  );

ALTER TABLE public.pagos
  DROP CONSTRAINT IF EXISTS pagos_beca_consistencia_check;

ALTER TABLE public.pagos
  ADD CONSTRAINT pagos_beca_consistencia_check CHECK (
    (
      origen_tipo = 'BECA_FONDO_ETAPA'
      AND fondo_beca_movimiento_id IS NOT NULL
      AND es_efectivo = FALSE
      AND comprobante_url IS NULL
    )
    OR (
      origen_tipo = 'REGULAR'
      AND fondo_beca_movimiento_id IS NULL
    )
  );

CREATE UNIQUE INDEX IF NOT EXISTS idx_pagos_fondo_beca_mov_unique
  ON public.pagos (fondo_beca_movimiento_id)
  WHERE fondo_beca_movimiento_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pagos_inscripto_becas_activas
  ON public.pagos (inscripto_id)
  WHERE origen_tipo = 'BECA_FONDO_ETAPA' AND estado = 'APROBADO';

REVOKE INSERT, UPDATE, DELETE ON TABLE public.pagos FROM service_role;
GRANT SELECT ON TABLE public.pagos TO service_role;

-- ------------------------------------------------------------------------------
-- 4. Extender `campa_internal.tx_capabilities` con acciones de M10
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
    WHERE nsp.nspname = 'campa_internal'
      AND rel.relname = 'tx_capabilities'
      AND con.contype = 'c'
      AND (
        con.conname = 'tx_capabilities_action_solicitud_check'
        OR pg_catalog.pg_get_constraintdef(con.oid) ~* '\yaction\y'
      )
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE campa_internal.tx_capabilities DROP CONSTRAINT IF EXISTS %I', v_con.conname);
  END LOOP;

  ALTER TABLE campa_internal.tx_capabilities
    ADD CONSTRAINT tx_capabilities_action_check CHECK (
      action IN (
        'REVERT_SOLICITUD_PAGO',
        'REVERT_SOLICITUD_SALDO',
        'APPROVE_PAGO',
        'INSERT_BECA_PAGO',
        'REVERT_BECA_PAGO',
        'APPROVE_PAGO_CON_EXCEDENTE',
        'DERIVAR_PAGO_A_FONDO'
      )
    );

  ALTER TABLE campa_internal.tx_capabilities
    ADD CONSTRAINT tx_capabilities_action_solicitud_check CHECK (
      (
        action IN ('REVERT_SOLICITUD_PAGO', 'REVERT_SOLICITUD_SALDO')
        AND solicitud_id IS NOT NULL
      )
      OR (
        action IN (
          'APPROVE_PAGO',
          'INSERT_BECA_PAGO',
          'REVERT_BECA_PAGO',
          'APPROVE_PAGO_CON_EXCEDENTE',
          'DERIVAR_PAGO_A_FONDO'
        )
        AND solicitud_id IS NULL
      )
    );
END;
$$;

-- ------------------------------------------------------------------------------
-- 5. Actualizar triggers `guard_pagos_insert` y `guard_pagos_update` (M9 + M10)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION campa_internal.guard_pagos_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_estado_nuevo TEXT;
  v_origen_nuevo TEXT;
  v_ins RECORD;
  v_total_aprobado NUMERIC(12, 2);
  v_cap_id UUID := NULL;
BEGIN
  v_estado_nuevo := COALESCE(NEW.estado, 'APROBADO');
  v_origen_nuevo := COALESCE(NEW.origen_tipo, 'REGULAR');

  IF v_estado_nuevo = 'REVERTIDO' THEN
    RAISE EXCEPTION 'PAGO_INSERT_REVERTIDO_FORBIDDEN: no se permite insertar un pago en estado REVERTIDO.'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.monto IS NULL OR NEW.monto <= 0 THEN
    RAISE EXCEPTION 'INVALID_PAGO_MONTO: el monto del pago debe ser positivo.'
      USING ERRCODE = '22023';
  END IF;

  IF v_origen_nuevo = 'BECA_FONDO_ETAPA' OR NEW.fondo_beca_movimiento_id IS NOT NULL THEN
    IF v_origen_nuevo <> 'BECA_FONDO_ETAPA'
       OR NEW.fondo_beca_movimiento_id IS NULL
       OR v_estado_nuevo <> 'APROBADO'
       OR COALESCE(NEW.es_efectivo, FALSE) IS TRUE
       OR NEW.comprobante_url IS NOT NULL THEN
      RAISE EXCEPTION 'PAGO_BECA_INVALID_PAYLOAD: un pago de beca debe ser APROBADO, sin efectivo ni comprobante y vinculado a un movimiento de fondo.'
        USING ERRCODE = '42501';
    END IF;

    DELETE FROM campa_internal.tx_capabilities AS c
    WHERE c.txid = pg_catalog.txid_current()
      AND c.backend_pid = pg_catalog.pg_backend_pid()
      AND c.action = 'INSERT_BECA_PAGO'
      AND c.solicitud_id IS NULL
      AND c.target_id = NEW.fondo_beca_movimiento_id
    RETURNING c.id INTO v_cap_id;

    IF v_cap_id IS NULL THEN
      RAISE EXCEPTION 'PAGO_BECA_CAPABILITY_REQUIRED: las becas solo pueden insertarse mediante campa_asignar_becas_etapa.'
        USING ERRCODE = '42501';
    END IF;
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
  v_old_origen TEXT := COALESCE(OLD.origen_tipo, 'REGULAR');
  v_new_origen TEXT := COALESCE(NEW.origen_tipo, 'REGULAR');
  v_linked_sol_id UUID := NULL;
  v_cap_id UUID := NULL;
BEGIN
  IF NEW.inscripto_id IS DISTINCT FROM OLD.inscripto_id THEN
    RAISE EXCEPTION 'PAGO_IMMUTABLE_AMOUNT_OR_INSCRIPTO: no se permite modificar inscripto_id en public.pagos.'
      USING ERRCODE = '42501';
  END IF;

  IF v_new_origen IS DISTINCT FROM v_old_origen
     OR NEW.fondo_beca_movimiento_id IS DISTINCT FROM OLD.fondo_beca_movimiento_id THEN
    RAISE EXCEPTION 'PAGO_IMMUTABLE_ORIGIN: no se permite modificar origen_tipo ni fondo_beca_movimiento_id en public.pagos.'
      USING ERRCODE = '42501';
  END IF;

  IF v_old_estado = 'REVERTIDO' THEN
    RAISE EXCEPTION 'PAGO_REVERTIDO_INMUTABLE: un pago en estado REVERTIDO es inmutable y no puede modificarse.'
      USING ERRCODE = '42501';
  END IF;

  -- Rama 0: pagos originados en Beca / Fondo de etapa (solo transición APROBADO -> REVERTIDO con capacidad)
  IF v_old_origen = 'BECA_FONDO_ETAPA' OR OLD.fondo_beca_movimiento_id IS NOT NULL THEN
    IF NEW.monto IS DISTINCT FROM OLD.monto
       OR v_old_estado <> 'APROBADO'
       OR v_new_estado <> 'REVERTIDO' THEN
      RAISE EXCEPTION 'PAGO_BECA_TRANSITION_FORBIDDEN: un pago de beca solo puede transicionar de APROBADO a REVERTIDO mediante reversión de beca o baja administrativa.'
        USING ERRCODE = '42501';
    END IF;

    DELETE FROM campa_internal.tx_capabilities AS c
    WHERE c.txid = pg_catalog.txid_current()
      AND c.backend_pid = pg_catalog.pg_backend_pid()
      AND c.action = 'REVERT_BECA_PAGO'
      AND c.solicitud_id IS NULL
      AND c.target_id = OLD.id
    RETURNING c.id INTO v_cap_id;

    IF v_cap_id IS NULL THEN
      RAISE EXCEPTION 'PAGO_BECA_CAPABILITY_REQUIRED: falta capacidad transaccional válida para revertir este pago de beca.'
        USING ERRCODE = '42501';
    END IF;

    RETURN NEW;
  END IF;

  SELECT s.id
    INTO v_linked_sol_id
  FROM public.solicitudes_pago_saldo AS s
  WHERE s.pago_saldo_id = OLD.id
     OR s.pago_complemento_id = OLD.id
  LIMIT 1;

  -- Rama 0b: modificación de monto únicamente permitida al bajar un pago PENDIENTE/RECHAZADO -> APROBADO con desglose de excedente
  IF NEW.monto IS DISTINCT FROM OLD.monto THEN
    IF v_linked_sol_id IS NOT NULL
       OR v_old_estado NOT IN ('PENDIENTE', 'RECHAZADO')
       OR v_new_estado <> 'APROBADO'
       OR NEW.monto IS NULL
       OR NEW.monto <= 0
       OR NEW.monto >= OLD.monto THEN
      RAISE EXCEPTION 'PAGO_IMMUTABLE_AMOUNT_OR_INSCRIPTO: no se permite modificar monto en public.pagos.'
        USING ERRCODE = '42501';
    END IF;

    DELETE FROM campa_internal.tx_capabilities AS c
    WHERE c.txid = pg_catalog.txid_current()
      AND c.backend_pid = pg_catalog.pg_backend_pid()
      AND c.action = 'APPROVE_PAGO_CON_EXCEDENTE'
      AND c.solicitud_id IS NULL
      AND c.target_id = OLD.id
    RETURNING c.id INTO v_cap_id;

    IF v_cap_id IS NULL THEN
      RAISE EXCEPTION 'PAGO_EXCEDENTE_CAPABILITY_REQUIRED: el desglose de excedente debe ejecutarse exclusivamente mediante campa_aprobar_pago_con_excedente_fondo.'
        USING ERRCODE = '42501';
    END IF;

    RETURN NEW;
  END IF;

  -- Rama 1: pago vinculado a una solicitud de saldo o transición hacia REVERTIDO
  IF v_linked_sol_id IS NOT NULL OR v_new_estado = 'REVERTIDO' THEN
    -- Sub-rama 1b (M10): derivación íntegra (100% excedente cuando deuda = 0) desde PENDIENTE/RECHAZADO -> REVERTIDO
    IF v_linked_sol_id IS NULL
       AND v_old_estado IN ('PENDIENTE', 'RECHAZADO')
       AND v_new_estado = 'REVERTIDO' THEN
      DELETE FROM campa_internal.tx_capabilities AS c
      WHERE c.txid = pg_catalog.txid_current()
        AND c.backend_pid = pg_catalog.pg_backend_pid()
        AND c.action = 'DERIVAR_PAGO_A_FONDO'
        AND c.solicitud_id IS NULL
        AND c.target_id = OLD.id
      RETURNING c.id INTO v_cap_id;

      IF v_cap_id IS NULL THEN
        RAISE EXCEPTION 'PAGO_DERIVAR_FONDO_CAPABILITY_REQUIRED: falta capacidad transaccional válida para derivar este pago al fondo de etapa.'
          USING ERRCODE = '42501';
      END IF;

      RETURN NEW;
    END IF;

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

-- ------------------------------------------------------------------------------
-- 6. RPC 1 (M10): public.campa_registrar_ingreso_fondo_etapa
--    Orden: R0e (advisory fondo_idem) -> R3b (fondos_etapa FOR UPDATE) -> R5
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.campa_registrar_ingreso_fondo_etapa(
  p_etapa TEXT,
  p_monto BIGINT,
  p_concepto TEXT,
  p_responsable TEXT,
  p_idempotency_key TEXT,
  p_donante_privado TEXT DEFAULT NULL,
  p_nota_interna TEXT DEFAULT NULL,
  p_comprobante_url TEXT DEFAULT NULL,
  p_comprobante_sha256 TEXT DEFAULT NULL,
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
  v_etapa TEXT;
  v_concepto TEXT;
  v_responsable TEXT;
  v_idem TEXT;
  v_donante TEXT;
  v_nota TEXT;
  v_comp_url TEXT;
  v_comp_sha TEXT;
  v_lock_key BIGINT;
  v_existing RECORD;
  v_inserted_id UUID;
  v_saldo_actual BIGINT;
BEGIN
  v_etapa := pg_catalog.btrim(COALESCE(p_etapa, ''));
  IF v_etapa !~ '^[1-7]$' THEN
    RETURN QUERY SELECT FALSE, 'INVALID_ETAPA'::TEXT, FALSE, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  IF p_monto IS NULL OR p_monto <= 0 OR p_monto > 100000000 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_MONTO'::TEXT, FALSE, NULL::UUID, 0::BIGINT;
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

  v_donante := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_donante_privado, '')), 160), '');
  v_nota := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_nota_interna, '')), 500), '');
  v_comp_url := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_comprobante_url, '')), 512), '');
  v_comp_sha := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_comprobante_sha256, ''))), '');

  IF v_comp_sha IS NOT NULL AND v_comp_sha !~ '^[0-9a-f]{64}$' THEN
    RETURN QUERY SELECT FALSE, 'INVALID_COMPROBANTE_SHA256'::TEXT, FALSE, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  -- R0e: serializar concurrencia por clave de idempotencia
  v_lock_key := pg_catalog.hashtextextended('fondo_idem:' || v_idem, 20261217);
  PERFORM pg_catalog.pg_advisory_xact_lock(v_lock_key);

  -- R3b: bloquear catálogo de etapa FOR UPDATE
  PERFORM 1
  FROM public.fondos_etapa AS fe
  WHERE fe.etapa = v_etapa
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'ETAPA_NOT_FOUND'::TEXT, FALSE, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  SELECT m.id, m.etapa, m.monto, m.categoria
    INTO v_existing
  FROM public.fondos_etapa_movimientos AS m
  WHERE m.idempotency_key = v_idem;

  IF FOUND THEN
    IF v_existing.etapa <> v_etapa OR v_existing.monto <> p_monto OR v_existing.categoria <> 'DONACION_MANUAL' THEN
      RETURN QUERY SELECT FALSE, 'IDEMPOTENCY_KEY_CONFLICT'::TEXT, FALSE, NULL::UUID, 0::BIGINT;
      RETURN;
    END IF;

    SELECT COALESCE(
      pg_catalog.sum(CASE WHEN m.tipo = 'INGRESO' THEN m.monto ELSE -m.monto END),
      0
    )::BIGINT
      INTO v_saldo_actual
    FROM public.fondos_etapa_movimientos AS m
    WHERE m.etapa = v_etapa;

    RETURN QUERY SELECT TRUE, NULL::TEXT, TRUE, v_existing.id, v_saldo_actual;
    RETURN;
  END IF;

  INSERT INTO public.fondos_etapa_movimientos (
    etapa,
    tipo,
    categoria,
    monto,
    concepto,
    responsable,
    donante_privado,
    nota_interna,
    comprobante_url,
    comprobante_sha256,
    idempotency_key,
    metadata
  ) VALUES (
    v_etapa,
    'INGRESO',
    'DONACION_MANUAL',
    p_monto,
    v_concepto,
    v_responsable,
    v_donante,
    v_nota,
    v_comp_url,
    v_comp_sha,
    v_idem,
    COALESCE(p_metadata, '{}'::jsonb)
  )
  RETURNING id INTO v_inserted_id;

  SELECT COALESCE(
    pg_catalog.sum(CASE WHEN m.tipo = 'INGRESO' THEN m.monto ELSE -m.monto END),
    0
  )::BIGINT
    INTO v_saldo_actual
  FROM public.fondos_etapa_movimientos AS m
  WHERE m.etapa = v_etapa;

  RETURN QUERY SELECT TRUE, NULL::TEXT, FALSE, v_inserted_id, v_saldo_actual;
END;
$$;

ALTER FUNCTION public.campa_registrar_ingreso_fondo_etapa(
  TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB
) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_registrar_ingreso_fondo_etapa(
  TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.campa_registrar_ingreso_fondo_etapa(
  TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB
) TO service_role;

-- ------------------------------------------------------------------------------
-- 7. RPC 2 (M10): public.campa_aprobar_pago_con_excedente_fondo
--    Orden: discovery sin lock -> R1 (inscriptos FOR UPDATE) ->
--    R3b (fondos_etapa FOR UPDATE) -> R4 (pagos FOR UPDATE) ->
--    R5 (tx_capabilities + INSERT fondos_etapa_movimientos) -> UPDATE pagos.
--    Privacidad: `public.pagos.observaciones` recibe solo texto neutro.
--    Comprobante: `fondos_etapa_movimientos.comprobante_url = NULL` (usa `pago_origen_id`).
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.campa_aprobar_pago_con_excedente_fondo(
  p_pago_id UUID,
  p_responsable TEXT,
  p_donante_privado TEXT DEFAULT NULL,
  p_nota_interna TEXT DEFAULT NULL,
  p_es_efectivo BOOLEAN DEFAULT NULL,
  p_recibido_por TEXT DEFAULT NULL,
  p_observaciones_pago TEXT DEFAULT NULL
)
RETURNS TABLE (
  ok BOOLEAN,
  error_code TEXT,
  pago_id UUID,
  movimiento_fondo_id UUID,
  monto_aplicado_campamento BIGINT,
  monto_excedente_fondo BIGINT,
  nuevo_saldo_fondo BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_responsable TEXT;
  v_donante TEXT;
  v_nota TEXT;
  v_recibido_por TEXT;
  v_obs_pago TEXT;
  v_obs_neutro TEXT;
  v_inscripto_id UUID;
  v_ins RECORD;
  v_etapa_num TEXT;
  v_pago RECORD;
  v_total_aprobado BIGINT;
  v_deuda_actual BIGINT;
  v_monto_aplicado BIGINT;
  v_monto_excedente BIGINT;
  v_mov_id UUID;
  v_nuevo_saldo BIGINT;
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
BEGIN
  IF p_pago_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'PAGO_NOT_FOUND'::TEXT, NULL::UUID, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  v_responsable := pg_catalog.btrim(COALESCE(p_responsable, ''));
  IF pg_catalog.length(v_responsable) < 2 OR pg_catalog.length(v_responsable) > 120 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_RESPONSABLE'::TEXT, p_pago_id, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  v_donante := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_donante_privado, '')), 160), '');
  v_nota := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_nota_interna, '')), 500), '');
  v_obs_pago := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_observaciones_pago, '')), 300), '');

  IF p_es_efectivo IS TRUE THEN
    v_recibido_por := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_recibido_por, '')), 120), '');
    IF v_recibido_por IS NULL THEN
      RETURN QUERY SELECT FALSE, 'MISSING_RECIBIDO_POR'::TEXT, p_pago_id, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT;
      RETURN;
    END IF;
  ELSE
    v_recibido_por := NULL;
  END IF;

  -- Descubrimiento sin lock
  SELECT p.inscripto_id
    INTO v_inscripto_id
  FROM public.pagos AS p
  WHERE p.id = p_pago_id;

  IF NOT FOUND OR v_inscripto_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'PAGO_NOT_FOUND'::TEXT, p_pago_id, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  -- R1: bloquear inscripto FOR UPDATE
  SELECT i.id, i.etapa, i.tarifa, i.estado_inscripcion
    INTO v_ins
  FROM public.inscriptos AS i
  WHERE i.id = v_inscripto_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'INSCRIPTO_NOT_FOUND'::TEXT, p_pago_id, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  IF COALESCE(v_ins.estado_inscripcion, 'ACTIVO') = 'BAJA' THEN
    RETURN QUERY SELECT FALSE, 'INSCRIPTO_BAJA'::TEXT, p_pago_id, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  v_etapa_num := pg_catalog.left(pg_catalog.btrim(COALESCE(v_ins.etapa, '')), 1);
  IF v_etapa_num !~ '^[1-7]$' THEN
    RETURN QUERY SELECT FALSE, 'INVALID_ETAPA'::TEXT, p_pago_id, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  -- R3b: bloquear fondo de la etapa del inscripto FOR UPDATE
  PERFORM 1
  FROM public.fondos_etapa AS fe
  WHERE fe.etapa = v_etapa_num
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'ETAPA_NOT_FOUND'::TEXT, p_pago_id, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  -- R4: bloquear fila del pago FOR UPDATE
  SELECT
    p.id,
    p.inscripto_id,
    p.monto::BIGINT AS monto,
    COALESCE(p.estado, 'APROBADO') AS estado,
    COALESCE(p.origen_tipo, 'REGULAR') AS origen_tipo,
    p.observaciones
  INTO v_pago
  FROM public.pagos AS p
  WHERE p.id = p_pago_id
  FOR UPDATE;

  IF NOT FOUND OR v_pago.inscripto_id <> v_ins.id THEN
    RETURN QUERY SELECT FALSE, 'PAGO_NOT_FOUND'::TEXT, p_pago_id, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  IF v_pago.origen_tipo = 'BECA_FONDO_ETAPA' THEN
    RETURN QUERY SELECT FALSE, 'PAGO_LINKED_TO_BECA_FONDO'::TEXT, v_pago.id, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.solicitudes_pago_saldo AS s
    WHERE s.pago_saldo_id = v_pago.id
       OR s.pago_complemento_id = v_pago.id
  ) THEN
    RETURN QUERY SELECT FALSE, 'PAGO_LINKED_TO_SALDO_SOLICITUD'::TEXT, v_pago.id, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  IF v_pago.estado = 'APROBADO' THEN
    RETURN QUERY SELECT FALSE, 'ALREADY_APPROVED'::TEXT, v_pago.id, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  IF v_pago.estado = 'REVERTIDO' THEN
    RETURN QUERY SELECT FALSE, 'PAGO_REVERTIDO'::TEXT, v_pago.id, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  IF v_pago.estado NOT IN ('PENDIENTE', 'RECHAZADO') THEN
    RETURN QUERY SELECT FALSE, 'INVALID_PAGO_STATE'::TEXT, v_pago.id, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.fondos_etapa_movimientos AS m
    WHERE m.pago_origen_id = v_pago.id
      AND m.categoria = 'EXCEDENTE_PAGO'
  ) THEN
    RETURN QUERY SELECT FALSE, 'EXCEDENTE_ALREADY_PROCESSED'::TEXT, v_pago.id, NULL::UUID, 0::BIGINT, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  -- Calcular deuda real vigente del campamento
  SELECT COALESCE(pg_catalog.sum(pg.monto), 0)::BIGINT
    INTO v_total_aprobado
  FROM public.pagos AS pg
  WHERE pg.inscripto_id = v_ins.id
    AND pg.id <> v_pago.id
    AND (pg.estado = 'APROBADO' OR pg.estado IS NULL);

  v_deuda_actual := GREATEST(0::BIGINT, COALESCE(v_ins.tarifa, 0)::BIGINT - v_total_aprobado);

  IF v_pago.monto <= v_deuda_actual THEN
    RETURN QUERY SELECT FALSE, 'NO_EXCEDENTE'::TEXT, v_pago.id, NULL::UUID, v_pago.monto, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  v_monto_aplicado := v_deuda_actual;
  v_monto_excedente := v_pago.monto - v_deuda_actual;

  -- R5: registrar ingreso del excedente en el fondo de la etapa (`comprobante_url = NULL`, usa `pago_origen_id`)
  INSERT INTO public.fondos_etapa_movimientos (
    etapa,
    tipo,
    categoria,
    monto,
    concepto,
    responsable,
    donante_privado,
    nota_interna,
    comprobante_url,
    comprobante_sha256,
    inscripto_id,
    pago_origen_id,
    idempotency_key,
    metadata
  ) VALUES (
    v_etapa_num,
    'INGRESO',
    'EXCEDENTE_PAGO',
    v_monto_excedente,
    CASE
      WHEN v_monto_aplicado > 0 THEN 'Excedente de pago derivado al fondo de etapa'
      ELSE 'Aporte íntegro derivado al fondo de etapa (cuota ya cubierta)'
    END,
    v_responsable,
    v_donante,
    v_nota,
    NULL,
    NULL,
    v_ins.id,
    v_pago.id,
    'excedente-pago:' || v_pago.id::TEXT,
    pg_catalog.jsonb_build_object(
      'pago_original_monto', v_pago.monto,
      'monto_aplicado_campamento', v_monto_aplicado,
      'monto_excedente_fondo', v_monto_excedente
    )
  )
  RETURNING id INTO v_mov_id;

  IF v_monto_aplicado > 0 THEN
    -- Caso 1: aplica hasta deuda_actual y envía el excedente al fondo
    -- Texto estrictamente neutro en `public.pagos.observaciones` (jamás `donante_privado` ni `nota_interna`)
    v_obs_neutro := '[Desglosado por Tesorería: excedente derivado al fondo de etapa]';
    IF v_obs_pago IS NOT NULL THEN
      v_obs_neutro := pg_catalog.left(v_obs_neutro || ' · ' || v_obs_pago, 500);
    ELSIF v_pago.observaciones IS NOT NULL AND pg_catalog.length(pg_catalog.btrim(v_pago.observaciones)) > 0 THEN
      v_obs_neutro := pg_catalog.left(pg_catalog.btrim(v_pago.observaciones) || ' · ' || v_obs_neutro, 500);
    END IF;

    INSERT INTO campa_internal.tx_capabilities (txid, backend_pid, action, solicitud_id, target_id)
    VALUES (
      pg_catalog.txid_current(),
      pg_catalog.pg_backend_pid(),
      'APPROVE_PAGO_CON_EXCEDENTE',
      NULL,
      v_pago.id
    );

    UPDATE public.pagos
    SET
      monto = v_monto_aplicado,
      estado = 'APROBADO',
      verificado_por = v_responsable,
      verificado_at = v_now,
      motivo_rechazo = NULL,
      es_efectivo = COALESCE(p_es_efectivo, es_efectivo),
      recibido_por = CASE
        WHEN p_es_efectivo IS NULL THEN recibido_por
        WHEN p_es_efectivo IS TRUE THEN v_recibido_por
        ELSE NULL
      END,
      observaciones = v_obs_neutro
    WHERE id = v_pago.id
      AND inscripto_id = v_ins.id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'PAGO_EXCEDENTE_UPDATE_FAILED' USING ERRCODE = 'P0001';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM campa_internal.tx_capabilities AS c
      WHERE c.txid = pg_catalog.txid_current()
        AND c.backend_pid = pg_catalog.pg_backend_pid()
        AND c.action = 'APPROVE_PAGO_CON_EXCEDENTE'
        AND c.target_id = v_pago.id
    ) THEN
      RAISE EXCEPTION 'TX_CAPABILITY_NOT_CONSUMED' USING ERRCODE = 'P0001';
    END IF;
  ELSE
    -- Caso 2: deuda_actual = 0 -> 100% derivado al fondo; pago marcado REVERTIDO con texto neutro
    INSERT INTO campa_internal.tx_capabilities (txid, backend_pid, action, solicitud_id, target_id)
    VALUES (
      pg_catalog.txid_current(),
      pg_catalog.pg_backend_pid(),
      'DERIVAR_PAGO_A_FONDO',
      NULL,
      v_pago.id
    );

    UPDATE public.pagos
    SET
      estado = 'REVERTIDO',
      motivo_rechazo = 'Derivado íntegramente al fondo de etapa (cuota del campamento ya cubierta)',
      verificado_por = v_responsable,
      verificado_at = v_now
    WHERE id = v_pago.id
      AND inscripto_id = v_ins.id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'PAGO_DERIVAR_UPDATE_FAILED' USING ERRCODE = 'P0001';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM campa_internal.tx_capabilities AS c
      WHERE c.txid = pg_catalog.txid_current()
        AND c.backend_pid = pg_catalog.pg_backend_pid()
        AND c.action = 'DERIVAR_PAGO_A_FONDO'
        AND c.target_id = v_pago.id
    ) THEN
      RAISE EXCEPTION 'TX_CAPABILITY_NOT_CONSUMED' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  SELECT COALESCE(
    pg_catalog.sum(CASE WHEN m.tipo = 'INGRESO' THEN m.monto ELSE -m.monto END),
    0
  )::BIGINT
    INTO v_nuevo_saldo
  FROM public.fondos_etapa_movimientos AS m
  WHERE m.etapa = v_etapa_num;

  RETURN QUERY SELECT
    TRUE,
    NULL::TEXT,
    v_pago.id,
    v_mov_id,
    v_monto_aplicado,
    v_monto_excedente,
    v_nuevo_saldo;
END;
$$;

ALTER FUNCTION public.campa_aprobar_pago_con_excedente_fondo(
  UUID, TEXT, TEXT, TEXT, BOOLEAN, TEXT, TEXT
) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_aprobar_pago_con_excedente_fondo(
  UUID, TEXT, TEXT, TEXT, BOOLEAN, TEXT, TEXT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.campa_aprobar_pago_con_excedente_fondo(
  UUID, TEXT, TEXT, TEXT, BOOLEAN, TEXT, TEXT
) TO service_role;

-- ------------------------------------------------------------------------------
-- 8. RPC 3 (M10): public.campa_asignar_becas_etapa (1 a 50 destinatarios)
--    Orden: R0e (advisory fondo_idem) -> R1 (inscriptos ORDER BY id ASC FOR UPDATE)
--    -> R3b (fondos_etapa FOR UPDATE) -> R5/R4 (INSERT movimiento + cap + pago).
--    Valida: ACTIVO, misma etapa, rol = CRVQUISTA, monto <= deuda_actual y
--    SUM(montos) <= saldo disponible del fondo de la etapa.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.campa_asignar_becas_etapa(
  p_etapa TEXT,
  p_asignaciones JSONB,
  p_responsable TEXT,
  p_idempotency_key TEXT,
  p_nota_interna TEXT DEFAULT NULL
)
RETURNS TABLE (
  ok BOOLEAN,
  error_code TEXT,
  already_existed BOOLEAN,
  asignados_count INTEGER,
  total_asignado BIGINT,
  nuevo_saldo_fondo BIGINT,
  resultados JSONB
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_etapa TEXT;
  v_responsable TEXT;
  v_idem TEXT;
  v_nota TEXT;
  v_lock_key BIGINT;
  v_count INTEGER;
  v_distinct_count INTEGER;
  v_total_solicitado BIGINT := 0;
  v_item RECORD;
  v_ins RECORD;
  v_total_aprobado BIGINT;
  v_deuda_actual BIGINT;
  v_saldo_fondo BIGINT;
  v_item_idem TEXT;
  v_existing RECORD;
  v_existing_matches INTEGER := 0;
  v_mov_id UUID;
  v_pago_id UUID;
  v_resultados JSONB := '[]'::jsonb;
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
BEGIN
  v_etapa := pg_catalog.btrim(COALESCE(p_etapa, ''));
  IF v_etapa !~ '^[1-7]$' THEN
    RETURN QUERY SELECT FALSE, 'INVALID_ETAPA'::TEXT, FALSE, 0, 0::BIGINT, 0::BIGINT, '[]'::jsonb;
    RETURN;
  END IF;

  v_responsable := pg_catalog.btrim(COALESCE(p_responsable, ''));
  IF pg_catalog.length(v_responsable) < 2 OR pg_catalog.length(v_responsable) > 120 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_RESPONSABLE'::TEXT, FALSE, 0, 0::BIGINT, 0::BIGINT, '[]'::jsonb;
    RETURN;
  END IF;

  v_idem := pg_catalog.btrim(COALESCE(p_idempotency_key, ''));
  IF pg_catalog.length(v_idem) < 8 OR pg_catalog.length(v_idem) > 110 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_IDEMPOTENCY_KEY'::TEXT, FALSE, 0, 0::BIGINT, 0::BIGINT, '[]'::jsonb;
    RETURN;
  END IF;

  v_nota := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_nota_interna, '')), 500), '');

  IF p_asignaciones IS NULL
     OR pg_catalog.jsonb_typeof(p_asignaciones) <> 'array'
     OR pg_catalog.jsonb_array_length(p_asignaciones) = 0 THEN
    RETURN QUERY SELECT FALSE, 'EMPTY_ASIGNACIONES'::TEXT, FALSE, 0, 0::BIGINT, 0::BIGINT, '[]'::jsonb;
    RETURN;
  END IF;

  v_count := pg_catalog.jsonb_array_length(p_asignaciones);
  IF v_count > 50 THEN
    RETURN QUERY SELECT FALSE, 'TOO_MANY_ASIGNACIONES'::TEXT, FALSE, 0, 0::BIGINT, 0::BIGINT, '[]'::jsonb;
    RETURN;
  END IF;

  -- Validar estructura, duplicados y montos antes de adquirir locks
  BEGIN
    SELECT
      pg_catalog.count(DISTINCT (elem ->> 'inscripto_id')::UUID)::INTEGER,
      COALESCE(pg_catalog.sum((elem ->> 'monto')::BIGINT), 0)::BIGINT
    INTO v_distinct_count, v_total_solicitado
    FROM pg_catalog.jsonb_array_elements(p_asignaciones) AS elem;
  EXCEPTION WHEN OTHERS THEN
    RETURN QUERY SELECT FALSE, 'INVALID_ASIGNACION_FORMAT'::TEXT, FALSE, 0, 0::BIGINT, 0::BIGINT, '[]'::jsonb;
    RETURN;
  END;

  IF v_distinct_count <> v_count THEN
    RETURN QUERY SELECT FALSE, 'DUPLICATE_INSCRIPTO_IN_BATCH'::TEXT, FALSE, 0, 0::BIGINT, 0::BIGINT, '[]'::jsonb;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.jsonb_array_elements(p_asignaciones) AS elem
    WHERE (elem ->> 'inscripto_id') IS NULL
       OR (elem ->> 'monto') IS NULL
       OR (elem ->> 'monto')::BIGINT <= 0
       OR (elem ->> 'monto')::BIGINT > 5000000
  ) THEN
    RETURN QUERY SELECT FALSE, 'INVALID_MONTO'::TEXT, FALSE, 0, 0::BIGINT, 0::BIGINT, '[]'::jsonb;
    RETURN;
  END IF;

  -- R0e: advisory lock por lote idempotente
  v_lock_key := pg_catalog.hashtextextended('fondo_idem:' || v_idem, 20261217);
  PERFORM pg_catalog.pg_advisory_xact_lock(v_lock_key);

  -- R1: bloquear TODOS los inscriptos del lote en orden determinista `id ASC FOR UPDATE`
  FOR v_item IN
    SELECT
      (elem ->> 'inscripto_id')::UUID AS inscripto_id,
      (elem ->> 'monto')::BIGINT AS monto
    FROM pg_catalog.jsonb_array_elements(p_asignaciones) AS elem
    ORDER BY (elem ->> 'inscripto_id')::UUID ASC
  LOOP
    SELECT
      i.id,
      i.etapa,
      i.rol,
      COALESCE(i.tarifa, 0)::BIGINT AS tarifa,
      COALESCE(i.estado_inscripcion, 'ACTIVO') AS estado_inscripcion
    INTO v_ins
    FROM public.inscriptos AS i
    WHERE i.id = v_item.inscripto_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RETURN QUERY SELECT FALSE, 'INSCRIPTO_NOT_FOUND'::TEXT, FALSE, 0, 0::BIGINT, 0::BIGINT, '[]'::jsonb;
      RETURN;
    END IF;

    -- Chequear idempotencia del ítem (si es reintento exacto del lote completo)
    v_item_idem := v_idem || ':' || v_item.inscripto_id::TEXT;
    SELECT m.id, m.etapa, m.inscripto_id, m.monto, m.categoria
      INTO v_existing
    FROM public.fondos_etapa_movimientos AS m
    WHERE m.idempotency_key = v_item_idem;

    IF FOUND THEN
      IF v_existing.etapa <> v_etapa
         OR v_existing.inscripto_id <> v_item.inscripto_id
         OR v_existing.monto <> v_item.monto
         OR v_existing.categoria <> 'ASIGNACION_BECA' THEN
        RETURN QUERY SELECT FALSE, 'IDEMPOTENCY_KEY_CONFLICT'::TEXT, FALSE, 0, 0::BIGINT, 0::BIGINT, '[]'::jsonb;
        RETURN;
      END IF;
      v_existing_matches := v_existing_matches + 1;
      CONTINUE;
    END IF;

    IF v_ins.estado_inscripcion = 'BAJA' THEN
      RETURN QUERY SELECT FALSE, 'INSCRIPTO_DADO_DE_BAJA'::TEXT, FALSE, 0, 0::BIGINT, 0::BIGINT, '[]'::jsonb;
      RETURN;
    END IF;

    IF pg_catalog.left(pg_catalog.btrim(COALESCE(v_ins.etapa, '')), 1) <> v_etapa THEN
      RETURN QUERY SELECT FALSE, 'WRONG_ETAPA'::TEXT, FALSE, 0, 0::BIGINT, 0::BIGINT, '[]'::jsonb;
      RETURN;
    END IF;

    IF pg_catalog.upper(pg_catalog.btrim(COALESCE(v_ins.rol, ''))) <> 'CRVQUISTA' THEN
      RETURN QUERY SELECT FALSE, 'DESTINATARIO_NO_CRVQUISTA'::TEXT, FALSE, 0, 0::BIGINT, 0::BIGINT, '[]'::jsonb;
      RETURN;
    END IF;

    SELECT COALESCE(pg_catalog.sum(pg.monto), 0)::BIGINT
      INTO v_total_aprobado
    FROM public.pagos AS pg
    WHERE pg.inscripto_id = v_ins.id
      AND (pg.estado = 'APROBADO' OR pg.estado IS NULL);

    v_deuda_actual := GREATEST(0::BIGINT, v_ins.tarifa - v_total_aprobado);

    IF v_deuda_actual <= 0 THEN
      RETURN QUERY SELECT FALSE, 'CAMPAMENTO_YA_PAGADO'::TEXT, FALSE, 0, 0::BIGINT, 0::BIGINT, '[]'::jsonb;
      RETURN;
    END IF;

    IF v_item.monto > v_deuda_actual THEN
      RETURN QUERY SELECT FALSE, 'EXCEEDS_CAMPAMENTO_DEBT'::TEXT, FALSE, 0, 0::BIGINT, 0::BIGINT, '[]'::jsonb;
      RETURN;
    END IF;
  END LOOP;

  -- R3b: bloquear catálogo del fondo de la etapa FOR UPDATE
  PERFORM 1
  FROM public.fondos_etapa AS fe
  WHERE fe.etapa = v_etapa
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'ETAPA_NOT_FOUND'::TEXT, FALSE, 0, 0::BIGINT, 0::BIGINT, '[]'::jsonb;
    RETURN;
  END IF;

  -- Si el lote entero ya existía con payload idéntico, responder idempotente
  IF v_existing_matches = v_count THEN
    SELECT COALESCE(
      pg_catalog.sum(CASE WHEN m.tipo = 'INGRESO' THEN m.monto ELSE -m.monto END),
      0
    )::BIGINT
      INTO v_saldo_fondo
    FROM public.fondos_etapa_movimientos AS m
    WHERE m.etapa = v_etapa;

    RETURN QUERY SELECT TRUE, NULL::TEXT, TRUE, v_count, v_total_solicitado, v_saldo_fondo, '[]'::jsonb;
    RETURN;
  ELSIF v_existing_matches > 0 THEN
    RETURN QUERY SELECT FALSE, 'IDEMPOTENCY_KEY_CONFLICT'::TEXT, FALSE, 0, 0::BIGINT, 0::BIGINT, '[]'::jsonb;
    RETURN;
  END IF;

  -- Revalidar saldo disponible real del fondo de etapa
  SELECT COALESCE(
    pg_catalog.sum(CASE WHEN m.tipo = 'INGRESO' THEN m.monto ELSE -m.monto END),
    0
  )::BIGINT
    INTO v_saldo_fondo
  FROM public.fondos_etapa_movimientos AS m
  WHERE m.etapa = v_etapa;

  IF v_total_solicitado > v_saldo_fondo THEN
    RETURN QUERY SELECT FALSE, 'INSUFFICIENT_FUND_BALANCE'::TEXT, FALSE, 0, 0::BIGINT, v_saldo_fondo, '[]'::jsonb;
    RETURN;
  END IF;

  -- R5 + R4: insertar movimiento EGRESO y pago BECA_FONDO_ETAPA por cada destinatario
  FOR v_item IN
    SELECT
      (elem ->> 'inscripto_id')::UUID AS inscripto_id,
      (elem ->> 'monto')::BIGINT AS monto
    FROM pg_catalog.jsonb_array_elements(p_asignaciones) AS elem
    ORDER BY (elem ->> 'inscripto_id')::UUID ASC
  LOOP
    v_item_idem := v_idem || ':' || v_item.inscripto_id::TEXT;

    INSERT INTO public.fondos_etapa_movimientos (
      etapa,
      tipo,
      categoria,
      monto,
      concepto,
      responsable,
      nota_interna,
      inscripto_id,
      idempotency_key,
      metadata
    ) VALUES (
      v_etapa,
      'EGRESO',
      'ASIGNACION_BECA',
      v_item.monto,
      'Asignación de beca desde fondo de etapa',
      v_responsable,
      v_nota,
      v_item.inscripto_id,
      v_item_idem,
      pg_catalog.jsonb_build_object('batch_idempotency_key', v_idem)
    )
    RETURNING id INTO v_mov_id;

    INSERT INTO campa_internal.tx_capabilities (txid, backend_pid, action, solicitud_id, target_id)
    VALUES (
      pg_catalog.txid_current(),
      pg_catalog.pg_backend_pid(),
      'INSERT_BECA_PAGO',
      NULL,
      v_mov_id
    );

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
      recibido_por,
      origen_tipo,
      fondo_beca_movimiento_id
    ) VALUES (
      v_item.inscripto_id,
      v_item.monto,
      NULL,
      '[Beca / Fondo de etapa]',
      v_responsable,
      'APROBADO',
      'COORDINADOR',
      NULL,
      v_responsable,
      v_now,
      FALSE,
      NULL,
      'BECA_FONDO_ETAPA',
      v_mov_id
    )
    RETURNING id INTO v_pago_id;

    IF EXISTS (
      SELECT 1
      FROM campa_internal.tx_capabilities AS c
      WHERE c.txid = pg_catalog.txid_current()
        AND c.backend_pid = pg_catalog.pg_backend_pid()
        AND c.action = 'INSERT_BECA_PAGO'
        AND c.target_id = v_mov_id
    ) THEN
      RAISE EXCEPTION 'TX_CAPABILITY_NOT_CONSUMED' USING ERRCODE = 'P0001';
    END IF;

    v_resultados := v_resultados || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'inscripto_id', v_item.inscripto_id,
        'monto', v_item.monto,
        'movimiento_id', v_mov_id,
        'pago_id', v_pago_id
      )
    );
  END LOOP;

  v_saldo_fondo := v_saldo_fondo - v_total_solicitado;

  RETURN QUERY SELECT
    TRUE,
    NULL::TEXT,
    FALSE,
    v_count,
    v_total_solicitado,
    v_saldo_fondo,
    v_resultados;
END;
$$;

ALTER FUNCTION public.campa_asignar_becas_etapa(
  TEXT, JSONB, TEXT, TEXT, TEXT
) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_asignar_becas_etapa(
  TEXT, JSONB, TEXT, TEXT, TEXT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.campa_asignar_becas_etapa(
  TEXT, JSONB, TEXT, TEXT, TEXT
) TO service_role;

-- ------------------------------------------------------------------------------
-- 9. RPC 4 (M10): public.campa_revertir_beca_etapa
--    Orden: discovery sin lock -> R1 (inscriptos FOR UPDATE) ->
--    R3b (fondos_etapa origen FOR UPDATE) -> R4 (pagos FOR UPDATE) ->
--    R5 (tx_capabilities + INSERT REVERSION_BECA en etapa origen + UPDATE pago).
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.campa_revertir_beca_etapa(
  p_movimiento_id UUID,
  p_motivo TEXT,
  p_responsable TEXT
)
RETURNS TABLE (
  ok BOOLEAN,
  error_code TEXT,
  reversion_movimiento_id UUID,
  pago_id UUID,
  nuevo_saldo_fondo BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_responsable TEXT;
  v_motivo TEXT;
  v_orig public.fondos_etapa_movimientos%ROWTYPE;
  v_ins RECORD;
  v_pago RECORD;
  v_rev_mov_id UUID;
  v_nuevo_saldo BIGINT;
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
BEGIN
  IF p_movimiento_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'MOVIMIENTO_NOT_FOUND'::TEXT, NULL::UUID, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  v_responsable := pg_catalog.btrim(COALESCE(p_responsable, ''));
  IF pg_catalog.length(v_responsable) < 2 OR pg_catalog.length(v_responsable) > 120 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_RESPONSABLE'::TEXT, NULL::UUID, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  v_motivo := pg_catalog.btrim(COALESCE(p_motivo, ''));
  IF pg_catalog.length(v_motivo) < 3 OR pg_catalog.length(v_motivo) > 180 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_MOTIVO'::TEXT, NULL::UUID, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  -- Descubrimiento sin lock
  SELECT *
    INTO v_orig
  FROM public.fondos_etapa_movimientos AS m
  WHERE m.id = p_movimiento_id;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'MOVIMIENTO_NOT_FOUND'::TEXT, NULL::UUID, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  IF v_orig.categoria <> 'ASIGNACION_BECA' OR v_orig.tipo <> 'EGRESO' OR v_orig.inscripto_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'NOT_A_BECA_ASSIGNMENT'::TEXT, NULL::UUID, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  -- R1: bloquear inscripto FOR UPDATE
  SELECT i.id, COALESCE(i.estado_inscripcion, 'ACTIVO') AS estado_inscripcion
    INTO v_ins
  FROM public.inscriptos AS i
  WHERE i.id = v_orig.inscripto_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'INSCRIPTO_NOT_FOUND'::TEXT, NULL::UUID, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  IF v_ins.estado_inscripcion = 'BAJA' THEN
    RETURN QUERY SELECT FALSE, 'INSCRIPTO_DADO_DE_BAJA'::TEXT, NULL::UUID, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  -- R3b: bloquear la etapa de origen del movimiento ASIGNACION_BECA original
  PERFORM 1
  FROM public.fondos_etapa AS fe
  WHERE fe.etapa = v_orig.etapa
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'ETAPA_NOT_FOUND'::TEXT, NULL::UUID, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.fondos_etapa_movimientos AS rev
    WHERE rev.reversion_de_id = v_orig.id
  ) THEN
    RETURN QUERY SELECT FALSE, 'ALREADY_REVERSED'::TEXT, NULL::UUID, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  -- R4: bloquear pago de beca vinculado FOR UPDATE
  SELECT p.id, p.inscripto_id, COALESCE(p.estado, 'APROBADO') AS estado, COALESCE(p.origen_tipo, 'REGULAR') AS origen_tipo
    INTO v_pago
  FROM public.pagos AS p
  WHERE p.fondo_beca_movimiento_id = v_orig.id
  FOR UPDATE;

  IF NOT FOUND OR v_pago.inscripto_id <> v_orig.inscripto_id OR v_pago.origen_tipo <> 'BECA_FONDO_ETAPA' THEN
    RETURN QUERY SELECT FALSE, 'PAGO_BECA_NOT_FOUND'::TEXT, NULL::UUID, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  IF v_pago.estado <> 'APROBADO' THEN
    RETURN QUERY SELECT FALSE, 'PAGO_STATE_INCONSISTENT'::TEXT, NULL::UUID, v_pago.id, 0::BIGINT;
    RETURN;
  END IF;

  -- R5: insertar movimiento compensatorio en la etapa de origen + capacidad + UPDATE pago
  INSERT INTO public.fondos_etapa_movimientos (
    etapa,
    tipo,
    categoria,
    monto,
    concepto,
    responsable,
    nota_interna,
    inscripto_id,
    reversion_de_id,
    idempotency_key,
    metadata
  ) VALUES (
    v_orig.etapa,
    'INGRESO',
    'REVERSION_BECA',
    v_orig.monto,
    pg_catalog.left('Reversión de beca: ' || v_motivo, 240),
    v_responsable,
    v_motivo,
    v_orig.inscripto_id,
    v_orig.id,
    'rev-beca:' || v_orig.id::TEXT,
    pg_catalog.jsonb_build_object(
      'pago_id', v_pago.id,
      'motivo', v_motivo
    )
  )
  RETURNING id INTO v_rev_mov_id;

  INSERT INTO campa_internal.tx_capabilities (txid, backend_pid, action, solicitud_id, target_id)
  VALUES (
    pg_catalog.txid_current(),
    pg_catalog.pg_backend_pid(),
    'REVERT_BECA_PAGO',
    NULL,
    v_pago.id
  );

  UPDATE public.pagos
  SET
    estado = 'REVERTIDO',
    motivo_rechazo = pg_catalog.left('Reversión de beca / fondo de etapa: ' || v_motivo, 300),
    verificado_por = v_responsable,
    verificado_at = v_now
  WHERE id = v_pago.id
    AND inscripto_id = v_orig.inscripto_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PAGO_BECA_REVERT_UPDATE_FAILED' USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM campa_internal.tx_capabilities AS c
    WHERE c.txid = pg_catalog.txid_current()
      AND c.backend_pid = pg_catalog.pg_backend_pid()
      AND c.action = 'REVERT_BECA_PAGO'
      AND c.target_id = v_pago.id
  ) THEN
    RAISE EXCEPTION 'TX_CAPABILITY_NOT_CONSUMED' USING ERRCODE = 'P0001';
  END IF;

  SELECT COALESCE(
    pg_catalog.sum(CASE WHEN m.tipo = 'INGRESO' THEN m.monto ELSE -m.monto END),
    0
  )::BIGINT
    INTO v_nuevo_saldo
  FROM public.fondos_etapa_movimientos AS m
  WHERE m.etapa = v_orig.etapa;

  RETURN QUERY SELECT TRUE, NULL::TEXT, v_rev_mov_id, v_pago.id, v_nuevo_saldo;
END;
$$;

ALTER FUNCTION public.campa_revertir_beca_etapa(UUID, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_revertir_beca_etapa(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.campa_revertir_beca_etapa(UUID, TEXT, TEXT) TO service_role;

-- ------------------------------------------------------------------------------
-- 10. RPC 5 (M10): public.campa_transferir_fondo_etapa
--     Orden: R0e (advisory) -> R3b (etapa IN (origen, destino) ORDER BY etapa ASC FOR UPDATE) -> R5
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.campa_transferir_fondo_etapa(
  p_etapa_origen TEXT,
  p_etapa_destino TEXT,
  p_monto BIGINT,
  p_concepto TEXT,
  p_responsable TEXT,
  p_idempotency_key TEXT,
  p_nota_interna TEXT DEFAULT NULL
)
RETURNS TABLE (
  ok BOOLEAN,
  error_code TEXT,
  already_existed BOOLEAN,
  transferencia_grupo_id UUID,
  movimiento_salida_id UUID,
  movimiento_entrada_id UUID,
  nuevo_saldo_origen BIGINT,
  nuevo_saldo_destino BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_origen TEXT;
  v_destino TEXT;
  v_concepto TEXT;
  v_responsable TEXT;
  v_idem TEXT;
  v_nota TEXT;
  v_lock_key BIGINT;
  v_locked_count INTEGER;
  v_existing_out RECORD;
  v_existing_in UUID;
  v_saldo_origen BIGINT;
  v_saldo_destino BIGINT;
  v_grupo_id UUID;
  v_mov_out_id UUID;
  v_mov_in_id UUID;
BEGIN
  v_origen := pg_catalog.btrim(COALESCE(p_etapa_origen, ''));
  v_destino := pg_catalog.btrim(COALESCE(p_etapa_destino, ''));
  IF v_origen !~ '^[1-7]$' OR v_destino !~ '^[1-7]$' THEN
    RETURN QUERY SELECT FALSE, 'INVALID_ETAPA'::TEXT, FALSE, NULL::UUID, NULL::UUID, NULL::UUID, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  IF v_origen = v_destino THEN
    RETURN QUERY SELECT FALSE, 'SAME_ETAPA'::TEXT, FALSE, NULL::UUID, NULL::UUID, NULL::UUID, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  IF p_monto IS NULL OR p_monto <= 0 OR p_monto > 100000000 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_MONTO'::TEXT, FALSE, NULL::UUID, NULL::UUID, NULL::UUID, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  v_concepto := pg_catalog.btrim(COALESCE(p_concepto, ''));
  IF pg_catalog.length(v_concepto) < 2 OR pg_catalog.length(v_concepto) > 240 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_CONCEPTO'::TEXT, FALSE, NULL::UUID, NULL::UUID, NULL::UUID, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  v_responsable := pg_catalog.btrim(COALESCE(p_responsable, ''));
  IF pg_catalog.length(v_responsable) < 2 OR pg_catalog.length(v_responsable) > 120 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_RESPONSABLE'::TEXT, FALSE, NULL::UUID, NULL::UUID, NULL::UUID, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  v_idem := pg_catalog.btrim(COALESCE(p_idempotency_key, ''));
  IF pg_catalog.length(v_idem) < 8 OR pg_catalog.length(v_idem) > 140 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_IDEMPOTENCY_KEY'::TEXT, FALSE, NULL::UUID, NULL::UUID, NULL::UUID, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  v_nota := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(p_nota_interna, '')), 500), '');

  -- R0e: advisory lock por idempotencia
  v_lock_key := pg_catalog.hashtextextended('fondo_idem:' || v_idem, 20261217);
  PERFORM pg_catalog.pg_advisory_xact_lock(v_lock_key);

  -- R3b: bloquear ambas etapas en orden determinista `etapa ASC FOR UPDATE` (0 deadlocks)
  SELECT pg_catalog.count(*)::INTEGER
    INTO v_locked_count
  FROM (
    SELECT fe.etapa
    FROM public.fondos_etapa AS fe
    WHERE fe.etapa IN (v_origen, v_destino)
    ORDER BY fe.etapa ASC
    FOR UPDATE
  ) AS locked_etapas;

  IF v_locked_count <> 2 THEN
    RETURN QUERY SELECT FALSE, 'ETAPA_NOT_FOUND'::TEXT, FALSE, NULL::UUID, NULL::UUID, NULL::UUID, 0::BIGINT, 0::BIGINT;
    RETURN;
  END IF;

  SELECT m.id, m.etapa, m.etapa_contraparte, m.monto, m.transferencia_grupo_id
    INTO v_existing_out
  FROM public.fondos_etapa_movimientos AS m
  WHERE m.idempotency_key = v_idem || ':out';

  IF FOUND THEN
    IF v_existing_out.etapa <> v_origen
       OR v_existing_out.etapa_contraparte <> v_destino
       OR v_existing_out.monto <> p_monto THEN
      RETURN QUERY SELECT FALSE, 'IDEMPOTENCY_KEY_CONFLICT'::TEXT, FALSE, NULL::UUID, NULL::UUID, NULL::UUID, 0::BIGINT, 0::BIGINT;
      RETURN;
    END IF;

    SELECT m.id INTO v_existing_in
    FROM public.fondos_etapa_movimientos AS m
    WHERE m.idempotency_key = v_idem || ':in';

    SELECT COALESCE(pg_catalog.sum(CASE WHEN m.tipo = 'INGRESO' THEN m.monto ELSE -m.monto END), 0)::BIGINT
      INTO v_saldo_origen
    FROM public.fondos_etapa_movimientos AS m WHERE m.etapa = v_origen;

    SELECT COALESCE(pg_catalog.sum(CASE WHEN m.tipo = 'INGRESO' THEN m.monto ELSE -m.monto END), 0)::BIGINT
      INTO v_saldo_destino
    FROM public.fondos_etapa_movimientos AS m WHERE m.etapa = v_destino;

    RETURN QUERY SELECT
      TRUE,
      NULL::TEXT,
      TRUE,
      v_existing_out.transferencia_grupo_id,
      v_existing_out.id,
      v_existing_in,
      v_saldo_origen,
      v_saldo_destino;
    RETURN;
  END IF;

  SELECT COALESCE(pg_catalog.sum(CASE WHEN m.tipo = 'INGRESO' THEN m.monto ELSE -m.monto END), 0)::BIGINT
    INTO v_saldo_origen
  FROM public.fondos_etapa_movimientos AS m
  WHERE m.etapa = v_origen;

  IF p_monto > v_saldo_origen THEN
    RETURN QUERY SELECT FALSE, 'INSUFFICIENT_FUND_BALANCE'::TEXT, FALSE, NULL::UUID, NULL::UUID, NULL::UUID, v_saldo_origen, 0::BIGINT;
    RETURN;
  END IF;

  v_grupo_id := gen_random_uuid();

  INSERT INTO public.fondos_etapa_movimientos (
    etapa,
    tipo,
    categoria,
    monto,
    concepto,
    responsable,
    nota_interna,
    etapa_contraparte,
    transferencia_grupo_id,
    idempotency_key
  ) VALUES (
    v_origen,
    'EGRESO',
    'TRANSFERENCIA_SALIDA',
    p_monto,
    v_concepto,
    v_responsable,
    v_nota,
    v_destino,
    v_grupo_id,
    v_idem || ':out'
  )
  RETURNING id INTO v_mov_out_id;

  INSERT INTO public.fondos_etapa_movimientos (
    etapa,
    tipo,
    categoria,
    monto,
    concepto,
    responsable,
    nota_interna,
    etapa_contraparte,
    transferencia_grupo_id,
    idempotency_key
  ) VALUES (
    v_destino,
    'INGRESO',
    'TRANSFERENCIA_ENTRADA',
    p_monto,
    v_concepto,
    v_responsable,
    v_nota,
    v_origen,
    v_grupo_id,
    v_idem || ':in'
  )
  RETURNING id INTO v_mov_in_id;

  SELECT COALESCE(pg_catalog.sum(CASE WHEN m.tipo = 'INGRESO' THEN m.monto ELSE -m.monto END), 0)::BIGINT
    INTO v_saldo_origen
  FROM public.fondos_etapa_movimientos AS m WHERE m.etapa = v_origen;

  SELECT COALESCE(pg_catalog.sum(CASE WHEN m.tipo = 'INGRESO' THEN m.monto ELSE -m.monto END), 0)::BIGINT
    INTO v_saldo_destino
  FROM public.fondos_etapa_movimientos AS m WHERE m.etapa = v_destino;

  RETURN QUERY SELECT
    TRUE,
    NULL::TEXT,
    FALSE,
    v_grupo_id,
    v_mov_out_id,
    v_mov_in_id,
    v_saldo_origen,
    v_saldo_destino;
END;
$$;

ALTER FUNCTION public.campa_transferir_fondo_etapa(
  TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT
) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_transferir_fondo_etapa(
  TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.campa_transferir_fondo_etapa(
  TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT
) TO service_role;

-- ------------------------------------------------------------------------------
-- 11. Ajuste de `public.campa_dar_de_baja_inscripto` (M10)
--     Orden estricto del DAG:
--       R1 (inscriptos FOR UPDATE)
--       -> R2 (solicitudes_pago_saldo PENDIENTE ORDER BY id ASC FOR UPDATE)
--       -> R3b (fondos_etapa de las etapas origen de becas activas ORDER BY etapa ASC FOR UPDATE)
--       -> R4 (pagos BECA_FONDO_ETAPA APROBADO ORDER BY id ASC FOR UPDATE)
--       -> R5 (REINTEGRO_BAJA a la etapa original + REVERT_BECA_PAGO + UPDATE pagos)
--     Solo los pagos REGULAR (dinero propio) generan fila en `public.devoluciones`.
-- ------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.campa_dar_de_baja_inscripto(UUID, TEXT, TEXT, TEXT, TEXT) RESTRICT;

CREATE FUNCTION public.campa_dar_de_baja_inscripto(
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
  monto_devolucion NUMERIC,
  monto_beca_reintegrado BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_estado TEXT;
  v_etapa_row TEXT;
  v_etapa_esperada TEXT;
  v_total_reembolsable NUMERIC(12, 2);
  v_total_beca_reintegrado BIGINT := 0;
  v_coordinador TEXT;
  v_motivo TEXT;
  v_medio TEXT;
  v_devolucion_id UUID;
  v_beca_row RECORD;
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
BEGIN
  v_coordinador := pg_catalog.btrim(COALESCE(p_coordinador, ''));
  IF pg_catalog.length(v_coordinador) < 2 OR pg_catalog.length(v_coordinador) > 120 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_COORDINADOR'::TEXT, NULL::UUID, 0::NUMERIC, 0::BIGINT;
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
    RETURN QUERY SELECT FALSE, 'NOT_FOUND'::TEXT, NULL::UUID, 0::NUMERIC, 0::BIGINT;
    RETURN;
  END IF;

  IF v_etapa_esperada IS NOT NULL
     AND pg_catalog.left(pg_catalog.btrim(COALESCE(v_etapa_row, '')), 1) <> pg_catalog.left(v_etapa_esperada, 1) THEN
    RETURN QUERY SELECT FALSE, 'WRONG_ETAPA'::TEXT, NULL::UUID, 0::NUMERIC, 0::BIGINT;
    RETURN;
  END IF;

  IF v_estado = 'BAJA' THEN
    RETURN QUERY SELECT FALSE, 'ALREADY_BAJA'::TEXT, NULL::UUID, 0::NUMERIC, 0::BIGINT;
    RETURN;
  END IF;

  -- R2: bloquear en orden determinista (id ASC) y cancelar automáticamente solicitudes de saldo PENDIENTE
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

  -- R3b: bloquear fondos_etapa de las etapas origen de becas activas en orden `etapa ASC FOR UPDATE`
  PERFORM 1
  FROM public.fondos_etapa AS fe
  WHERE fe.etapa IN (
    SELECT DISTINCT m.etapa
    FROM public.pagos AS pg
    JOIN public.fondos_etapa_movimientos AS m ON m.id = pg.fondo_beca_movimiento_id
    WHERE pg.inscripto_id = p_inscripto_id
      AND pg.origen_tipo = 'BECA_FONDO_ETAPA'
      AND pg.estado = 'APROBADO'
  )
  ORDER BY fe.etapa ASC
  FOR UPDATE;

  -- R4 -> R5: bloquear pagos de beca activos `id ASC FOR UPDATE`, reintegrar a su etapa de origen y marcar REVERTIDO
  FOR v_beca_row IN
    SELECT
      pg.id AS pago_id,
      pg.monto::BIGINT AS monto,
      pg.fondo_beca_movimiento_id AS orig_mov_id,
      m.etapa AS etapa_origen
    FROM public.pagos AS pg
    JOIN public.fondos_etapa_movimientos AS m ON m.id = pg.fondo_beca_movimiento_id
    WHERE pg.inscripto_id = p_inscripto_id
      AND pg.origen_tipo = 'BECA_FONDO_ETAPA'
      AND pg.estado = 'APROBADO'
    ORDER BY pg.id ASC
    FOR UPDATE OF pg
  LOOP
    INSERT INTO public.fondos_etapa_movimientos (
      etapa,
      tipo,
      categoria,
      monto,
      concepto,
      responsable,
      nota_interna,
      inscripto_id,
      reversion_de_id,
      idempotency_key,
      metadata
    ) VALUES (
      v_beca_row.etapa_origen,
      'INGRESO',
      'REINTEGRO_BAJA',
      v_beca_row.monto,
      'Reintegro automático de beca por baja administrativa',
      v_coordinador,
      v_motivo,
      p_inscripto_id,
      v_beca_row.orig_mov_id,
      'reintegro-baja:' || v_beca_row.orig_mov_id::TEXT,
      pg_catalog.jsonb_build_object(
        'pago_id', v_beca_row.pago_id,
        'motivo_baja', v_motivo
      )
    );

    INSERT INTO campa_internal.tx_capabilities (txid, backend_pid, action, solicitud_id, target_id)
    VALUES (
      pg_catalog.txid_current(),
      pg_catalog.pg_backend_pid(),
      'REVERT_BECA_PAGO',
      NULL,
      v_beca_row.pago_id
    );

    UPDATE public.pagos
    SET
      estado = 'REVERTIDO',
      motivo_rechazo = 'Reintegro automático al fondo de etapa por baja administrativa',
      verificado_por = v_coordinador,
      verificado_at = v_now
    WHERE id = v_beca_row.pago_id
      AND inscripto_id = p_inscripto_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'BAJA_BECA_REVERT_UPDATE_FAILED' USING ERRCODE = 'P0001';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM campa_internal.tx_capabilities AS c
      WHERE c.txid = pg_catalog.txid_current()
        AND c.backend_pid = pg_catalog.pg_backend_pid()
        AND c.action = 'REVERT_BECA_PAGO'
        AND c.target_id = v_beca_row.pago_id
    ) THEN
      RAISE EXCEPTION 'TX_CAPABILITY_NOT_CONSUMED' USING ERRCODE = 'P0001';
    END IF;

    v_total_beca_reintegrado := v_total_beca_reintegrado + v_beca_row.monto;
  END LOOP;

  -- Calcular exclusivamente el dinero propio reembolsable (excluyendo BECA_FONDO_ETAPA)
  SELECT COALESCE(pg_catalog.sum(p.monto), 0)::NUMERIC(12, 2)
    INTO v_total_reembolsable
  FROM public.pagos AS p
  WHERE p.inscripto_id = p_inscripto_id
    AND (p.estado = 'APROBADO' OR p.estado IS NULL)
    AND COALESCE(p.origen_tipo, 'REGULAR') <> 'BECA_FONDO_ETAPA'
    AND p.fondo_beca_movimiento_id IS NULL;

  UPDATE public.inscriptos
  SET
    estado_inscripcion = 'BAJA',
    baja_at = v_now,
    baja_por = v_coordinador,
    baja_motivo = v_motivo
  WHERE id = p_inscripto_id;

  v_devolucion_id := NULL;

  IF v_total_reembolsable > 0 THEN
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
      v_total_reembolsable,
      'PENDIENTE',
      v_medio,
      v_motivo,
      v_coordinador
    )
    RETURNING id INTO v_devolucion_id;
  END IF;

  RETURN QUERY SELECT TRUE, NULL::TEXT, v_devolucion_id, v_total_reembolsable, v_total_beca_reintegrado;
END;
$$;

ALTER FUNCTION public.campa_dar_de_baja_inscripto(UUID, TEXT, TEXT, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_dar_de_baja_inscripto(UUID, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.campa_dar_de_baja_inscripto(UUID, TEXT, TEXT, TEXT, TEXT) TO service_role;

-- ------------------------------------------------------------------------------
-- 12. Guards `PAGO_LINKED_TO_BECA_FONDO` en RPCs de coordinación existentes
--     (mismas firmas exactas de M9)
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

  SELECT p.inscripto_id
    INTO v_inscripto_id
  FROM public.pagos AS p
  WHERE p.id = p_pago_id;

  IF NOT FOUND OR v_inscripto_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'PAGO_NOT_FOUND'::TEXT;
    RETURN;
  END IF;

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

  SELECT
    p.id,
    p.inscripto_id,
    p.monto::NUMERIC(12, 2) AS monto,
    COALESCE(p.estado, 'APROBADO') AS estado,
    COALESCE(p.origen_tipo, 'REGULAR') AS origen_tipo
  INTO v_pago
  FROM public.pagos AS p
  WHERE p.id = p_pago_id
  FOR UPDATE;

  IF NOT FOUND OR v_pago.inscripto_id <> v_inscripto_id THEN
    RETURN QUERY SELECT FALSE, 'PAGO_NOT_FOUND'::TEXT;
    RETURN;
  END IF;

  IF v_pago.origen_tipo = 'BECA_FONDO_ETAPA' THEN
    RETURN QUERY SELECT FALSE, 'PAGO_LINKED_TO_BECA_FONDO'::TEXT;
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

  SELECT p.inscripto_id INTO v_inscripto_id FROM public.pagos AS p WHERE p.id = p_pago_id;
  IF NOT FOUND OR v_inscripto_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'PAGO_NOT_FOUND'::TEXT;
    RETURN;
  END IF;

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

  SELECT
    p.id,
    p.inscripto_id,
    COALESCE(p.estado, 'APROBADO') AS estado,
    COALESCE(p.origen_tipo, 'REGULAR') AS origen_tipo
  INTO v_pago
  FROM public.pagos AS p
  WHERE p.id = p_pago_id
  FOR UPDATE;

  IF NOT FOUND OR v_pago.inscripto_id <> v_inscripto_id THEN
    RETURN QUERY SELECT FALSE, 'PAGO_NOT_FOUND'::TEXT;
    RETURN;
  END IF;

  IF v_pago.origen_tipo = 'BECA_FONDO_ETAPA' THEN
    RETURN QUERY SELECT FALSE, 'PAGO_LINKED_TO_BECA_FONDO'::TEXT;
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

  SELECT p.inscripto_id INTO v_inscripto_id FROM public.pagos AS p WHERE p.id = p_pago_id;
  IF NOT FOUND OR v_inscripto_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'PAGO_NOT_FOUND'::TEXT;
    RETURN;
  END IF;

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

  SELECT
    p.id,
    p.inscripto_id,
    COALESCE(p.estado, 'APROBADO') AS estado,
    COALESCE(p.origen_tipo, 'REGULAR') AS origen_tipo
  INTO v_pago
  FROM public.pagos AS p
  WHERE p.id = p_pago_id
  FOR UPDATE;

  IF NOT FOUND OR v_pago.inscripto_id <> v_inscripto_id THEN
    RETURN QUERY SELECT FALSE, 'PAGO_NOT_FOUND'::TEXT;
    RETURN;
  END IF;

  IF v_pago.origen_tipo = 'BECA_FONDO_ETAPA' THEN
    RETURN QUERY SELECT FALSE, 'PAGO_LINKED_TO_BECA_FONDO'::TEXT;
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

COMMIT;
