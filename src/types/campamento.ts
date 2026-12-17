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
  remera_entregada: boolean;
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

export type EstadoPagoRegistro = "PENDIENTE" | "APROBADO" | "RECHAZADO" | "REVERTIDO";
export type SubidoPor = "FAMILIA" | "COORDINADOR";
export type OrigenPagoCampamento = "REGULAR" | "BECA_FONDO_ETAPA";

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
  origen_tipo?: OrigenPagoCampamento;
  fondo_beca_movimiento_id?: string | null;
}

export type EstadoPagoParticipante = "PENDIENTE" | "PARCIAL" | "PAGADO";

export interface InscriptoConPagos extends InscriptoCampamento {
  pagos: PagoCampamento[];
  totalPagado: number;
  saldoRestante: number;
  estadoPago: EstadoPagoParticipante;
  devolucion?: DevolucionCampamento | null;
  /** Total aprobado cubierto con becas del fondo de etapa (retorna al fondo si hay BAJA). */
  montoBecaAprobado?: number;
  /** Total aprobado con dinero propio (genera devolución si hay BAJA). */
  montoReembolsable?: number;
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
  /** Saldo disponible (solo lectura) en el fondo de donaciones/becas de esta etapa. */
  saldoFondoEtapa?: number;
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

// ─── Tipos para Saldos a Favor por Persona e Importación de Ravioles ─────────

export type TipoMovimientoSaldo = "CREDITO" | "DEBITO";
export type CategoriaMovimientoSaldo =
  | "VENTA_RAVIOLES"
  | "CAMPAMENTO"
  | "DEVOLUCION"
  | "BUZOS"
  | "OTRO";

export interface PersonaCampamento {
  id: string;
  created_at: string;
  updated_at?: string;
  dni: string;
  apellido: string;
  nombre: string;
  etapa_referencia: string | null;
}

export interface MovimientoSaldo {
  id: string;
  created_at: string;
  persona_id: string;
  tipo: TipoMovimientoSaldo;
  importe: number;
  concepto: string;
  categoria: CategoriaMovimientoSaldo;
  responsable: string;
  referencia_origen: string | null;
  reversion_de_id: string | null;
  idempotency_key: string;
  metadata?: Record<string, unknown>;
}

export interface ResumenSaldoPersona {
  persona: PersonaCampamento;
  tieneInscripcionActiva: boolean;
  saldoDisponible: number;
  totalCreditos: number;
  totalDebitos: number;
  cantidadMovimientos: number;
  movimientos: MovimientoSaldo[];
  movimientosRevertidosIds: string[];
}

export type TipoErrorCargaSaldos =
  | "MIGRACION_PENDIENTE"
  | "PERMISOS"
  | "CONEXION"
  | "INESPERADO";

export type EstadoCoincidenciaRavioles =
  | "COINCIDENCIA_EXACTA"
  | "COINCIDENCIA_DUDOSA"
  | "ALTA_NUEVA_IDENTIDAD"
  | "MULTIPLE_REGISTRO_MISMO_DNI"
  | "EXCLUIDO_O_INVALIDO";

export type ModoIdentidadImportacionRavioles = "EXISTENTE" | "CREAR_PERSONA";

export interface DecisionFilaImportacionRavioles {
  /** Identificador determinista del registro (independiente del número de fila). */
  registroId: string;
  accion: "IMPORTAR" | "EXCLUIR";
  apellido?: string;
  nombre?: string;
  etapaReferencia?: string | null;
  motivo?: string;
}

export interface ManifiestoDecisionesRavioles {
  version: 1;
  periodo: string;
  generadoEn: string;
  decisiones: DecisionFilaImportacionRavioles[];
}

export interface FilaPreviewRavioles {
  /** Identificador determinista de la fila (independiente del orden físico del CSV). */
  registroId: string;
  /** Número de fila informativo en el archivo cargado (no interviene en claves ni hashes). */
  filaNumero: number;
  /** Ocurrencia canónica (1-indexed) dentro de registros con la misma huella base. */
  ocurrenciaCanonica: number;
  dniOriginal: string;
  dniNormalizado: string | null;
  nombreCsv: string;
  apellidoPropuesto: string;
  nombrePropuesto: string;
  etapaReferencia: string;
  etapaPropuesta: string | null;
  fechaRegistro: string | null;
  cajasVerdura: number | null;
  cajasPollo: number | null;
  totalCajas: number | null;
  montoTotalVenta: number | null;
  gananciaIndividual: number | null;
  estado: EstadoCoincidenciaRavioles;
  /** Modo de resolución de identidad en `public.personas` (null si excluido/inválido). */
  modoIdentidad: ModoIdentidadImportacionRavioles | null;
  motivo: string;
  personaId: string | null;
  personaNombreSistema: string | null;
  referenciaOrigen: string | null;
  idempotencyKey: string | null;
  yaAcreditado: boolean;
  /** true si el registro puede aprobarse/importarse (existente o alta de nueva identidad). */
  habilitadoParaImportar: boolean;
  /** true si viene preseleccionado por defecto en la vista previa. */
  seleccionablePorDefecto: boolean;
}

export interface PreviewImportacionRavioles {
  periodoDetectado: string;
  origenDescripcion: string;
  totalFilasLeidas: number;
  conteos: {
    coincidenciaExacta: number;
    coincidenciaDudosa: number;
    altaNuevaIdentidad: number;
    multipleRegistroMismoDni: number;
    excluidoOInvalido: number;
    yaAcreditados: number;
  };
  totalImporteExactas: number;
  totalImporteAltasNuevas: number;
  totalImporteDudosas: number;
  totalImporteMultiplesDni: number;
  totalImporteAcreditable: number;
  filas: FilaPreviewRavioles[];
}

// ─── Solicitudes de Pago de Campamento con Saldo a Favor (Migración 9) ───────

export type EstadoSolicitudPagoSaldo = "PENDIENTE" | "APROBADA" | "RECHAZADA" | "REVERTIDA";

export interface SolicitudSaldoPendientePublicaDTO {
  montoSaldo: number;
  montoComplemento: number;
  created_at: string;
}

/**
 * DTO público estrictamente acotado para consultar disponibilidad de saldo a favor
 * en `/campamento/pagos` (requiere `pagoToken` HMAC válido).
 * No expone `persona_id`, historial de movimientos, totales históricos de créditos/débitos
 * ni saldos excedentes por encima de la deuda actual del campamento.
 */
export interface DisponibilidadSaldoCampamentoDTO {
  tieneSaldoDisponible: boolean;
  /** Topeado en `min(saldoDisponibleNetoDePendientes, deudaActualCampamento)`. */
  saldoAplicableMaximo: number;
  /** true cuando el saldo aplicable cubre el 100% de la deuda actual del campamento. */
  cubreTotalidadDeuda: boolean;
  /** Remanente mínimo a abonar si se aplica todo `saldoAplicableMaximo`. */
  remanenteMinimo: number;
  deudaActual: number;
  solicitudesPendientes: SolicitudSaldoPendientePublicaDTO[];
  montoSaldoPendienteTotal: number;
}

export interface SolicitudPagoSaldoAdmin {
  id: string;
  created_at: string;
  updated_at: string;
  inscripto_id: string;
  persona_id: string;
  destino: string;
  etapa: string;
  tarifa_snapshot: number;
  deuda_snapshot: number;
  monto_saldo: number;
  monto_complemento: number;
  es_efectivo: boolean;
  recibido_por: string | null;
  comprobante_url: string | null;
  contacto_telefono: string | null;
  observaciones: string | null;
  estado: EstadoSolicitudPagoSaldo;
  saldo_movimiento_id: string | null;
  pago_saldo_id: string | null;
  pago_complemento_id: string | null;
  reversion_movimiento_id: string | null;
  resuelto_por: string | null;
  resuelto_at: string | null;
  motivo_rechazo: string | null;
  revertido_por: string | null;
  revertido_at: string | null;
  motivo_reversion: string | null;
  // Campos enriquecidos en servidor para Admin General
  inscriptoNombre: string;
  inscriptoApellido: string;
  inscriptoDni: string;
  inscriptoEstado: EstadoInscripcion;
  tieneDevolucion: boolean;
  montoPagosPendientesTradicionales: number;
  comprobanteSha256: string | null;
  comprobanteDuplicadoCount: number;
  deudaActualCampamento: number;
  saldoDisponibleActual: number;
  saldoSuficienteAhora: boolean;
}

// ─── Fondo de Donaciones / Becas por Etapa (Migración 10) ────────────────────

export type TipoMovimientoFondoEtapa = "INGRESO" | "EGRESO";
export type CategoriaMovimientoFondoEtapa =
  | "DONACION_MANUAL"
  | "EXCEDENTE_PAGO"
  | "ASIGNACION_BECA"
  | "REVERSION_BECA"
  | "REINTEGRO_BAJA"
  | "TRANSFERENCIA_ENTRADA"
  | "TRANSFERENCIA_SALIDA";

export interface FondoEtapaCatalogo {
  etapa: string;
  nombre_etapa: string;
  destino: string;
  created_at: string;
}

export interface MovimientoFondoEtapa {
  id: string;
  created_at: string;
  etapa: string;
  tipo: TipoMovimientoFondoEtapa;
  categoria: CategoriaMovimientoFondoEtapa;
  monto: number;
  concepto: string;
  responsable: string;
  donante_privado: string | null;
  nota_interna: string | null;
  comprobante_url: string | null;
  comprobante_sha256: string | null;
  inscripto_id: string | null;
  pago_origen_id: string | null;
  etapa_contraparte: string | null;
  transferencia_grupo_id: string | null;
  reversion_de_id: string | null;
  idempotency_key: string;
  metadata?: Record<string, unknown>;
  /** Campos enriquecidos solo para Admin General. */
  inscriptoNombreCompleto?: string | null;
  inscriptoDni?: string | null;
  inscriptoEstado?: EstadoInscripcion | null;
  yaRevertido?: boolean;
  tieneComprobanteConsultable?: boolean;
}

export interface ResumenFondoEtapa {
  etapa: string;
  nombreEtapa: string;
  destino: string;
  saldoDisponible: number;
  totalIngresos: number;
  totalEgresos: number;
  cantidadMovimientos: number;
}

export interface PagoPendienteConExcedenteAdmin {
  pagoId: string;
  created_at: string;
  inscriptoId: string;
  inscriptoApellido: string;
  inscriptoNombre: string;
  inscriptoDni: string;
  etapa: string;
  etapaNum: string;
  destino: string;
  tarifa: number;
  totalAprobadoActual: number;
  deudaActual: number;
  montoPago: number;
  montoAplicableCampamento: number;
  montoExcedenteFondo: number;
  esEfectivo: boolean;
  recibidoPor: string | null;
  tieneComprobante: boolean;
  observaciones: string | null;
}


