-- ==============================================================================
-- ENDURECIMIENTO Y PRIVACIDAD DE BUCKET DE STORAGE (FASE 2)
-- Proyecto Supabase destino: camrevoc-campa (Módulo Campamentos)
--
-- ⚠️ ESTADO: PENDIENTE DE EJECUCIÓN MANUAL EN SUPABASE.
-- ⚠️ ESTE SCRIPT NO FUE EJECUTADO AUTOMÁTICAMENTE POR EL AGENTE.
-- ==============================================================================
--
-- Propósito:
--   1. Privacidad de comprobantes (`public = FALSE`):
--      Los comprobantes bancarios contienen datos personales y financieros
--      sensibles (titular, CBU/CVU, montos, CUIL). Al configurar el bucket como
--      privado, ninguna URL directa `/storage/v1/object/public/comprobantes-campa/...`
--      es accesible sin autorización.
--      - Coordinación y Tesorería (Admin General) obtienen URLs firmadas de lectura
--        efímeras (`createSignedUrl(path, 120)`, vencimiento 120 segundos) emitidas
--        exclusivamente desde el servidor (`service_role`) tras validar la sesión
--        y la pertenencia del pago a la etapa autorizada (o rol de Tesorería).
--      - Las referencias históricas almacenadas en `public.pagos.comprobante_url`
--        se resuelven en el servidor extrayendo y validando el path interno del
--        bucket sin reescribir la base ni perder la agrupación de comprobantes
--        compartidos entre hermanos.
--
--   2. Subida directa autorizada de familias (/campamento/pagos):
--      El servidor emite URLs firmadas de subida de un solo uso
--      (`createSignedUploadUrl` con `upsert: false`) usando `service_role`.
--      Este flujo opera normalmente sobre un bucket privado sin necesidad de
--      políticas públicas en `storage.objects`.
--
--   3. Permisos RLS de Storage (`storage.objects`):
--      - NO se crean políticas SELECT/INSERT/UPDATE/DELETE para `anon` ni
--        `authenticated` en `storage.objects`.
--      - Toda lectura o subida pasa por un token efímero firmado por Supabase
--        Storage emitido desde el servidor (`service_role`) para un path exacto.
--
--   4. Defensa en profundidad en `storage.buckets`:
--      - Impone en la pasarela de Supabase Storage el tope estricto de 10 MB
--        (`file_size_limit = 10485760`) y la lista cerrada de tipos MIME permitidos
--        (`image/jpeg`, `image/png`, `image/webp`, `application/pdf`), complementando
--        la verificación criptográfica posterior de tamaño, magic bytes y SHA-256
--        que ejecuta `confirmarSubidaPagoFamilia` en el servidor antes de registrar
--        cualquier pago en `public.pagos`.
-- ==============================================================================

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM storage.buckets
    WHERE id = 'comprobantes-campa'
  ) THEN
    RAISE EXCEPTION 'El bucket storage.buckets(id = ''comprobantes-campa'') no existe en este proyecto Supabase.'
      USING ERRCODE = 'P0002';
  END IF;

  UPDATE storage.buckets
  SET
    public = FALSE,
    file_size_limit = 10485760, -- 10 MB exactos (10 * 1024 * 1024 bytes)
    allowed_mime_types = ARRAY[
      'image/jpeg',
      'image/png',
      'image/webp',
      'application/pdf'
    ]::TEXT[]
  WHERE id = 'comprobantes-campa';
END $$;

COMMIT;
