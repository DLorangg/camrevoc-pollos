import type { RolCampamento, RegimenAlimentario } from "@/config/campamento";

export type EstadoInscripcion = "ACTIVO" | "BAJA";
export type EstadoDevolucion = "PENDIENTE" | "REALIZADA";
export type MedioDevolucion = "EFECTIVO" | "TRANSFERENCIA" | "OTRO";

export interface InscriptoCampamento {
  id: string;
  created_at: string;
  apellido: string;
  nombre: string;
  dni: string;
  etapa: string;
  rol: RolCampamento;
  destino: string;
  tarifa: number;
  dificultad_pago: boolean;
  regimen_alimentario: RegimenAlimentario;
  detalle_alimentario: string | null;
  quiere_aportar: boolean;
  contacto_donacion: string | null;
  estado_inscripcion?: EstadoInscripcion;
  baja_at?: string | null;
  baja_por?: string | null;
  baja_motivo?: string | null;
}

export interface DevolucionCampamento {
  id: string;
  created_at: string;
  inscripto_id: string;
  monto: number;
  estado: EstadoDevolucion;
  medio_devolucion: MedioDevolucion;
  observaciones: string | null;
  creado_por: string;
  confirmado_por: string | null;
  confirmado_at: string | null;
}

export type EstadoPagoRegistro = "PENDIENTE" | "APROBADO" | "RECHAZADO";
export type SubidoPor = "FAMILIA" | "COORDINADOR";

export interface PagoCampamento {
  id: string;
  created_at: string;
  inscripto_id: string;
  monto: number;
  comprobante_url: string | null;
  observaciones: string | null;
  registrado_por: string;
  estado?: EstadoPagoRegistro;
  subido_por?: SubidoPor;
  contacto_telefono?: string | null;
  verificado_por?: string | null;
  verificado_at?: string | null;
  motivo_rechazo?: string | null;
  es_efectivo?: boolean;
  recibido_por?: string | null;
}

export type EstadoPagoParticipante = "PENDIENTE" | "PARCIAL" | "PAGADO";

export interface InscriptoConPagos extends InscriptoCampamento {
  pagos: PagoCampamento[];
  totalPagado: number;
  saldoRestante: number;
  estadoPago: EstadoPagoParticipante;
  devolucion?: DevolucionCampamento | null;
}

export interface PagoPendienteRevision extends PagoCampamento {
  inscripto: {
    id: string;
    nombre: string;
    apellido: string;
    dni: string;
    etapa: string;
  };
}

export type PagoRechazadoRevision = PagoPendienteRevision;

export interface MetricasEtapa {
  totalInscriptos: number;
  totalBajas: number;
  totalRecaudado: number;
  totalCobradoHistorico: number;
  totalDevuelto: number;
  totalDevolucionesPendientes: number;
  totalRecaudadoNeto: number;
  totalPresupuestado: number;
  porcentajeCobranza: number;
  pagosPendientesCount: number;
  pagosRechazadosCount: number;
  devolucionesPendientesCount: number;
}

// ─── Tipos para el Panel General de Campamentos (/campamento/admin-general) ───

export interface TelefonoInformado {
  telefono: string;
  fecha: string;
  pagoId: string;
}

export interface OtroInscriptoComprobante {
  inscriptoId: string;
  nombre: string;
  apellido: string;
  dni: string;
  etapa: string;
  destino: string;
  monto: number;
}

export interface InscriptoAdminGeneral extends InscriptoConPagos {
  /** Suma de pagos en estado PENDIENTE informados y aún no aprobados. */
  montoPendienteRevision: number;
  /** Último teléfono válido informado en un pago, con su fecha de registro. */
  ultimoTelefono: { telefono: string; fecha: string } | null;
  /** Historial completo de teléfonos informados en sus pagos (ordenados de más reciente a más antiguo). */
  historialTelefonos: TelefonoInformado[];
  /** Indica si alguno de sus comprobantes es compartido con otros inscriptos. */
  tieneComprobanteCompartido: boolean;
  /** Mapa de comprobante_url -> participantes vinculados a esa misma transferencia. */
  comprobantesCompartidosDetalle: Record<string, OtroInscriptoComprobante[]>;
}

export interface DesgloseMetricasCampamento {
  totalInscriptos: number;
  totalBajas: number;
  totalRecaudado: number;
  totalCobradoHistorico: number;
  totalDevuelto: number;
  totalDevolucionesPendientes: number;
  totalRecaudadoNeto: number;
  devolucionesPendientesCount: number;
  totalPresupuestado: number;
  totalSaldoPendiente: number;
  porcentajeCobranza: number;
  conteoPagados: number;
  conteoParciales: number;
  conteoPendientes: number;
}

export interface MetricasAdminGeneral {
  totalInscriptos: number;
  totalBajas: number;
  totalRecaudado: number;
  totalCobradoHistorico: number;
  totalDevuelto: number;
  totalDevolucionesPendientes: number;
  totalRecaudadoNeto: number;
  totalPresupuestado: number;
  totalSaldoPendiente: number;
  porcentajeCobranza: number;
  conteoPagados: number;
  conteoParciales: number;
  conteoPendientes: number;
  conteoDificultad: number;
  conteoConPagosRevision: number;
  totalMontoRevision: number;
  devolucionesPendientesCount: number;
  porDestino: Record<string, DesgloseMetricasCampamento>;
  porEtapa: Record<string, DesgloseMetricasCampamento>;
}

// ─── Tipos para Galerías Privadas de Comprobantes ────────────────────────────

export type EstadoGaleriaComprobantes = "ACTIVA" | "REVOCADA";

export interface GaleriaParticipanteResumen {
  inscriptoId: string;
  apellido: string;
  nombre: string;
  etapa: string;
  destino: string;
  cantidadComprobantes: number;
}

export interface GaleriaAdminResumen {
  id: string;
  slug: string;
  titulo: string;
  estado: EstadoGaleriaComprobantes;
  created_at: string;
  creada_por: string;
  revocada_at: string | null;
  revocada_por: string | null;
  totalParticipantes: number;
  totalComprobantes: number;
  participantes: GaleriaParticipanteResumen[];
}

export interface GaleriaPublicaComprobanteItem {
  itemId: string;
  monto: number;
  fechaPago: string | null;
  estadoPago: string;
  esEfectivo: boolean;
  esPdf: boolean;
  nombreArchivo: string;
}

export interface GaleriaPublicaGrupoParticipante {
  grupoKey: string;
  apellido: string;
  nombre: string;
  etapa: string;
  destino: string;
  comprobantes: GaleriaPublicaComprobanteItem[];
}

export interface GaleriaPublicaAutorizadaDTO {
  slug: string;
  titulo: string;
  createdAt: string;
  totalParticipantes: number;
  totalComprobantes: number;
  grupos: GaleriaPublicaGrupoParticipante[];
}


