"use server";

import { createCampamentoClient } from "@/lib/supabase/campamento";
import {
  COMPROBANTES_CAMPA_BUCKET,
  COMPROBANTE_SIGNED_URL_TTL_SECONDS,
  extraerPathComprobanteCampamento,
  extraerPathComprobanteFondoEtapa,
} from "@/lib/campamento/comprobante-storage";
import { getCampaSession } from "./coordinacion-auth";
import { verificarAdminGeneralSession } from "./admin-general-auth";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ETAPA_REGEX = /^([1-7])(?:(?:ra|da|ta|ma)(?:\s+etapa)?)?$/i;

export type ResultadoUrlFirmadaComprobante =
  | {
      ok: true;
      signedUrl: string;
      expiresInSeconds: number;
    }
  | {
      ok: false;
      error: string;
    };

function normalizarPagoId(pagoIdRaw: unknown): string | null {
  if (typeof pagoIdRaw !== "string") return null;
  const trimmed = pagoIdRaw.trim();
  if (!UUID_REGEX.test(trimmed)) return null;
  return trimmed;
}

function extraerEtapaNum(etapaRaw: unknown): string | null {
  if (typeof etapaRaw !== "string") return null;
  const match = etapaRaw.trim().match(ETAPA_REGEX);
  return match ? match[1] : null;
}

async function emitirUrlFirmadaDesdeReferencia(
  supabase: ReturnType<typeof createCampamentoClient>,
  comprobanteRef: unknown,
): Promise<ResultadoUrlFirmadaComprobante> {
  const storagePath = extraerPathComprobanteCampamento(
    comprobanteRef,
    process.env.NEXT_PUBLIC_CAMPAMENTO_SUPABASE_URL,
  );

  if (!storagePath) {
    return {
      ok: false,
      error: "La referencia del comprobante no es válida o no pertenece al bucket autorizado.",
    };
  }

  const { data, error } = await supabase.storage
    .from(COMPROBANTES_CAMPA_BUCKET)
    .createSignedUrl(storagePath, COMPROBANTE_SIGNED_URL_TTL_SECONDS);

  if (error || !data?.signedUrl) {
    return {
      ok: false,
      error: "No se pudo generar el enlace temporal del comprobante. Intentá nuevamente.",
    };
  }

  return {
    ok: true,
    signedUrl: data.signedUrl,
    expiresInSeconds: COMPROBANTE_SIGNED_URL_TTL_SECONDS,
  };
}

/**
 * Emite una URL firmada de lectura temporal (120 segundos) para un comprobante
 * perteneciente a la etapa autenticada del coordinador.
 *
 * Seguridad:
 * - Valida la sesión firmada de coordinación (`getCampaSession`) antes de consultar la DB.
 * - No acepta paths ni etapas enviadas desde el navegador: resuelve `pagos -> inscriptos`
 *   por `pagoId` en el servidor y verifica que la etapa del inscripto coincida exactamente
 *   con `session.etapaNum`.
 */
export async function obtenerUrlFirmadaComprobanteCoordinador(
  pagoIdRaw: string,
): Promise<ResultadoUrlFirmadaComprobante> {
  try {
    const session = await getCampaSession();
    if (!session) {
      return {
        ok: false,
        error: "Sesión no autorizada. Volvé a iniciar sesión.",
      };
    }

    const pagoId = normalizarPagoId(pagoIdRaw);
    if (!pagoId) {
      return {
        ok: false,
        error: "Identificador de pago inválido.",
      };
    }

    const supabase = createCampamentoClient();

    const { data: pago, error: pagoError } = await supabase
      .from("pagos")
      .select("id, inscripto_id, comprobante_url")
      .eq("id", pagoId)
      .maybeSingle();

    if (pagoError || !pago) {
      return {
        ok: false,
        error: "No se pudo localizar el pago solicitado.",
      };
    }

    const { data: inscripto, error: inscriptoError } = await supabase
      .from("inscriptos")
      .select("id, etapa")
      .eq("id", pago.inscripto_id)
      .maybeSingle();

    const etapaInscripto = extraerEtapaNum(inscripto?.etapa);
    if (inscriptoError || !inscripto || !etapaInscripto || etapaInscripto !== session.etapaNum) {
      return {
        ok: false,
        error: "No tenés permisos para consultar este comprobante.",
      };
    }

    if (!pago.comprobante_url) {
      return {
        ok: false,
        error: "Este pago no tiene un comprobante adjunto.",
      };
    }

    return await emitirUrlFirmadaDesdeReferencia(supabase, pago.comprobante_url);
  } catch (err) {
    console.error("[obtenerUrlFirmadaComprobanteCoordinador] Error:", err);
    return {
      ok: false,
      error: "Ocurrió un error al solicitar el comprobante.",
    };
  }
}

