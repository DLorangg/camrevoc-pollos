-- ==============================================================================
-- MIGRACIÓN 8: IDENTIDAD CANÓNICA ENDURECIDA E IMPORTADOR HISTÓRICO DE RAVIOLES
-- Proyecto Supabase destino: camrevoc-campa
--
-- ESTADO: PENDIENTE DE EJECUCIÓN MANUAL EN SUPABASE PRODUCTION (camrevoc-campa).
-- Script forward idempotente — NO altera las migraciones 1 a 7 ya aplicadas.
-- ==============================================================================
--
-- Cadena oficial de prerrequisitos en `camrevoc-campa` (ya aplicadas 1..7):
--   1. docs/sql/2026-campamento-rls-remediation.sql
--   2. docs/sql/2026-campamento-rate-limit.sql
--   3. docs/sql/2026-campamento-storage-hardening.sql
--   4. docs/sql/2026-campamento-bajas-devoluciones.sql
--   5. docs/sql/2026-campamento-galerias-privadas.sql
--   6. docs/sql/2026-campamento-saldos-favor.sql
--   7. docs/sql/2026-ravioles-pedidos.sql
--   8. docs/sql/2026-campamento-identidad-importador.sql  (ESTE SCRIPT)
--
-- Propósito:
--   1. Endurecer el trigger `public.campa_sync_inscripto_persona()` sobre
--      `public.inscriptos` (`BEFORE INSERT OR UPDATE OF dni, persona_id`):
--      - En `INSERT`: reutiliza `persona_id` si el DNI ya existe en `public.personas`
--        (por ejemplo, creada previamente por la importación histórica o venta
--        de Ravioles), sin crear segunda identidad ni alterar `saldos_movimientos`.
--        Completa `personas.etapa_referencia` únicamente si estaba NULL.
--      - En `UPDATE`: preserva `persona_id` ante ediciones normales o normalizaciones
--        de formato del mismo DNI, y BLOQUEA cambios a otro DNI distinto o
--        reasignaciones incompatibles de `persona_id` para impedir identidades
--        duplicadas o pérdida de historial económico.
--   2. Endurecer `public.campa_registrar_movimiento_saldo` (H-08 / TOCTOU) y
--      `public.campa_importar_lote_saldos` (H-M8-01) para detectar colisión de
--      `idempotency_key` perteneciente a otro `persona_id` (previa, intra-lote
--      y bajo concurrencia real sin exponer `23505` sin tratar), rechazando la
--      operación con `IDEMPOTENCY_KEY_PERSONA_MISMATCH`.
--   3. Crear la RPC atómica `public.campa_importar_ravioles_historico_atomico`:
--      - Crea en `public.personas` las identidades faltantes aprobadas (sin crear
--        filas ficticias en `public.inscriptos`) y reutiliza las existentes dentro
--        de UNA sola transacción con orden de bloqueo determinista por `dni`.
--      - Delega la acreditación en la RPC existente `public.campa_importar_lote_saldos`,
--        soportando múltiples movimientos para una misma persona en el mismo lote
--        e informando exactamente personas creadas, reutilizadas, acreditados y
--        omitidos por idempotencia.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 0. Guard de prerrequisitos (exige Migración 6 ya aplicada)
-- ------------------------------------------------------------------------------
DO $$
BEGIN
  IF pg_catalog.to_regclass('public.personas') IS NULL THEN
    RAISE EXCEPTION 'MIGRACION_8_PREREQUISITE_MISSING: falta la tabla public.personas (aplicar Migración 6 primero).'
      USING ERRCODE = '55000';
  END IF;

  IF pg_catalog.to_regclass('public.saldos_movimientos') IS NULL THEN
    RAISE EXCEPTION 'MIGRACION_8_PREREQUISITE_MISSING: falta la tabla public.saldos_movimientos (aplicar Migración 6 primero).'
      USING ERRCODE = '55000';
  END IF;

  IF pg_catalog.to_regclass('public.inscriptos') IS NULL THEN
    RAISE EXCEPTION 'MIGRACION_8_PREREQUISITE_MISSING: falta la tabla public.inscriptos.'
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
    RAISE EXCEPTION 'MIGRACION_8_PREREQUISITE_MISSING: falta la columna public.inscriptos.persona_id (aplicar Migración 6 primero).'
      USING ERRCODE = '55000';
  END IF;

  IF pg_catalog.to_regprocedure('public.campa_importar_lote_saldos(jsonb,text,text)') IS NULL THEN
    RAISE EXCEPTION 'MIGRACION_8_PREREQUISITE_MISSING: falta la RPC public.campa_importar_lote_saldos (aplicar Migración 6 primero).'
      USING ERRCODE = '55000';
  END IF;
