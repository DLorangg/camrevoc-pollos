/**
 * Configuración de la Inscripción a Buzos 2027 (exclusiva para animadores).
 */

/** Talles disponibles. La guía de talles oficial está pendiente (ver GUIA_TALLES_SRC). */
export const TALLES_BUZO = ["XS", "S", "M", "L", "XL", "XXL"] as const;
export type TalleBuzo = (typeof TALLES_BUZO)[number];

/**
 * Ruta pública de la guía de talles (imagen o PDF dentro de /public).
 * PENDIENTE: no existe una guía cargada. Mientras sea `null` solo se muestra el selector.
 */
export const GUIA_TALLES_SRC: string | null = null;

/**
 * Precio unitario del buzo en ARS. PENDIENTE de confirmación: mientras sea `null`
 * no se muestra ni se registra ningún precio. Cuando esté confirmado, definirlo aquí;
 * el servidor lo toma de esta constante (nunca del navegador) y lo guarda en
 * `buzos_inscripciones.precio_unitario`.
 */
export const PRECIO_BUZO: number | null = null;