/**
 * Emite una URL firmada de lectura temporal (120 segundos) para cualquier comprobante
 * consultado desde el panel autenticado de Tesorería / Admin General.
 *
 * Seguridad:
 * - Valida la sesión firmada administrativa (`verificarAdminGeneralSession`) antes de consultar la DB.
 * - Nunca firma paths arbitrarios del cliente: siempre busca `pagos.comprobante_url` por `pagoId`.
 */
export async function obtenerUrlFirmadaComprobanteAdminGeneral(
  pagoIdRaw: string,
): Promise<ResultadoUrlFirmadaComprobante> {
  try {
    const isAdmin = await verificarAdminGeneralSession();
    if (!isAdmin) {
      return {
        ok: false,
        error: "Sesión administrativa no autorizada. Volvé a iniciar sesión.",
      };
    }

    const pagoId = normalizarPagoId(pagoIdRaw);
    if (!pagoId) {
      return {
        ok: false,
        error: "Identificador de pago inválido.",
      };
    }

    const supabase = createCampamentoClient();

    const { data: pago, error: pagoError } = await supabase
      .from("pagos")
      .select("id, comprobante_url")
      .eq("id", pagoId)
      .maybeSingle();

    if (pagoError || !pago) {
      return {
        ok: false,
        error: "No se pudo localizar el pago solicitado.",
      };
    }

    if (!pago.comprobante_url) {
      return {
        ok: false,
        error: "Este pago no tiene un comprobante adjunto.",
      };
    }

    return await emitirUrlFirmadaDesdeReferencia(supabase, pago.comprobante_url);
  } catch (err) {
    console.error("[obtenerUrlFirmadaComprobanteAdminGeneral] Error:", err);
    return {
      ok: false,
      error: "Ocurrió un error al solicitar el comprobante.",
    };
  }
}

/**
 * Emite una URL firmada temporal (120s) para el comprobante complementario de una
 * solicitud de pago de campamento con saldo a favor (solo Admin General).
 */
export async function obtenerUrlFirmadaComprobanteSolicitudSaldo(
  solicitudIdRaw: string,
): Promise<ResultadoUrlFirmadaComprobante> {
  try {
    const isAdmin = await verificarAdminGeneralSession();
    if (!isAdmin) {
      return {
        ok: false,
        error: "Sesión administrativa no autorizada. Volvé a iniciar sesión.",
      };
    }

    const solicitudId = normalizarPagoId(solicitudIdRaw);
    if (!solicitudId) {
      return {
        ok: false,
        error: "Identificador de solicitud inválido.",
      };
    }

    const supabase = createCampamentoClient();

    const { data: solicitud, error: solError } = await supabase
      .from("solicitudes_pago_saldo")
      .select("id, comprobante_url")
      .eq("id", solicitudId)
      .maybeSingle();

    if (solError || !solicitud) {
      return {
        ok: false,
        error: "No se pudo localizar la solicitud indicada.",
      };
    }

    if (!solicitud.comprobante_url) {
      return {
        ok: false,
        error: "Esta solicitud fue abonada íntegramente con saldo y no tiene comprobante adjunto.",
      };
    }

    return await emitirUrlFirmadaDesdeReferencia(supabase, solicitud.comprobante_url);
  } catch (err) {
    console.error("[obtenerUrlFirmadaComprobanteSolicitudSaldo] Error:", err);
    return {
      ok: false,
      error: "Ocurrió un error al solicitar el comprobante.",
    };
  }
}

