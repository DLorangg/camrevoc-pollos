-- ==============================================================================
-- MIGRACIÓN 9b (POST-DEPLOY): REVOCACIÓN DE ESCRITURAS DIRECTAS EN `public.pagos`
-- Proyecto Supabase destino: camrevoc-campa
--
-- ESTADO: PENDIENTE DE EJECUCIÓN MANUAL DESPUÉS DE DESPLEGAR PR #12 A PRODUCCIÓN.
-- Script forward idempotente.
--
-- Propósito:
--   Una vez desplegada la aplicación con todas las mutaciones de `public.pagos`
--   centralizadas en RPCs `SECURITY DEFINER`, revocar definitivamente los
--   privilegios directos `INSERT`, `UPDATE` y `DELETE` de `service_role` sobre
--   `public.pagos`, conservando exclusivamente `SELECT`.
-- ==============================================================================

BEGIN;

DO $$
BEGIN
  IF pg_catalog.to_regprocedure('public.campa_registrar_pago_coordinador(uuid,text,bigint,text,boolean,text,text,text)') IS NULL
     OR pg_catalog.to_regprocedure('public.campa_actualizar_pago_campamento(uuid,text,boolean,text,text,boolean)') IS NULL
     OR pg_catalog.to_regprocedure('public.campa_observar_pago_campamento(uuid,text,text,text)') IS NULL
     OR pg_catalog.to_regprocedure('public.campa_aprobar_pago_campamento(uuid,text,text,boolean,text,text)') IS NULL THEN
    RAISE EXCEPTION 'MIGRACION_9B_PREREQUISITE_MISSING: aplicar Migración 9 y desplegar PR #12 antes de ejecutar 9b.'
      USING ERRCODE = '55000';
  END IF;
END;
$$;

REVOKE INSERT, UPDATE, DELETE ON TABLE public.pagos FROM service_role;
GRANT SELECT ON TABLE public.pagos TO service_role;

COMMIT;
