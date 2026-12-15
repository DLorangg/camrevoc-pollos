-- ==============================================================================
-- MIGRACIÓN: CHECK DE ENTREGA DE REMERA POR ETAPA (public.inscriptos)
-- Proyecto Supabase destino: camrevoc-campa
--
-- Propósito:
--   Agregar la columna booleana `remera_entregada` en `public.inscriptos` para
--   que el panel de coordinación de cada etapa pueda marcar si cada participante
--   (crvquista o animador) ya recibió su remera del campamento.
--
-- Seguridad y compatibilidad:
--   - Script 100% idempotente (ADD COLUMN IF NOT EXISTS).
--   - No modifica políticas RLS ni permisos existentes (`service_role` ya posee
--     `UPDATE` sobre `public.inscriptos` desde `2026-campamento-rls-remediation.sql`).
--   - No afecta `trg_inscriptos_sync_persona` (disparado solo en INSERT o UPDATE OF dni, persona_id).
-- ==============================================================================

BEGIN;

ALTER TABLE public.inscriptos
  ADD COLUMN IF NOT EXISTS remera_entregada boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.inscriptos.remera_entregada IS
  'Indica si el participante ya recibió la remera del campamento. Gestionado exclusivamente desde el panel de coordinación por etapa.';

COMMIT;