/**
 * Emite una URL firmada temporal (120s) para el comprobante privado de un movimiento
 * del Fondo de Donaciones / Becas por Etapa (EXCLUSIVO Admin General / Tesorería).
 *
 * - Para donaciones manuales (`DONACION_MANUAL`): lee `fondos_etapa_movimientos.comprobante_url`
 *   bajo el prefijo aislado `fondos-etapa/`.
 * - Para excedentes (`EXCEDENTE_PAGO`): resuelve `comprobante_url` desde `public.pagos`
 *   usando `pago_origen_id` (sin duplicar la URL en `fondos_etapa_movimientos`).
 */
export async function obtenerUrlFirmadaComprobanteFondoEtapa(
  movimientoIdRaw: string,
): Promise<ResultadoUrlFirmadaComprobante> {
  try {
    const isAdmin = await verificarAdminGeneralSession();
    if (!isAdmin) {
      return {
        ok: false,
        error: "Sesión administrativa no autorizada. Volvé a iniciar sesión.",
      };
    }

    const movimientoId = normalizarPagoId(movimientoIdRaw);
    if (!movimientoId) {
      return {
        ok: false,
        error: "Identificador de movimiento inválido.",
      };
    }

    const supabase = createCampamentoClient();

    const { data: mov, error: movError } = await supabase
      .from("fondos_etapa_movimientos")
      .select("id, comprobante_url, pago_origen_id")
      .eq("id", movimientoId)
      .maybeSingle();

    if (movError || !mov) {
      return {
        ok: false,
        error: "No se pudo localizar el movimiento solicitado.",
      };
    }

    let comprobanteRef: unknown = mov.comprobante_url;

    if (!comprobanteRef && mov.pago_origen_id) {
      const { data: pagoOrigen, error: pagoErr } = await supabase
        .from("pagos")
        .select("id, comprobante_url")
        .eq("id", mov.pago_origen_id)
        .maybeSingle();

      if (pagoErr || !pagoOrigen) {
        return {
          ok: false,
          error: "No se pudo localizar el pago origen del comprobante.",
        };
      }
      comprobanteRef = pagoOrigen.comprobante_url;
    }

    if (!comprobanteRef) {
      return {
        ok: false,
        error: "Este movimiento no tiene un comprobante adjunto.",
      };
    }

    const storagePath = extraerPathComprobanteFondoEtapa(
      comprobanteRef,
      process.env.NEXT_PUBLIC_CAMPAMENTO_SUPABASE_URL,
    );

    if (!storagePath) {
      return {
        ok: false,
        error: "La referencia del comprobante no es válida o no pertenece al bucket autorizado.",
      };
    }

    const { data, error } = await supabase.storage
      .from(COMPROBANTES_CAMPA_BUCKET)
      .createSignedUrl(storagePath, COMPROBANTE_SIGNED_URL_TTL_SECONDS);

    if (error || !data?.signedUrl) {
      return {
        ok: false,
        error: "No se pudo generar el enlace temporal del comprobante. Intentá nuevamente.",
      };
    }

    return {
      ok: true,
      signedUrl: data.signedUrl,
      expiresInSeconds: COMPROBANTE_SIGNED_URL_TTL_SECONDS,
    };
  } catch (err) {
    console.error("[obtenerUrlFirmadaComprobanteFondoEtapa] Error:", err);
    return {
      ok: false,
      error: "Ocurrió un error al solicitar el comprobante.",
    };
  }
}
