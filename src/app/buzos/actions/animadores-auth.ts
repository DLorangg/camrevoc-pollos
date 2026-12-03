"use server";

import { createHmac, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";

const ANIMADORES_COOKIE = "buzos_animador_session";

/**
 * Código de acceso compartido de animadores. Sin fallback a `ADMIN_PASSWORD`:
 * si la variable no está configurada, se deniega el acceso.
 */
function getExpectedCode(): string | null {
  const p = process.env.BUZOS_ANIMADORES_PASSWORD;
  return p && p.trim() ? p.trim() : null;
}

/** Token de sesión HMAC-SHA256 derivado del código (cambiar el código invalida las sesiones). */
function buildSessionToken(code: string): string {
  return createHmac("sha256", code).update("buzos-animador-session-v1").digest("hex");
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export async function loginAnimadorBuzos(code: string): Promise<{ ok: boolean; error?: string }> {
  const expected = getExpectedCode();
  if (!expected) {
    return { ok: false, error: "El acceso de animadores no está configurado en el servidor." };
  }
  if (typeof code !== "string" || !safeEqual(code.trim(), expected)) {
    return { ok: false, error: "Código incorrecto." };
  }
  const jar = await cookies();
  jar.set(ANIMADORES_COOKIE, buildSessionToken(expected), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 8, // 8 horas
  });
  return { ok: true };
}

export async function logoutAnimadorBuzos(): Promise<void> {
  const jar = await cookies();
  jar.delete(ANIMADORES_COOKIE);
}

export async function verificarAnimadorBuzosSession(): Promise<boolean> {
  const expected = getExpectedCode();
  if (!expected) return false;
  const jar = await cookies();
  const value = jar.get(ANIMADORES_COOKIE)?.value;
  if (!value) return false;
  return safeEqual(value, buildSessionToken(expected));
}
