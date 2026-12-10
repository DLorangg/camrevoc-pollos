import type { MovimientoSaldo, PersonaCampamento } from "@/types/campamento";

export type IdentidadEstadoRavioles =
  | "COINCIDENCIA_DECLARADA"
  | "NO_ENCONTRADA"
  | "VERIFICADA_ADMIN"
  | "EXCEPCION_ADMIN";

export type EstadoPagoRavioles = "PENDIENTE" | "APROBADO" | "RECHAZADO" | "REVERTIDO";

export type EstadoRetiroRavioles = "PENDIENTE" | "RETIRADO";

export type TipoEventoRavioles =
  | "CREADO"
  | "IDENTIDAD_VERIFICADA"
  | "PERSONA_CREADA"
  | "IDENTIDAD_EXCEPCION_ADMIN"
  | "APROBADO"
  | "RECHAZADO"
  | "REVERTIDO"
  | "RETIRO_CONFIRMADO"
  | "RETIRO_ANULADO";

export interface RaviolesPedidoRow {
  id: string;
  created_at: string;
  updated_at: string;
  campania: string;
  envio_key: string;
  dni: string;
  persona_id: string | null;
  identidad_estado: IdentidadEstadoRavioles;
  identidad_verificada_por: string | null;
  identidad_verificada_at: string | null;
  identidad_excepcion_motivo: string | null;
  apellido: string;
  nombre: string;
  etapa: string | null;
  cajas_pollo: number;
  cajas_verdura: number;
  precio_caja: number;
  credito_caja: number;
  total_cajas: number;
  importe_total: number;
  credito_total: number;
  comprobante_path: string;
  comprobante_sha256: string;
  comprobante_bytes: number;
  comprobante_content_type: string;
  estado_pago: EstadoPagoRavioles;
  revisado_por: string | null;
  revisado_at: string | null;
  motivo_rechazo: string | null;
  movimiento_saldo_id: string | null;
  reversion_movimiento_id: string | null;
  revertido_por: string | null;
  revertido_at: string | null;
  motivo_reversion: string | null;
  estado_retiro: EstadoRetiroRavioles;
  retiro_registrado_por: string | null;
  retirado_at: string | null;
  retiro_observaciones: string | null;
}

export interface RaviolesPedidoEventoRow {
  id: number;
  created_at: string;
  pedido_id: string;
  tipo: TipoEventoRavioles;
  responsable: string;
  detalle: Record<string, unknown>;
}

/**
 * DTO público estricto para consulta de identidad por DNI en `/ravioles`.
 * Jamás expone UUID interno (`persona.id`), saldos ni movimientos financieros.
 */
export type AnimadorPadronPublicoDTO =
  | {
      encontrado: true;
      dni: string;
      nombre: string;
      apellido: string;
      etapa: string | null;
      identityToken: string;
    }
  | {
      encontrado: false;
      dni: string;
      identityToken: string;
    };

export interface RaviolesResumenCalculado {
  cajasPollo: number;
  cajasVerdura: number;
  totalCajas: number;
  precioCaja: number;
  creditoCaja: number;
  importeTotal: number;
  creditoTotal: number;
}

export interface RaviolesPedidoAdmin extends RaviolesPedidoRow {
  persona: PersonaCampamento | null;
  eventos: RaviolesPedidoEventoRow[];
  movimientoSaldo: MovimientoSaldo | null;
  reversionMovimiento: MovimientoSaldo | null;
  saldoDisponiblePersona: number | null;
  creditoRevertidoExternamente?: boolean;
}

export interface RaviolesMovimientoHistorialItem extends MovimientoSaldo {
  personaNombre: string;
  personaApellido: string;
  personaDni: string;
  personaEtapa: string | null;
  estaRevertido: boolean;
}

export interface MetricasRaviolesAdmin {
  totalPedidos: number;
  pedidosPendientesRevision: number;
  pedidosAprobados: number;
  pedidosRechazados: number;
  pedidosRevertidos: number;
  pedidosSinIdentidad: number;
  cajasPolloVendidas: number;
  cajasVerduraVendidas: number;
  totalCajasVendidas: number;
  cajasPolloAprobadas: number;
  cajasVerduraAprobadas: number;
  totalCajasAprobadas: number;
  recaudacionEsperada: number;
  recaudacionAprobada: number;
  creditosGenerados: number;
  creditosPendientes: number;
  cajasRetiradasPollo: number;
  cajasRetiradasVerdura: number;
  totalCajasRetiradas: number;
  pedidosAprobadosPendientesRetiro: number;
}

export interface FiltrosPedidosRavioles {
  busqueda: string;
  etapa: string;
  estadoPago: "TODOS" | EstadoPagoRavioles;
  identidadEstado: "TODOS" | IdentidadEstadoRavioles;
  estadoRetiro: "TODOS" | EstadoRetiroRavioles;
}

export interface RetiroAgrupadoAnimador {
  clave: string;
  personaId: string | null;
  dni: string;
  apellido: string;
  nombre: string;
  etapa: string | null;
  cajasPolloAprobadas: number;
  cajasVerduraAprobadas: number;
  totalCajasAprobadas: number;
  cajasRetiradas: number;
  pedidosAprobados: RaviolesPedidoAdmin[];
  pedidosPendientesPago: RaviolesPedidoAdmin[];
  todosRetirados: boolean;
}
