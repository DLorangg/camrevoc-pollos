-- ==============================================================================
-- Inscripción a Buzos 2027 (exclusiva para animadores) - CAMREVOC
-- Proyecto Supabase: camrevoc-pollos (base principal)
-- EJECUCIÓN MANUAL: este script NO se aplica automáticamente.
-- ==============================================================================

CREATE TABLE IF NOT EXISTS public.buzos_inscripciones (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    dni TEXT NOT NULL CHECK (dni ~ '^[0-9]{7,9}$'),
    nombre TEXT NOT NULL,
    apellido TEXT NOT NULL,
    talle TEXT NOT NULL CHECK (talle IN ('XS','S','M','L','XL','XXL')),
    -- Precio unitario vigente al inscribirse. NULL hasta que el precio esté confirmado.
    precio_unitario NUMERIC(12,2),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Una única inscripción por DNI
CREATE UNIQUE INDEX IF NOT EXISTS idx_buzos_inscripciones_dni ON public.buzos_inscripciones (dni);

-- Datos personales: solo accesibles vía Service Role desde el servidor
ALTER TABLE public.buzos_inscripciones ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.buzos_inscripciones FROM anon, authenticated;
