/**
 * Reglas puras de cálculo y validación para solicitudes de pago de Campamentos
 * utilizando saldo a favor (total o parcial con transferencia/efectivo complementaria).
 *
 * No realiza accesos a red ni DB; se reutiliza en servidor, frontend y tests.
 */

export const MAX_MONTO_PAGO_SALDO = 5_000_000;

export interface DesglosePagoConSaldo {
  deudaActual: number;
  saldoAplicableMaximo: number;
  montoSaldoAplicar: number;
  montoComplementoRecomendado: number;
  cubreTotalidadDeuda: boolean;
  requiereComprobante: boolean;
}

/**
 * Calcula el máximo de saldo a favor aplicable a una deuda puntual de campamento.
 * Nunca excede la deuda actual ni el saldo disponible neto de solicitudes pendientes.
 */
export function calcularSaldoAplicableMaximo(params: {
  saldoDisponibleReal: number;
  saldoComprometidoPendiente?: number;
  deudaActualCampamento: number;
}): {
  saldoNetoDisponible: number;
  saldoAplicableMaximo: number;
  cubreTotalidadDeuda: boolean;
  remanenteMinimo: number;
} {
  const saldoReal = Number.isFinite(params.saldoDisponibleReal)
    ? Math.max(0, Math.trunc(params.saldoDisponibleReal))
    : 0;
  const comprometido = Number.isFinite(params.saldoComprometidoPendiente ?? 0)
    ? Math.max(0, Math.trunc(params.saldoComprometidoPendiente ?? 0))
    : 0;
  const deuda = Number.isFinite(params.deudaActualCampamento)
    ? Math.max(0, Math.trunc(params.deudaActualCampamento))
    : 0;

  const saldoNetoDisponible = Math.max(0, saldoReal - comprometido);
  const saldoAplicableMaximo = Math.min(saldoNetoDisponible, deuda);
  const cubreTotalidadDeuda = deuda > 0 && saldoAplicableMaximo >= deuda;
  const remanenteMinimo = Math.max(0, deuda - saldoAplicableMaximo);

  return {
    saldoNetoDisponible,
    saldoAplicableMaximo,
    cubreTotalidadDeuda,
    remanenteMinimo,
  };
}

/**
 * Calcula el desglose reactivo (saldo a aplicar vs remanente a transferir)
 * para mostrar en la experiencia familiar y validar en servidor.
 */
export function calcularDesglosePagoConSaldo(params: {
  deudaActual: number;
  saldoAplicableMaximo: number;
  montoSaldoSolicitado: number;
  montoComplementoSolicitado: number;
}): DesglosePagoConSaldo {
  const deudaActual = Math.max(0, Math.trunc(Number(params.deudaActual) || 0));
  const saldoAplicableMaximo = Math.max(
    0,
    Math.min(Math.trunc(Number(params.saldoAplicableMaximo) || 0), deudaActual),
  );
  const montoSaldoAplicar = Math.max(
    0,
    Math.min(Math.trunc(Number(params.montoSaldoSolicitado) || 0), saldoAplicableMaximo),
  );
  const montoComplementoRecomendado = Math.max(0, deudaActual - montoSaldoAplicar);
  const complemento = Math.max(0, Math.trunc(Number(params.montoComplementoSolicitado) || 0));

  return {
    deudaActual,
    saldoAplicableMaximo,
    montoSaldoAplicar,
    montoComplementoRecomendado,
    cubreTotalidadDeuda: deudaActual > 0 && montoSaldoAplicar >= deudaActual,
    requiereComprobante: complemento > 0,
  };
}

export function validarMontosSolicitudPagoSaldo(params: {
  montoSaldo: unknown;
  montoComplemento: unknown;
  saldoAplicableMaximo?: number;
  deudaActual?: number;
}): { ok: true; montoSaldo: number; montoComplemento: number } | { ok: false; error: string } {
  const montoSaldo = Number(params.montoSaldo);
  if (
    !Number.isFinite(montoSaldo) ||
    !Number.isInteger(montoSaldo) ||
    montoSaldo <= 0 ||
    montoSaldo > MAX_MONTO_PAGO_SALDO
  ) {
    return {
      ok: false,
      error: "El importe de saldo a favor a aplicar debe ser un número entero positivo válido.",
    };
  }

  const montoComplemento = Number(params.montoComplemento ?? 0);
  if (
    !Number.isFinite(montoComplemento) ||
    !Number.isInteger(montoComplemento) ||
    montoComplemento < 0 ||
    montoComplemento > MAX_MONTO_PAGO_SALDO
  ) {
    return {
      ok: false,
      error: "El importe complementario a abonar debe ser un número entero mayor o igual a cero.",
    };
  }

  if (
    typeof params.saldoAplicableMaximo === "number" &&
    montoSaldo > params.saldoAplicableMaximo
  ) {
    return {
      ok: false,
      error: `El importe solicitado supera tu saldo aplicable disponible ($${params.saldoAplicableMaximo.toLocaleString("es-AR")}).`,
    };
  }

  if (
    typeof params.deudaActual === "number" &&
    montoSaldo + montoComplemento > params.deudaActual
  ) {
    return {
      ok: false,
      error: `La suma del saldo aplicado y el pago complementario ($${(montoSaldo + montoComplemento).toLocaleString("es-AR")}) supera la deuda pendiente del campamento ($${params.deudaActual.toLocaleString("es-AR")}).`,
    };
  }

  return { ok: true, montoSaldo, montoComplemento };
}
