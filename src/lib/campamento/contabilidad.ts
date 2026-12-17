/**
 * Reglas puras de contabilidad, bajas administrativas y devoluciones para Campamentos 2027.
 *
 * Separa estrictamente:
 * 1. Participantes activos (`estado_inscripcion !== "BAJA"`).
 * 2. Participantes dados de baja (`estado_inscripcion === "BAJA"`).
 * 3. Dinero cobrado históricamente (todos los pagos APROBADO o legados sin estado, activos + bajas).
 * 4. Dinero devuelto (devoluciones en estado REALIZADA).
 * 5. Dinero neto efectivamente retenido (`totalCobradoHistorico - totalDevuelto`).
 */

import type {
  DevolucionCampamento,
  EstadoPagoParticipante,
  InscriptoCampamento,
  PagoCampamento,
} from "@/types/campamento";

export function esInscriptoDadoDeBaja(
  inscripto: Pick<InscriptoCampamento, "estado_inscripcion"> | null | undefined,
): boolean {
  return inscripto?.estado_inscripcion === "BAJA";
}

export function esPagoAprobado(pago: Pick<PagoCampamento, "estado">): boolean {
  return pago.estado === "APROBADO" || !pago.estado;
}

export function esPagoBeca(
  pago: Pick<PagoCampamento, "origen_tipo" | "fondo_beca_movimiento_id">,
): boolean {
  return (
    pago.origen_tipo === "BECA_FONDO_ETAPA" ||
    Boolean(pago.fondo_beca_movimiento_id)
  );
}

export function calcularTotalAprobadoParticipante(pagos: PagoCampamento[]): number {
  return pagos
    .filter(esPagoAprobado)
    .reduce((sum, p) => sum + (Number(p.monto) || 0), 0);
}

export function calcularTotalBecaParticipante(pagos: PagoCampamento[]): number {
  return pagos
    .filter((p) => esPagoAprobado(p) && esPagoBeca(p))
    .reduce((sum, p) => sum + (Number(p.monto) || 0), 0);
}

export function calcularTotalReembolsableParticipante(pagos: PagoCampamento[]): number {
  return pagos
    .filter((p) => esPagoAprobado(p) && !esPagoBeca(p))
    .reduce((sum, p) => sum + (Number(p.monto) || 0), 0);
}

export function calcularEstadoPagoParticipante(
  totalPagado: number,
  tarifa: number,
): EstadoPagoParticipante {
  if (totalPagado >= tarifa && tarifa > 0) return "PAGADO";
  if (totalPagado > 0) return "PARCIAL";
  return "PENDIENTE";
}

export interface ResumenContableSeparado {
  totalActivos: number;
  totalBajas: number;
  totalRecaudadoActivos: number;
  totalCobradoHistorico: number;
  totalDevuelto: number;
  totalDevolucionesPendientes: number;
  devolucionesPendientesCount: number;
  totalRecaudadoNeto: number;
  totalPresupuestadoActivos: number;
  totalSaldoPendienteActivos: number;
  porcentajeCobranzaActivos: number;
}

export function calcularResumenContableSeparado(params: {
  inscriptos: Array<{
    estado_inscripcion?: InscriptoCampamento["estado_inscripcion"];
    tarifa: number;
    totalPagado: number;
    saldoRestante: number;
    devolucion?: DevolucionCampamento | null;
  }>;
}): ResumenContableSeparado {
  let totalActivos = 0;
  let totalBajas = 0;
  let totalRecaudadoActivos = 0;
  let totalCobradoHistorico = 0;
  let totalDevuelto = 0;
  let totalDevolucionesPendientes = 0;
  let devolucionesPendientesCount = 0;
  let totalPresupuestadoActivos = 0;
  let totalSaldoPendienteActivos = 0;

  for (const item of params.inscriptos) {
    const pagado = Number(item.totalPagado) || 0;
    totalCobradoHistorico += pagado;

    if (esInscriptoDadoDeBaja(item)) {
      totalBajas++;
    } else {
      totalActivos++;
      totalRecaudadoActivos += pagado;
      totalPresupuestadoActivos += Number(item.tarifa) || 0;
      totalSaldoPendienteActivos += Number(item.saldoRestante) || 0;
    }

    if (item.devolucion) {
      const montoDev = Number(item.devolucion.monto) || 0;
      if (item.devolucion.estado === "REALIZADA") {
        totalDevuelto += montoDev;
      } else if (item.devolucion.estado === "PENDIENTE") {
        totalDevolucionesPendientes += montoDev;
        devolucionesPendientesCount++;
      }
    }
  }

  const totalRecaudadoNeto = Math.max(0, totalCobradoHistorico - totalDevuelto);
  const porcentajeCobranzaActivos =
    totalPresupuestadoActivos > 0
      ? Math.round((totalRecaudadoActivos / totalPresupuestadoActivos) * 100)
      : 0;

  return {
    totalActivos,
    totalBajas,
    totalRecaudadoActivos,
    totalCobradoHistorico,
    totalDevuelto,
    totalDevolucionesPendientes,
    devolucionesPendientesCount,
    totalRecaudadoNeto,
    totalPresupuestadoActivos,
    totalSaldoPendienteActivos,
    porcentajeCobranzaActivos,
  };
}