END;
$$;

-- ------------------------------------------------------------------------------
-- 1. Trigger endurecido: public.campa_sync_inscripto_persona()
--    Garantiza:
--      - INSERT reutiliza persona_id existente por DNI normalizado (cero duplicados)
--      - INSERT con persona_id explícito valida coincidencia exacta de DNI
--      - UPDATE preserva persona_id si el DNI normalizado no cambia
--      - UPDATE bloquea cambio silencioso a otro DNI o reasignación incompatible
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.campa_sync_inscripto_persona()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_dni_norm TEXT := NULL;
  v_etapa_norm TEXT := NULL;
  v_persona_id UUID;
  v_persona_dni TEXT;
  v_persona_etapa TEXT;
BEGIN
  IF NEW.dni IS NOT NULL AND NEW.dni ~ '^[0-9.\-\s]+$' THEN
    v_dni_norm := pg_catalog.regexp_replace(NEW.dni, '[^0-9]', '', 'g');
    IF v_dni_norm !~ '^[0-9]{7,9}$' THEN
      v_dni_norm := NULL;
    END IF;
  END IF;

  v_etapa_norm := NULLIF(pg_catalog.btrim(COALESCE(NEW.etapa, '')), '');

  -- Rama UPDATE cuando la inscripción ya tenía identidad vinculada
  IF TG_OP = 'UPDATE' AND OLD.persona_id IS NOT NULL THEN
    IF NEW.persona_id IS DISTINCT FROM OLD.persona_id THEN
      RAISE EXCEPTION 'INSCRIPTO_PERSONA_REASSIGNMENT_BLOCKED: no se permite reasignar persona_id directamente en inscriptos.'
        USING ERRCODE = '22023';
    END IF;

    SELECT per.dni
      INTO v_persona_dni
    FROM public.personas AS per
    WHERE per.id = OLD.persona_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'INSCRIPTO_PERSONA_NOT_FOUND'
        USING ERRCODE = '22023';
    END IF;

    IF v_dni_norm IS NULL OR v_dni_norm IS DISTINCT FROM v_persona_dni THEN
      RAISE EXCEPTION 'INSCRIPTO_DNI_CHANGE_REQUIRES_RECONCILIATION: cambiar inscriptos.dni sobre una identidad vinculada requiere conciliación explícita para evitar duplicar personas o perder saldos.'
        USING ERRCODE = '22023';
    END IF;

    -- Mismo DNI normalizado (ej. normalización de puntos/espacios): conservar vínculo
    NEW.persona_id := OLD.persona_id;
    RETURN NEW;
  END IF;

  -- Rama INSERT o UPDATE sobre inscripción legada sin persona_id
  IF v_dni_norm IS NULL THEN
    IF NEW.persona_id IS NOT NULL THEN
      RAISE EXCEPTION 'INSCRIPTO_PERSONA_DNI_MISMATCH: persona_id no puede vincularse con un DNI inválido.'
        USING ERRCODE = '22023';
    END IF;
    NEW.persona_id := NULL;
    RETURN NEW;
  END IF;

  IF NEW.persona_id IS NOT NULL THEN
    SELECT per.dni, per.etapa_referencia
      INTO v_persona_dni, v_persona_etapa
    FROM public.personas AS per
    WHERE per.id = NEW.persona_id;

    IF NOT FOUND OR v_persona_dni IS DISTINCT FROM v_dni_norm THEN
      RAISE EXCEPTION 'INSCRIPTO_PERSONA_DNI_MISMATCH: persona_id no coincide con el DNI normalizado del inscripto.'
        USING ERRCODE = '22023';
    END IF;

    IF v_persona_etapa IS NULL AND v_etapa_norm IS NOT NULL THEN
      UPDATE public.personas
      SET etapa_referencia = v_etapa_norm,
          updated_at = pg_catalog.now()
      WHERE id = NEW.persona_id
        AND etapa_referencia IS NULL;
    END IF;

    RETURN NEW;
  END IF;

  -- Buscar identidad canónica existente por DNI normalizado
  SELECT per.id, per.etapa_referencia
    INTO v_persona_id, v_persona_etapa
  FROM public.personas AS per
  WHERE per.dni = v_dni_norm;

  IF FOUND THEN
    -- Reutilizar identidad existente sin sobrescribir apellido/nombre;
    -- completar etapa_referencia únicamente si estaba vacía.
    IF v_persona_etapa IS NULL AND v_etapa_norm IS NOT NULL THEN
      UPDATE public.personas
      SET etapa_referencia = v_etapa_norm,
          updated_at = pg_catalog.now()
      WHERE id = v_persona_id
        AND etapa_referencia IS NULL;
    END IF;
  ELSE
    INSERT INTO public.personas (dni, apellido, nombre, etapa_referencia)
    VALUES (
      v_dni_norm,
      pg_catalog.btrim(NEW.apellido),
      pg_catalog.btrim(NEW.nombre),
      v_etapa_norm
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
  BEFORE INSERT OR UPDATE OF dni, persona_id
  ON public.inscriptos
  FOR EACH ROW
  EXECUTE FUNCTION public.campa_sync_inscripto_persona();

-- ------------------------------------------------------------------------------
-- 2. Endurecimiento H-08: validar persona_id en colisión de idempotency_key
--    dentro de public.campa_registrar_movimiento_saldo (misma firma y contrato)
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
  v_saldo_actual BIGINT := 0;
  v_existing_id UUID;
  v_existing_persona_id UUID;
  v_nuevo_id UUID;
BEGIN
  IF p_persona_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'INVALID_PERSONA_ID'::TEXT, FALSE, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  v_tipo := pg_catalog.upper(pg_catalog.btrim(COALESCE(p_tipo, '')));
  IF v_tipo NOT IN ('CREDITO', 'DEBITO') THEN
    RETURN QUERY SELECT FALSE, 'INVALID_TIPO'::TEXT, FALSE, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  IF p_importe IS NULL OR p_importe <= 0 OR p_importe > 100000000 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_IMPORTE'::TEXT, FALSE, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  v_concepto := pg_catalog.btrim(COALESCE(p_concepto, ''));
  IF pg_catalog.length(v_concepto) < 2 OR pg_catalog.length(v_concepto) > 240 THEN
    RETURN QUERY SELECT FALSE, 'INVALID_CONCEPTO'::TEXT, FALSE, NULL::UUID, 0::BIGINT;
    RETURN;
  END IF;

  v_categoria := pg_catalog.upper(pg_catalog.btrim(COALESCE(p_categoria, '')));
  IF v_categoria NOT IN ('VENTA_RAVIOLES', 'CAMPAMENTO', 'DEVOLUCION', 'BUZOS', 'OTRO') THEN
    RETURN QUERY SELECT FALSE, 'INVALID_CATEGORIA'::TEXT, FALSE, NULL::UUID, 0::BIGINT;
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

  -- Idempotencia: validar además que la clave existente pertenezca a la misma persona
  SELECT m.id, m.persona_id
    INTO v_existing_id, v_existing_persona_id
  FROM public.saldos_movimientos AS m
  WHERE m.idempotency_key = v_idem;

  IF FOUND THEN
    IF v_existing_persona_id IS DISTINCT FROM p_persona_id THEN
      RETURN QUERY SELECT FALSE, 'IDEMPOTENCY_KEY_PERSONA_MISMATCH'::TEXT, FALSE, NULL::UUID, v_saldo_actual;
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
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING id INTO v_nuevo_id;

  IF v_nuevo_id IS NULL THEN
    -- Colisión concurrente sobre idempotency_key (ventana TOCTOU):
    -- PostgreSQL resolvió la contención sobre el índice único tras confirmar la
    -- transacción competidora, evitando 23505 sin tratar y sin bloqueos globales.
    SELECT m.id, m.persona_id
      INTO v_existing_id, v_existing_persona_id
    FROM public.saldos_movimientos AS m
    WHERE m.idempotency_key = v_idem;

    IF NOT FOUND OR v_existing_persona_id IS DISTINCT FROM p_persona_id THEN
      RETURN QUERY SELECT FALSE, 'IDEMPOTENCY_KEY_PERSONA_MISMATCH'::TEXT, FALSE, NULL::UUID, v_saldo_actual;
      RETURN;
    END IF;

    SELECT COALESCE(
      pg_catalog.sum(CASE WHEN m.tipo = 'CREDITO' THEN m.importe ELSE -m.importe END),
      0
    )::BIGINT
      INTO v_saldo_actual
    FROM public.saldos_movimientos AS m
    WHERE m.persona_id = p_persona_id;

    RETURN QUERY SELECT TRUE, NULL::TEXT, TRUE, v_existing_id, v_saldo_actual;
    RETURN;
  END IF;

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
-- 3. Endurecimiento H-M8-01: validar persona_id ante conflicto de idempotency_key
--    dentro de public.campa_importar_lote_saldos (misma firma y contrato)
--    Cierra colisión cross-DNI previa, intra-lote y ventana concurrente TOCTOU.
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
  v_existing_persona_id UUID;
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

      IF NOT FOUND OR v_existing_persona_id IS DISTINCT FROM v_persona_id THEN
        RAISE EXCEPTION 'IDEMPOTENCY_KEY_PERSONA_MISMATCH' USING ERRCODE = '22023';
      END IF;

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

-- ------------------------------------------------------------------------------
-- 4. RPC atómica: importar ganancias históricas de Ravioles con alta opcional
--    de identidades canónicas faltantes en `public.personas` (sin tocar
--    `public.inscriptos`) y delegación en `public.campa_importar_lote_saldos`.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.campa_importar_ravioles_historico_atomico(
  p_items JSONB,
  p_responsable TEXT,
  p_batch_id TEXT
)
RETURNS TABLE (
  procesados INTEGER,
  personas_creadas INTEGER,
  personas_reutilizadas INTEGER,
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
  v_modo TEXT;
  v_dni TEXT;
  v_persona_id_in UUID;
  v_persona_id UUID;
  v_persona_dni TEXT;
  v_apellido TEXT;
  v_nombre TEXT;
  v_etapa TEXT;
  v_importe BIGINT;
  v_concepto TEXT;
  v_categoria TEXT;
  v_ref TEXT;
  v_idem TEXT;
  v_meta JSONB;
  v_existing_mov_persona UUID;
  v_existing_mov_dni TEXT;
  v_creada_en_lote BOOLEAN;
  v_personas_creadas_ids UUID[] := ARRAY[]::UUID[];
  v_personas_reutilizadas_ids UUID[] := ARRAY[]::UUID[];
  v_lote_items JSONB := '[]'::jsonb;
  v_lote_procesados INTEGER := 0;
  v_lote_acreditados INTEGER := 0;
  v_lote_omitidos INTEGER := 0;
  v_lote_total BIGINT := 0;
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

  -- Orden determinista por (dni, idempotency_key) para prevenir deadlocks
  -- cuando dos importaciones concurrentes operan sobre múltiples personas.
  FOR v_item IN
    SELECT elem
    FROM pg_catalog.jsonb_array_elements(p_items) AS elem
    ORDER BY
      pg_catalog.btrim(COALESCE(elem ->> 'dni', '')) ASC,
      pg_catalog.btrim(COALESCE(elem ->> 'idempotency_key', '')) ASC
  LOOP
    v_modo := pg_catalog.upper(pg_catalog.btrim(COALESCE(v_item ->> 'modo', '')));
    v_dni := pg_catalog.btrim(COALESCE(v_item ->> 'dni', ''));
    v_importe := (v_item ->> 'importe')::BIGINT;
    v_concepto := pg_catalog.btrim(COALESCE(v_item ->> 'concepto', ''));
    v_categoria := pg_catalog.upper(pg_catalog.btrim(COALESCE(v_item ->> 'categoria', 'VENTA_RAVIOLES')));
    v_ref := NULLIF(pg_catalog.btrim(COALESCE(v_item ->> 'referencia_origen', '')), '');
    v_idem := pg_catalog.btrim(COALESCE(v_item ->> 'idempotency_key', ''));
    v_meta := COALESCE(v_item -> 'metadata', '{}'::jsonb);

    IF v_modo NOT IN ('EXISTENTE', 'CREAR_PERSONA') THEN
      RAISE EXCEPTION 'INVALID_IMPORT_MODO' USING ERRCODE = '22023';
    END IF;

    IF v_dni !~ '^[0-9]{7,9}$' THEN
      RAISE EXCEPTION 'INVALID_DNI' USING ERRCODE = '22023';
    END IF;

    IF v_importe IS NULL OR v_importe <= 0 OR v_importe > 100000000 THEN
      RAISE EXCEPTION 'INVALID_IMPORTE' USING ERRCODE = '22023';
    END IF;

    IF pg_catalog.length(v_concepto) < 2 OR pg_catalog.length(v_concepto) > 240 THEN
      RAISE EXCEPTION 'INVALID_CONCEPTO' USING ERRCODE = '22023';
    END IF;

    IF v_categoria <> 'VENTA_RAVIOLES' THEN
      RAISE EXCEPTION 'INVALID_CATEGORIA' USING ERRCODE = '22023';
    END IF;

    IF pg_catalog.length(v_idem) < 8 OR pg_catalog.length(v_idem) > 160 THEN
      RAISE EXCEPTION 'INVALID_IDEMPOTENCY_KEY' USING ERRCODE = '22023';
    END IF;

    IF v_ref IS NULL OR pg_catalog.length(v_ref) > 200 THEN
      RAISE EXCEPTION 'INVALID_REFERENCIA_ORIGEN' USING ERRCODE = '22023';
    END IF;

    -- Validar que una clave idempotente ya existente jamás pertenezca a otro DNI
    SELECT m.persona_id, p.dni
      INTO v_existing_mov_persona, v_existing_mov_dni
    FROM public.saldos_movimientos AS m
    JOIN public.personas AS p ON p.id = m.persona_id
    WHERE m.idempotency_key = v_idem;

    IF FOUND AND v_existing_mov_dni IS DISTINCT FROM v_dni THEN
      RAISE EXCEPTION 'IDEMPOTENCY_KEY_PERSONA_MISMATCH' USING ERRCODE = '22023';
    END IF;

    v_persona_id := NULL;
    v_creada_en_lote := FALSE;

    IF v_modo = 'EXISTENTE' THEN
      IF NULLIF(pg_catalog.btrim(COALESCE(v_item ->> 'persona_id', '')), '') IS NULL THEN
        RAISE EXCEPTION 'INVALID_PERSONA_ID' USING ERRCODE = '22023';
      END IF;
      v_persona_id_in := (v_item ->> 'persona_id')::UUID;

      SELECT per.id, per.dni
        INTO v_persona_id, v_persona_dni
      FROM public.personas AS per
      WHERE per.id = v_persona_id_in
      FOR UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'PERSONA_NOT_FOUND' USING ERRCODE = '22023';
      END IF;

      IF v_persona_dni IS DISTINCT FROM v_dni THEN
        RAISE EXCEPTION 'PERSONA_DNI_MISMATCH' USING ERRCODE = '22023';
      END IF;

      IF NOT (v_persona_id = ANY(v_personas_creadas_ids))
         AND NOT (v_persona_id = ANY(v_personas_reutilizadas_ids)) THEN
        v_personas_reutilizadas_ids := pg_catalog.array_append(v_personas_reutilizadas_ids, v_persona_id);
      END IF;
    ELSE
      -- Modo CREAR_PERSONA: crea identidad canónica únicamente en public.personas
      -- (jamás crea inscripción en public.inscriptos). Si ya existe por otra fila
      -- del mismo lote o por carrera concurrente, reutiliza su UUID sin duplicar.
      v_apellido := pg_catalog.btrim(COALESCE(v_item ->> 'apellido', ''));
      v_nombre := pg_catalog.btrim(COALESCE(v_item ->> 'nombre', ''));
      v_etapa := NULLIF(pg_catalog.btrim(COALESCE(v_item ->> 'etapa_referencia', '')), '');

      IF pg_catalog.length(v_apellido) < 1 OR pg_catalog.length(v_apellido) > 120 THEN
        RAISE EXCEPTION 'INVALID_APELLIDO' USING ERRCODE = '22023';
      END IF;
      IF pg_catalog.length(v_nombre) < 1 OR pg_catalog.length(v_nombre) > 120 THEN
        RAISE EXCEPTION 'INVALID_NOMBRE' USING ERRCODE = '22023';
      END IF;
      IF v_etapa IS NOT NULL AND v_etapa NOT IN (
        '1ra Etapa', '2da Etapa', '3ra Etapa', '4ta Etapa', '5ta Etapa', '6ta Etapa', '7ma Etapa'
      ) THEN
        RAISE EXCEPTION 'INVALID_ETAPA_REFERENCIA' USING ERRCODE = '22023';
      END IF;

      SELECT per.id
        INTO v_persona_id
      FROM public.personas AS per
      WHERE per.dni = v_dni
      FOR UPDATE;

      IF FOUND THEN
        IF v_persona_id = ANY(v_personas_creadas_ids) THEN
          v_creada_en_lote := TRUE;
        ELSIF NOT (v_persona_id = ANY(v_personas_reutilizadas_ids)) THEN
          v_personas_reutilizadas_ids := pg_catalog.array_append(v_personas_reutilizadas_ids, v_persona_id);
        END IF;
      ELSE
        INSERT INTO public.personas (dni, apellido, nombre, etapa_referencia)
        VALUES (v_dni, v_apellido, v_nombre, v_etapa)
        ON CONFLICT (dni) DO NOTHING
        RETURNING id INTO v_persona_id;

        IF v_persona_id IS NOT NULL THEN
          v_creada_en_lote := TRUE;
          v_personas_creadas_ids := pg_catalog.array_append(v_personas_creadas_ids, v_persona_id);
        ELSE
          SELECT per.id
            INTO v_persona_id
          FROM public.personas AS per
          WHERE per.dni = v_dni
          FOR UPDATE;

          IF v_persona_id IS NULL THEN
            RAISE EXCEPTION 'PERSONA_CONCURRENT_LOOKUP_FAILED' USING ERRCODE = '55000';
          END IF;

          IF NOT (v_persona_id = ANY(v_personas_creadas_ids))
             AND NOT (v_persona_id = ANY(v_personas_reutilizadas_ids)) THEN
            v_personas_reutilizadas_ids := pg_catalog.array_append(v_personas_reutilizadas_ids, v_persona_id);
          END IF;
        END IF;
      END IF;
    END IF;

    v_lote_items := v_lote_items || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'persona_id', v_persona_id::TEXT,
        'importe', v_importe,
        'concepto', v_concepto,
        'categoria', v_categoria,
        'referencia_origen', v_ref,
        'idempotency_key', v_idem,
        'metadata', v_meta || pg_catalog.jsonb_build_object(
          'modo_identidad', v_modo,
          'persona_creada_en_lote', v_creada_en_lote
        )
      )
    );
  END LOOP;

  -- Delegar acreditación en la RPC existente `campa_importar_lote_saldos`
  -- dentro de la misma transacción PostgreSQL.
  SELECT l.procesados, l.acreditados, l.omitidos_duplicados, l.total_acreditado
    INTO v_lote_procesados, v_lote_acreditados, v_lote_omitidos, v_lote_total
  FROM public.campa_importar_lote_saldos(v_lote_items, v_responsable, v_batch_id) AS l;

  RETURN QUERY SELECT
    v_lote_procesados,
    COALESCE(pg_catalog.array_length(v_personas_creadas_ids, 1), 0),
    COALESCE(pg_catalog.array_length(v_personas_reutilizadas_ids, 1), 0),
    v_lote_acreditados,
    v_lote_omitidos,
    v_lote_total;
END;
$$;

ALTER FUNCTION public.campa_importar_ravioles_historico_atomico(JSONB, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.campa_importar_ravioles_historico_atomico(JSONB, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.campa_importar_ravioles_historico_atomico(JSONB, TEXT, TEXT) FROM anon;
REVOKE ALL ON FUNCTION public.campa_importar_ravioles_historico_atomico(JSONB, TEXT, TEXT) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.campa_importar_ravioles_historico_atomico(JSONB, TEXT, TEXT) TO service_role;

COMMIT;
