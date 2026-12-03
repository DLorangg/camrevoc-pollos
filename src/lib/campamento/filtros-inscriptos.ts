import { normalizarEtapa } from "@/config/campamento-coordinadores";

export const FILTRO_ROL_TODOS = "TODOS" as const;
export const FILTRO_ETAPA_TODAS = "TODAS" as const;

const ORDEN_CANONICO_ROLES = ["CRVQUISTA", "ANIMADOR", "COORDINADOR"] as const;

export interface ItemConRolYEtapa {
  rol?: string | null;
  etapa?: string | null;
}

/**
 * Normaliza un valor de rol real sin inventar ni mapear valores inexistentes.
 */
export function normalizarRol(rol: unknown): string {
  if (typeof rol !== "string") return "";
  return rol.trim();
}

/**
 * Extrae los roles reales únicos presentes en un listado de inscriptos.
 * No inventa roles ni incluye valores que no existan en los datos recibidos.
 */
export function obtenerRolesDisponibles<T extends { rol?: string | null }>(
  items: readonly T[],
): string[] {
  const vistos = new Map<string, string>();

  for (const item of items) {
    const limpio = normalizarRol(item.rol);
    if (!limpio) continue;
    const key = limpio.toUpperCase();
    if (!vistos.has(key)) {
      vistos.set(key, limpio);
    }
  }

  return Array.from(vistos.values()).sort((a, b) => {
    const idxA = ORDEN_CANONICO_ROLES.indexOf(
      a.toUpperCase() as (typeof ORDEN_CANONICO_ROLES)[number],
    );
    const idxB = ORDEN_CANONICO_ROLES.indexOf(
      b.toUpperCase() as (typeof ORDEN_CANONICO_ROLES)[number],
    );

    if (idxA !== -1 && idxB !== -1) return idxA - idxB;
    if (idxA !== -1) return -1;
    if (idxB !== -1) return 1;
    return a.localeCompare(b, "es", { sensitivity: "base" });
  });
}

/**
 * Cuenta cuántos elementos reales existen para cada rol presente en el listado.
 */
export function contarInscriptosPorRol<T extends { rol?: string | null }>(
  items: readonly T[],
): Record<string, number> {
  const conteos: Record<string, number> = {};

  for (const item of items) {
    const limpio = normalizarRol(item.rol);
    if (!limpio) continue;
    const key = limpio.toUpperCase();
    conteos[key] = (conteos[key] ?? 0) + 1;
  }

  return conteos;
}

/**
 * Comprueba si un elemento coincide con el filtro de rol seleccionado.
 */
export function coincideFiltroRol(rolItem: unknown, filtroRol?: string | null): boolean {
  if (!filtroRol || filtroRol === FILTRO_ROL_TODOS) {
    return true;
  }
  const rolNorm = normalizarRol(rolItem).toUpperCase();
  const filtroNorm = normalizarRol(filtroRol).toUpperCase();
  if (!filtroNorm) return true;
  return rolNorm === filtroNorm;
}

/**
 * Comprueba si un elemento coincide con el filtro de etapa seleccionado.
 */
export function coincideFiltroEtapa(etapaItem: unknown, filtroEtapa?: string | null): boolean {
  if (!filtroEtapa || filtroEtapa === FILTRO_ETAPA_TODAS) {
    return true;
  }
  const numFiltro = normalizarEtapa(filtroEtapa);
  if (!numFiltro) return true;
  const numItem = typeof etapaItem === "string" ? normalizarEtapa(etapaItem) : null;
  return numItem === numFiltro;
}

/**
 * Filtra un listado aplicando intersección (AND) de etapa y rol.
 * Herramienta exclusivamente de presentación sobre datos ya autorizados por el servidor.
 */
export function filtrarInscriptosPorEtapaYRol<T extends ItemConRolYEtapa>(
  items: readonly T[],
  filtros: { etapa?: string | null; rol?: string | null },
): T[] {
  return items.filter(
    (item) =>
      coincideFiltroEtapa(item.etapa, filtros.etapa) &&
      coincideFiltroRol(item.rol, filtros.rol),
  );
}
