import { createBuzosClient } from "@/lib/supabase/buzos";
import {
  OPCIONES_FRENTE,
  OPCIONES_ATRAS,
  OPCIONES_COLOR,
  type OpcionFrente,
  type OpcionAtras,
  type OpcionColor,
} from "@/config/buzos";

export interface ModeloGanador {
  totalVotos: number;
  frente: OpcionFrente;
  /** `null` cuando el frente ganador ya incluye frase (la espalda no corresponde). */
  atras: OpcionAtras | null;
  crvManga: boolean;
  color: OpcionColor;
}

/** Devuelve el id con más votos; ante empate, el que aparece primero en el catálogo. */
function ganador<T extends { id: string }>(catalogo: T[], votos: (string | null)[]): T | undefined {
  const cuenta = new Map<string, number>();
  for (const v of votos) if (v) cuenta.set(v, (cuenta.get(v) ?? 0) + 1);
  let mejor: T | undefined;
  let max = 0;
  for (const opcion of catalogo) {
    const n = cuenta.get(opcion.id) ?? 0;
    if (n > max) {
      max = n;
      mejor = opcion;
    }
  }
  return mejor;
}

/**
 * Calcula el modelo ganador real a partir de `buzos_votos` (solo lectura).
 * Mismos criterios que el panel `/buzos/admin`: cada categoría se computa de forma independiente.
 */
export async function obtenerModeloGanador(): Promise<
  { ok: true; modelo: ModeloGanador } | { ok: false; error: string }
> {
  try {
    const supabase = createBuzosClient();
    const { data, error } = await supabase.from("buzos_votos").select("frente, atras, crv_manga, color");
    if (error) {
      console.error("[obtenerModeloGanador] Error de consulta:", { code: error.code, message: error.message });
      return { ok: false, error: "No se pudo obtener el resultado de la votación." };
    }
    const votos = data ?? [];
    const frente = ganador(OPCIONES_FRENTE, votos.map((v) => v.frente));
    const color = ganador(OPCIONES_COLOR, votos.map((v) => v.color));
    if (!frente || !color) {
      return { ok: false, error: "Todavía no hay votos registrados." };
    }
    const atras = frente.tieneFrase ? null : (ganador(OPCIONES_ATRAS, votos.map((v) => v.atras)) ?? null);
    const si = votos.filter((v) => v.crv_manga).length;
    return {
      ok: true,
      modelo: { totalVotos: votos.length, frente, atras, crvManga: si > votos.length - si, color },
    };
  } catch (err) {
    console.error("[obtenerModeloGanador] Error inesperado:", err instanceof Error ? err.message : "desconocido");
    return { ok: false, error: "No se pudo obtener el resultado de la votación." };
  }
}
