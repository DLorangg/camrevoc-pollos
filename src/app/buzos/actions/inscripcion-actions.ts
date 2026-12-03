"use server";

import { revalidatePath } from "next/cache";
import { createBuzosClient } from "@/lib/supabase/buzos";
import { TALLES_BUZO, PRECIO_BUZO } from "@/config/buzos-inscripcion";
import { verificarAnimadorBuzosSession } from "./animadores-auth";

export interface InscripcionBuzoInput {
  nombre: string;
  apellido: string;
  dni: string;
  talle: string;
}

export type InscripcionBuzoResult = { ok: true } | { ok: false; error: string };

const MAX_NOMBRE = 80;

export async function registrarInscripcionBuzo(
  input: InscripcionBuzoInput
): Promise<InscripcionBuzoResult> {
  // 1. Autorización: solo animadores con sesión válida.
  if (!(await verificarAnimadorBuzosSession())) {
    return { ok: false, error: "Acceso exclusivo para animadores. Ingresá con el código de acceso." };
  }

  // 2. Validación y normalización
  const nombre = String(input?.nombre ?? "").trim().replace(/\s+/g, " ");
  const apellido = String(input?.apellido ?? "").trim().replace(/\s+/g, " ");
  const dni = String(input?.dni ?? "").replace(/[.\s-]/g, "");
  const talle = String(input?.talle ?? "");

  if (!nombre || nombre.length > MAX_NOMBRE) return { ok: false, error: "Ingresá un nombre válido." };
  if (!apellido || apellido.length > MAX_NOMBRE) return { ok: false, error: "Ingresá un apellido válido." };
  if (!/^\d{7,9}$/.test(dni)) {
    return { ok: false, error: "El DNI debe tener entre 7 y 9 números." };
  }
  if (!(TALLES_BUZO as readonly string[]).includes(talle)) {
    return { ok: false, error: "Seleccioná un talle válido." };
  }

  // 3. Persistencia (el índice único sobre DNI es la garantía final contra duplicados)
  try {
    const supabase = createBuzosClient();
    const { error } = await supabase.from("buzos_inscripciones").insert({
      dni,
      nombre,
      apellido,
      talle,
      precio_unitario: PRECIO_BUZO,
    });

    if (error) {
      if (error.code === "23505") {
        return { ok: false, error: "Ya existe una inscripción registrada con ese DNI." };
      }
      console.error("[registrarInscripcionBuzo] Error al guardar:", { code: error.code, message: error.message });
      return {
        ok: false,
        error: "No se pudo registrar la inscripción. Verificá que la tabla buzos_inscripciones esté creada.",
      };
    }

    revalidatePath("/buzos/inscripcion");
    return { ok: true };
  } catch (err) {
    console.error("[registrarInscripcionBuzo] Error inesperado:", err instanceof Error ? err.message : "desconocido");
    return { ok: false, error: "Ocurrió un error inesperado al registrar la inscripción." };
  }
}
