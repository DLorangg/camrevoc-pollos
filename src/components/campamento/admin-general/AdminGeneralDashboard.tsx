"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Users,
  DollarSign,
  TrendingUp,
  Search,
  LogOut,
  AlertTriangle,
  FileSpreadsheet,
  Loader2,
  ChevronLeft,
  ShieldCheck,
  CheckCircle,
  Clock,
  Eye,
  Images,
  UserMinus,
  Wallet,
  HeartHandshake,
} from "lucide-react";
import type {
  GaleriaAdminResumen,
  InscriptoAdminGeneral,
  MetricasAdminGeneral,
  MovimientoFondoEtapa,
  PagoPendienteConExcedenteAdmin,
  ResumenFondoEtapa,
  ResumenSaldoPersona,
  SolicitudPagoSaldoAdmin,
  TipoErrorCargaSaldos,
} from "@/types/campamento";
import { formatPrecio } from "@/config/campamento";
import { logoutAdminGeneral } from "@/app/campamento/actions/admin-general-auth";
import { exportarCampamentoExcelAction } from "@/app/campamento/actions/admin-general-actions";
import FichaInscriptoModal from "./FichaInscriptoModal";
import GenerarGaleriaModal from "./GenerarGaleriaModal";
import GaleriasPrivadasSection from "./GaleriasPrivadasSection";
import SaldosFavorSection from "./SaldosFavorSection";
import SolicitudesPagoSaldoSection from "./SolicitudesPagoSaldoSection";
import FondosEtapaSection from "./FondosEtapaSection";
import { normalizarEtapa } from "@/config/campamento-coordinadores";
import {
  FILTRO_ROL_TODOS,
  coincideFiltroRol,
  contarInscriptosPorRol,
  obtenerRolesDisponibles,
} from "@/lib/campamento/filtros-inscriptos";
import { calcularResumenContableSeparado } from "@/lib/campamento/contabilidad";

interface AdminGeneralDashboardProps {
  inscriptos: InscriptoAdminGeneral[];
  inscriptosBaja?: InscriptoAdminGeneral[];
  metricas: MetricasAdminGeneral;
  galerias?: GaleriaAdminResumen[];
  saldosResumenes?: ResumenSaldoPersona[];
  saldosTotales?: {
    totalPersonas: number;
    personasConSaldoPositivo: number;
    totalCreditos: number;
    totalDebitos: number;
    saldoDisponibleTotal: number;
  };
  saldosMigracionPendiente?: boolean;
  saldosError?: string | null;
  saldosErrorTipo?: TipoErrorCargaSaldos | null;
  solicitudesSaldo?: SolicitudPagoSaldoAdmin[];
  solicitudesSaldoMigracionPendiente?: boolean;
  solicitudesSaldoError?: string | null;
  solicitudesSaldoErrorTipo?: TipoErrorCargaSaldos | null;
  fondosResumenesPorEtapa?: ResumenFondoEtapa[];
  fondosMovimientos?: MovimientoFondoEtapa[];
  fondosPagosConExcedente?: PagoPendienteConExcedenteAdmin[];
  fondosSaldoTotalGlobal?: number;
  fondosMigracionPendiente?: boolean;
  fondosError?: string | null;
  fondosErrorTipo?: TipoErrorCargaSaldos | null;
}

type TabAdminGeneral =
  | "NOMINA"
  | "GALERIAS"
  | "BAJAS"
  | "SALDOS"
  | "SOLICITUDES_SALDO"
  | "FONDOS_ETAPA";

type FiltroDestino = "TODOS" | "Junín" | "Regina";
type ExportColumn =
  | "apellido"
  | "nombre"
  | "dni"
  | "destino"
  | "etapa"
  | "rol"
  | "tarifa"
  | "totalPagado"
  | "saldoRestante"
  | "estadoPago"
  | "montoPendienteRevision"
  | "dificultadPago"
  | "regimenAlimentario"
  | "detalleAlimentario"
  | "ultimoTelefono"
  | "fechaUltimoTelefono"
  | "quiereAportar"
  | "contactoDonacion";
type PerfilExportacion = "rendicion" | "administrativa" | "personalizada";

const COLUMNAS_EXPORTACION: { key: ExportColumn; label: string }[] = [
  { key: "apellido", label: "Apellido" },
  { key: "nombre", label: "Nombre" },
  { key: "dni", label: "DNI" },
  { key: "destino", label: "Campamento" },
  { key: "etapa", label: "Etapa" },
  { key: "rol", label: "Rol" },
  { key: "tarifa", label: "Tarifa base" },
  { key: "totalPagado", label: "Total abonado (aprobado)" },
  { key: "saldoRestante", label: "Saldo pendiente" },
  { key: "estadoPago", label: "Estado contable" },
  { key: "montoPendienteRevision", label: "Pagos en revisión ($)" },
  { key: "dificultadPago", label: "Dificultad de pago" },
  { key: "regimenAlimentario", label: "Régimen alimentario" },
  { key: "detalleAlimentario", label: "Detalle alimentario" },
  { key: "ultimoTelefono", label: "Último teléfono informado" },
  { key: "fechaUltimoTelefono", label: "Fecha último teléfono" },
  { key: "quiereAportar", label: "Quiere aportar" },
  { key: "contactoDonacion", label: "Contacto donación" },
];
const COLUMNAS_RENDICION: ExportColumn[] = ["apellido","nombre","dni","destino","etapa","estadoPago","totalPagado"];
const COLUMNAS_ADMINISTRATIVAS: ExportColumn[] = ["apellido", "nombre", "dni", "destino", "etapa", "rol", "tarifa", "totalPagado", "saldoRestante", "estadoPago", "montoPendienteRevision", "dificultadPago", "regimenAlimentario", "detalleAlimentario", "ultimoTelefono", "fechaUltimoTelefono", "quiereAportar", "contactoDonacion"];
const STORAGE_EXPORTACION = "camrevoc-admin-general-exportacion-v1";
type FiltroEstadoPago =
  | "TODOS"
  | "PAGADOS"
  | "PARCIALES"
  | "PENDIENTES"
  | "DIFICULTAD"
  | "REVISION"
  | "COMPARTIDO";

const ETAPAS_JUNIN = ["1ra", "2da", "3ra", "6ta", "7ma"];
const ETAPAS_REGINA = ["4ta", "5ta"];
const TODAS_ETAPAS = ["1ra", "2da", "3ra", "4ta", "5ta", "6ta", "7ma"];

export default function AdminGeneralDashboard({
  inscriptos,
  inscriptosBaja = [],
  metricas: metricasIniciales,
  galerias = [],
  saldosResumenes = [],
  saldosTotales = {
    totalPersonas: 0,
    personasConSaldoPositivo: 0,
    totalCreditos: 0,
    totalDebitos: 0,
    saldoDisponibleTotal: 0,
  },
  saldosMigracionPendiente = false,
  saldosError = null,
  saldosErrorTipo = null,
  solicitudesSaldo = [],
  solicitudesSaldoMigracionPendiente = false,
  solicitudesSaldoError = null,
  solicitudesSaldoErrorTipo = null,
  fondosResumenesPorEtapa = [],
  fondosMovimientos = [],
  fondosPagosConExcedente = [],
  fondosSaldoTotalGlobal = 0,
  fondosMigracionPendiente = false,
  fondosError = null,
  fondosErrorTipo = null,
}: AdminGeneralDashboardProps) {
  const solicitudesSaldoPendientesCount = useMemo(
    () => solicitudesSaldo.filter((s) => s.estado === "PENDIENTE").length,
    [solicitudesSaldo],
  );
  const router = useRouter();

  // Pestaña activa
  const [tabActual, setTabActual] = useState<TabAdminGeneral>("NOMINA");

  // Estados de navegación y filtros
  const [destino, setDestino] = useState<FiltroDestino>("TODOS");
  const [etapa, setEtapa] = useState<string>("TODAS");
  const [filtroRol, setFiltroRol] = useState<string>(FILTRO_ROL_TODOS);
  const [filtroEstado, setFiltroEstado] = useState<FiltroEstadoPago[]>([]);
  const [busqueda, setBusqueda] = useState<string>("");

  // Selección múltiple para galerías privadas y exportación dirigida
  const [seleccionadosIds, setSeleccionadosIds] = useState<Set<string>>(() => new Set());
  const [mostrarModalGaleria, setMostrarModalGaleria] = useState(false);

  // Ficha individual
  const [inscriptoFichaId, setInscriptoFichaId] = useState<string | null>(null);

  // Estados de acciones
  const [isLoggingOut, startLogout] = useTransition();
  const [isExporting, setIsExporting] = useState(false);
  const [mostrarConfigExportacion, setMostrarConfigExportacion] = useState(false);
  const [perfilExportacion, setPerfilExportacion] = useState<PerfilExportacion>("rendicion");
  const [columnasExportacion, setColumnasExportacion] = useState<ExportColumn[]>(COLUMNAS_RENDICION);
  const [configExportacionCargada, setConfigExportacionCargada] = useState(false);

  useEffect(() => {
    try {
      const guardada = window.localStorage.getItem(STORAGE_EXPORTACION);
      if (guardada) {
        const config = JSON.parse(guardada) as { perfil?: PerfilExportacion; columnas?: string[] };
        const validas = Array.isArray(config.columnas)
          ? config.columnas.filter((col): col is ExportColumn => COLUMNAS_EXPORTACION.some((item) => item.key === col))
          : [];
        if (config.perfil === "rendicion" || config.perfil === "administrativa" || config.perfil === "personalizada") {
          setPerfilExportacion(config.perfil);
        }
        if (validas.length > 0) setColumnasExportacion(validas);
      }
    } catch {
      window.localStorage.removeItem(STORAGE_EXPORTACION);
    } finally {
      setConfigExportacionCargada(true);
    }
  }, []);

  useEffect(() => {
    if (!configExportacionCargada) return;
    window.localStorage.setItem(STORAGE_EXPORTACION, JSON.stringify({ perfil: perfilExportacion, columnas: columnasExportacion }));
  }, [configExportacionCargada, perfilExportacion, columnasExportacion]);

  const seleccionarPerfilExportacion = (perfil: PerfilExportacion) => {
    setPerfilExportacion(perfil);
    if (perfil === "rendicion") setColumnasExportacion(COLUMNAS_RENDICION);
    if (perfil === "administrativa") setColumnasExportacion(COLUMNAS_ADMINISTRATIVAS);
  };

  const alternarColumnaExportacion = (columna: ExportColumn) => {
    setPerfilExportacion("personalizada");
    setColumnasExportacion((actuales) =>
      actuales.includes(columna) ? actuales.filter((item) => item !== columna) : [...actuales, columna],
    );
  };
  const [exportNotice, setExportNotice] = useState<{
    tipo: "error" | "info" | "success";
    mensaje: string;
  } | null>(null);

  const handleLogout = () => {
    startLogout(async () => {
      await logoutAdminGeneral();
      router.push("/campamento/admin-general/login");
      router.refresh();
    });
  };

  // Etapas disponibles según campamento seleccionado
  const etapasDisponibles = useMemo(() => {
    if (destino === "Junín") return ETAPAS_JUNIN;
    if (destino === "Regina") return ETAPAS_REGINA;
    return TODAS_ETAPAS;
  }, [destino]);

  // Al cambiar de destino, resetear etapa si no pertenece
  const handleCambioDestino = (nuevoDestino: FiltroDestino) => {
    setDestino(nuevoDestino);
    if (nuevoDestino === "Junín" && !ETAPAS_JUNIN.includes(etapa)) {
      setEtapa("TODAS");
    } else if (nuevoDestino === "Regina" && !ETAPAS_REGINA.includes(etapa)) {
      setEtapa("TODAS");
    }
  };

  // Roles reales disponibles en los datos recibidos (sin inventar valores)
  const rolesDisponibles = useMemo(
    () => obtenerRolesDisponibles(inscriptos),
    [inscriptos],
  );

  // Conteo por rol dentro del ámbito actual de Destino + Etapa
  const conteoPorRolEnAmbito = useMemo(() => {
    const enAmbito = inscriptos.filter((item) => {
      if (destino !== "TODOS" && item.destino !== destino) return false;
      if (etapa !== "TODAS") {
        const numEtapa = normalizarEtapa(etapa);
        if (numEtapa && normalizarEtapa(item.etapa) !== numEtapa) return false;
      }
      return true;
    });
    return contarInscriptosPorRol(enAmbito);
  }, [inscriptos, destino, etapa]);

  const cantidadFiltrosActivos = useMemo(() => {
    let count = 0;
    if (destino !== "TODOS") count++;
    if (etapa !== "TODAS") count++;
    if (filtroRol !== FILTRO_ROL_TODOS) count++;
    if (filtroEstado.length > 0) count++;
    if (busqueda.trim().length > 0) count++;
    return count;
  }, [destino, etapa, filtroRol, filtroEstado, busqueda]);

  const limpiarTodosLosFiltros = () => {
    setDestino("TODOS");
    setEtapa("TODAS");
    setFiltroRol(FILTRO_ROL_TODOS);
    setFiltroEstado([]);
    setBusqueda("");
  };

  // Inscriptos filtrados en tiempo real
  const inscriptosFiltrados = useMemo(() => {
    return inscriptos.filter((item) => {
      // 1. Filtro Destino
      if (destino !== "TODOS" && item.destino !== destino) {
        return false;
      }

      // 2. Filtro Etapa
      if (etapa !== "TODAS") {
        const numEtapa = normalizarEtapa(etapa);
        if (numEtapa && normalizarEtapa(item.etapa) !== numEtapa) {
          return false;
        }
      }

      // 3. Filtro Rol (intersección AND con etapa y demás filtros)
      if (!coincideFiltroRol(item.rol, filtroRol)) {
        return false;
      }

      // 4. Los estados seleccionados se combinan con OR.
      const coincideEstado =
        filtroEstado.length === 0 ||
        filtroEstado.some((estado) => {
          if (estado === "PAGADOS") return item.estadoPago === "PAGADO";
          if (estado === "PARCIALES") return item.estadoPago === "PARCIAL";
          if (estado === "PENDIENTES") return item.estadoPago === "PENDIENTE";
          if (estado === "DIFICULTAD") return item.dificultad_pago;
          if (estado === "REVISION") return item.montoPendienteRevision > 0;
          if (estado === "COMPARTIDO") return item.tieneComprobanteCompartido;
          return false;
        });
      if (!coincideEstado) return false;

      // 5. Búsqueda por texto (Nombre, Apellido, DNI, Teléfono)
      if (busqueda.trim().length > 0) {
        const q = busqueda.trim().toLowerCase();
        const qDigits = q.replace(/\D/g, "");
        const nombreCompleto = `${item.nombre} ${item.apellido}`.toLowerCase();
        const apellidoPrimero = `${item.apellido} ${item.nombre}`.toLowerCase();
        const tel = item.ultimoTelefono?.telefono.replace(/\D/g, "") || "";

        const match =
          nombreCompleto.includes(q) ||
          apellidoPrimero.includes(q) ||
          (qDigits.length >= 1 && item.dni.replace(/\D/g, "").includes(qDigits)) ||
          (qDigits.length >= 4 && tel.includes(qDigits));

        if (!match) return false;
      }

      return true;
    });
  }, [inscriptos, destino, etapa, filtroRol, filtroEstado, busqueda]);

  // Métricas reactivas del conjunto actualmente filtrado por Destino y Etapa
  const metricasVista = useMemo(() => {
    // Si no hay filtros aplicados, usar métricas precálculadas
    if (destino === "TODOS" && etapa === "TODAS") {
      return {
        totalInscriptos: metricasIniciales.totalInscriptos,
        totalBajas: metricasIniciales.totalBajas,
        totalRecaudado: metricasIniciales.totalRecaudadoNeto,
        totalCobradoHistorico: metricasIniciales.totalCobradoHistorico,
        totalDevuelto: metricasIniciales.totalDevuelto,
        totalDevolucionesPendientes: metricasIniciales.totalDevolucionesPendientes,
        totalPresupuestado: metricasIniciales.totalPresupuestado,
        totalSaldoPendiente: metricasIniciales.totalSaldoPendiente,
        porcentajeCobranza: metricasIniciales.porcentajeCobranza,
        conteoPagados: metricasIniciales.conteoPagados,
        conteoParciales: metricasIniciales.conteoParciales,
        conteoPendientes: metricasIniciales.conteoPendientes,
        conteoDificultad: metricasIniciales.conteoDificultad,
        conteoConPagosRevision: metricasIniciales.conteoConPagosRevision,
        totalMontoRevision: metricasIniciales.totalMontoRevision,
      };
    }

    const perteneceAlAmbito = (item: InscriptoAdminGeneral) => {
      if (destino !== "TODOS" && item.destino !== destino) return false;
      if (etapa !== "TODAS") {
        const numEtapa = normalizarEtapa(etapa);
        if (numEtapa && normalizarEtapa(item.etapa) !== numEtapa) return false;
      }
      return true;
    };

    const activosAmbito = inscriptos.filter(perteneceAlAmbito);
    const bajasAmbito = inscriptosBaja.filter(perteneceAlAmbito);
    const resumen = calcularResumenContableSeparado({
      inscriptos: [...activosAmbito, ...bajasAmbito],
    });

    let conteoPagados = 0;
    let conteoParciales = 0;
    let conteoPendientes = 0;
    let conteoDificultad = 0;
    let conteoConPagosRevision = 0;
    let totalMontoRevision = 0;

    for (const item of activosAmbito) {
      if (item.estadoPago === "PAGADO") conteoPagados++;
      else if (item.estadoPago === "PARCIAL") conteoParciales++;
      else conteoPendientes++;

      if (item.dificultad_pago) conteoDificultad++;
      if (item.montoPendienteRevision > 0) {
        conteoConPagosRevision++;
        totalMontoRevision += item.montoPendienteRevision;
      }
    }

    return {
      totalInscriptos: resumen.totalActivos,
      totalBajas: resumen.totalBajas,
      totalRecaudado: resumen.totalRecaudadoNeto,
      totalCobradoHistorico: resumen.totalCobradoHistorico,
      totalDevuelto: resumen.totalDevuelto,
      totalDevolucionesPendientes: resumen.totalDevolucionesPendientes,
      totalPresupuestado: resumen.totalPresupuestadoActivos,
      totalSaldoPendiente: resumen.totalSaldoPendienteActivos,
      porcentajeCobranza: resumen.porcentajeCobranzaActivos,
      conteoPagados,
      conteoParciales,
      conteoPendientes,
      conteoDificultad,
      conteoConPagosRevision,
      totalMontoRevision,
    };
  }, [inscriptos, inscriptosBaja, destino, etapa, metricasIniciales]);

  // Selección múltiple helpers
  const toggleSeleccion = (id: string) => {
    setSeleccionadosIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const todosFiltradosSeleccionados =
    inscriptosFiltrados.length > 0 &&
    inscriptosFiltrados.every((item) => seleccionadosIds.has(item.id));

  const toggleSeleccionarTodosFiltrados = () => {
    setSeleccionadosIds((prev) => {
      const next = new Set(prev);
      if (todosFiltradosSeleccionados) {
        for (const item of inscriptosFiltrados) {
          next.delete(item.id);
        }
      } else {
        for (const item of inscriptosFiltrados) {
          next.add(item.id);
        }
      }
      return next;
    });
  };

  const limpiarSeleccion = () => {
    setSeleccionadosIds(new Set());
  };

  const inscriptosSeleccionadosLista = useMemo(
    () => inscriptos.filter((item) => seleccionadosIds.has(item.id)),
    [inscriptos, seleccionadosIds],
  );

  // Manejo de Exportación a Excel (con o sin galería privada)
  const ejecutarDescargaExcel = async (opcionesExtra?: {
    galeriaUrl?: string;
    inscriptoIds?: string[];
  }) => {
    setExportNotice(null);
    setIsExporting(true);

    try {
      const res = await exportarCampamentoExcelAction({
        destino: destino === "TODOS" ? undefined : destino,
        etapa: etapa === "TODAS" ? undefined : etapa,
        rol: filtroRol === FILTRO_ROL_TODOS ? undefined : filtroRol,
        estadoPago: filtroEstado.length > 0 ? filtroEstado : undefined,
        busqueda: busqueda.trim() || undefined,
        columnas: columnasExportacion,
        inscriptoIds: opcionesExtra?.inscriptoIds,
        galeriaUrl: opcionesExtra?.galeriaUrl,
      });

      if (!res.ok) {
        setExportNotice({
          tipo: "error",
          mensaje: res.error || "No se pudo generar el archivo de exportación.",
        });
        return;
      }

      if (!res.total || res.total === 0 || !res.base64) {
        setExportNotice({
          tipo: "info",
          mensaje: "No hay inscriptos que coincidan con los filtros seleccionados para exportar.",
        });
        return;
      }

      // Descarga directa desde el navegador
      const binaryString = window.atob(res.base64);
      const len = binaryString.length;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        bytes[i] = binaryString.charCodeAt(i);
      }
      const blob = new Blob([bytes], {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = res.filename || "campamentos-2027-inscriptos.xlsx";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);

      setExportNotice({
        tipo: "success",
        mensaje: opcionesExtra?.galeriaUrl
          ? `Se exportaron ${res.total} inscriptos con enlace a la galería privada (sin contraseña) en ${res.filename}.`
          : `Se exportaron ${res.total} inscriptos correctamente a ${res.filename}.`,
      });
      setMostrarConfigExportacion(false);
    } catch (err) {
      console.error("[handleExportarExcel] Error:", err);
      setExportNotice({
        tipo: "error",
        mensaje: "Ocurrió un error inesperado al descargar el archivo Excel.",
      });
    } finally {
      setIsExporting(false);
    }
  };

  const handleExportarExcel = () => ejecutarDescargaExcel();

  // Inscripto seleccionado para la Ficha Individual (busca en activos y bajas)
  const inscriptoFicha = useMemo(() => {
    if (!inscriptoFichaId) return null;
    return (
      inscriptos.find((i) => i.id === inscriptoFichaId) ||
      inscriptosBaja.find((i) => i.id === inscriptoFichaId) ||
      null
    );
  }, [inscriptos, inscriptosBaja, inscriptoFichaId]);

  const saldoResumenFicha = useMemo(() => {
    if (!inscriptoFicha) return null;
    const dniNorm = String(inscriptoFicha.dni || "").replace(/\D/g, "");
    if (!dniNorm) return null;
    return saldosResumenes.find((r) => r.persona.dni === dniNorm) || null;
  }, [inscriptoFicha, saldosResumenes]);

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 pb-16">
      {/* Top Navbar */}
      <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur-md">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <Link
              href="/"
              title="Volver al inicio"
              className="flex items-center gap-2 text-xs font-semibold text-slate-600 hover:text-slate-900 transition-colors"
            >
              <ChevronLeft className="h-4 w-4" />
              <Image
                src="/logo.png"
                alt="Logo CamReVoc"
                width={36}
                height={36}
                className="h-8 w-8 rounded-xl object-contain"
              />
              <span className="hidden sm:inline font-bold">Inicio</span>
            </Link>
            <div className="h-5 w-px bg-slate-200" aria-hidden="true" />
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-sm sm:text-base font-black text-slate-900">
                  Panel General de Campamentos 2027
                </h1>
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] sm:text-xs font-bold text-emerald-900">
                  <ShieldCheck className="h-3 w-3 text-emerald-700" />
                  Tesorería y Gestión
                </span>
              </div>
              <p className="text-[11px] text-slate-500 hidden sm:block">
                Junín de los Andes & Villa Regina · Todas las etapas
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleLogout}
            disabled={isLoggingOut}
            className="flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer disabled:opacity-50 transition-colors"
          >
            <LogOut className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Cerrar sesión</span>
            <span className="sm:hidden">Salir</span>
          </button>
        </div>
      </header>

      {/* Main Container */}
      <main className="mx-auto max-w-7xl px-4 pt-6 sm:px-6 space-y-6">
        {/* Cabecera y Botón de Exportación */}
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-xl sm:text-2xl font-black text-slate-900">
              Nómina Consolidada y Situación Contable
            </h2>
            <p className="text-xs sm:text-sm text-slate-500">
              Consulta de participantes, historial de pagos, teléfonos informados y recaudación.
            </p>
          </div>

          <button
            type="button"
            onClick={() => setMostrarConfigExportacion(true)}
            disabled={isExporting}
            className="inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-bold text-white shadow-xs hover:bg-emerald-700 disabled:opacity-50 transition-colors cursor-pointer shrink-0"
          >
            {isExporting ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <FileSpreadsheet className="h-4 w-4" />
            )}
            {isExporting ? "Generando Excel…" : "Exportar a Excel (.xlsx)"}
          </button>
        </div>

        {mostrarConfigExportacion && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setMostrarConfigExportacion(false); }}>
            <section role="dialog" aria-modal="true" aria-labelledby="config-exportacion-title" className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-2xl bg-white p-5 shadow-2xl sm:p-6">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <h3 id="config-exportacion-title" className="text-lg font-black text-slate-900">Configurar exportación</h3>
                  <p className="mt-1 text-xs text-slate-500">Los filtros actuales se mantienen. Acá elegís únicamente qué columnas incluir.</p>
                </div>
                <button type="button" onClick={() => setMostrarConfigExportacion(false)} aria-label="Cerrar" className="rounded-lg px-2 py-1 text-slate-500 hover:bg-slate-100">✕</button>
              </div>

              <div className="mt-5 grid gap-2 sm:grid-cols-3">
                {([
                  { id: "rendicion", title: "Rendición de cobros", description: "Para compartir con dirección." },
                  { id: "administrativa", title: "Administrativa", description: "Todas las columnas disponibles." },
                  { id: "personalizada", title: "Personalizada", description: "Elegí cada columna." },
                ] as const).map((perfil) => (
                  <button key={perfil.id} type="button" onClick={() => seleccionarPerfilExportacion(perfil.id)} className={`rounded-xl border p-3 text-left transition-colors ${perfilExportacion === perfil.id ? "border-emerald-600 bg-emerald-50 ring-1 ring-emerald-600" : "border-slate-200 hover:bg-slate-50"}`}>
                    <span className="block text-xs font-bold text-slate-900">{perfil.title}</span>
                    <span className="mt-1 block text-[11px] text-slate-500">{perfil.description}</span>
                  </button>
                ))}
              </div>

              <div className="mt-5 flex items-center justify-between gap-3">
                <h4 className="text-xs font-bold uppercase tracking-wide text-slate-600">Columnas incluidas ({columnasExportacion.length})</h4>
                <div className="flex gap-3">
                  <button type="button" onClick={() => { setPerfilExportacion("personalizada"); setColumnasExportacion(COLUMNAS_ADMINISTRATIVAS); }} className="text-xs font-semibold text-emerald-700 hover:underline">Todas</button>
                  <button type="button" onClick={() => { setPerfilExportacion("personalizada"); setColumnasExportacion([]); }} className="text-xs font-semibold text-slate-500 hover:underline">Ninguna</button>
                </div>
              </div>
              <div className="mt-3 grid gap-2 rounded-xl border border-slate-200 p-3 sm:grid-cols-2">
                {COLUMNAS_EXPORTACION.map((columna) => (
                  <label key={columna.key} className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-xs text-slate-700 hover:bg-slate-50">
                    <input type="checkbox" checked={columnasExportacion.includes(columna.key)} onChange={() => alternarColumnaExportacion(columna.key)} className="h-4 w-4 rounded border-slate-300 accent-emerald-600" />
                    {columna.label}
                  </label>
                ))}
              </div>
              <p className="mt-3 text-[11px] text-slate-500">La configuración queda guardada en este navegador. Los datos de costos y dificultades económicas no se incluyen en el perfil de rendición.</p>
              <div className="mt-5 flex flex-col-reverse justify-end gap-2 sm:flex-row">
                <button type="button" onClick={() => setMostrarConfigExportacion(false)} className="rounded-xl border border-slate-200 px-4 py-2.5 text-xs font-bold text-slate-700 hover:bg-slate-50">Cancelar</button>
                <button type="button" onClick={handleExportarExcel} disabled={isExporting || columnasExportacion.length === 0} className="inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-bold text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50">
                  {isExporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileSpreadsheet className="h-4 w-4" />}
                  {isExporting ? "Generando Excel…" : "Descargar Excel"}
                </button>
              </div>
              {columnasExportacion.length === 0 && <p className="mt-2 text-right text-xs font-medium text-rose-600">Seleccioná al menos una columna para exportar.</p>}
            </section>
          </div>
        )}

        {/* Notificación de Exportación */}
        {exportNotice && (
          <div
            role="status"
            className={`flex items-center justify-between gap-2 rounded-2xl border p-3.5 text-xs font-semibold ${
              exportNotice.tipo === "error"
                ? "border-rose-200 bg-rose-50 text-rose-800"
                : exportNotice.tipo === "info"
                ? "border-amber-200 bg-amber-50 text-amber-800"
                : "border-emerald-200 bg-emerald-50 text-emerald-800"
            }`}
          >
            <span>{exportNotice.mensaje}</span>
            <button
              type="button"
              onClick={() => setExportNotice(null)}
              className="cursor-pointer px-1 font-bold opacity-60 hover:opacity-100"
            >
              ✕
            </button>
          </div>
        )}

        {/* Selector de Pestañas del Panel General */}
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 pb-2">
          <button
            type="button"
            onClick={() => setTabActual("NOMINA")}
            className={`flex items-center gap-2 rounded-xl px-4 py-2 text-xs sm:text-sm font-bold transition-all cursor-pointer ${
              tabActual === "NOMINA"
                ? "bg-slate-900 text-white shadow-2xs"
                : "bg-white text-slate-600 hover:bg-slate-100 border border-slate-200"
            }`}
          >
            <Users className="h-4 w-4" />
            <span>Nómina activa ({inscriptos.length})</span>
          </button>

          <button
            type="button"
            onClick={() => setTabActual("GALERIAS")}
            className={`flex items-center gap-2 rounded-xl px-4 py-2 text-xs sm:text-sm font-bold transition-all cursor-pointer ${
              tabActual === "GALERIAS"
                ? "bg-emerald-700 text-white shadow-2xs"
                : "bg-white text-slate-600 hover:bg-slate-100 border border-slate-200"
            }`}
          >
            <Images className="h-4 w-4" />
            <span>Galerías de comprobantes ({galerias.length})</span>
          </button>

          <button
            type="button"
            onClick={() => setTabActual("BAJAS")}
            className={`flex items-center gap-2 rounded-xl px-4 py-2 text-xs sm:text-sm font-bold transition-all cursor-pointer ${
              tabActual === "BAJAS"
                ? "bg-slate-800 text-white shadow-2xs"
                : "bg-white text-slate-600 hover:bg-slate-100 border border-slate-200"
            }`}
          >
            <UserMinus className="h-4 w-4" />
            <span>Bajas y devoluciones ({inscriptosBaja.length})</span>
            {metricasIniciales.devolucionesPendientesCount > 0 && (
              <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-black text-amber-900">
                {metricasIniciales.devolucionesPendientesCount} pend.
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setTabActual("SALDOS")}
            className={`flex items-center gap-2 rounded-xl px-4 py-2 text-xs sm:text-sm font-bold transition-all cursor-pointer ${
              tabActual === "SALDOS"
                ? "bg-emerald-800 text-white shadow-2xs"
                : "bg-white text-slate-600 hover:bg-slate-100 border border-slate-200"
            }`}
          >
            <Wallet className="h-4 w-4" />
            <span>Saldos a favor ({saldosTotales.personasConSaldoPositivo})</span>
            {saldosTotales.saldoDisponibleTotal > 0 && (
              <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-black text-emerald-900">
                {formatPrecio(saldosTotales.saldoDisponibleTotal)}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setTabActual("SOLICITUDES_SALDO")}
            className={`flex items-center gap-2 rounded-xl px-4 py-2 text-xs sm:text-sm font-bold transition-all cursor-pointer ${
              tabActual === "SOLICITUDES_SALDO"
                ? "bg-amber-700 text-white shadow-2xs"
                : "bg-white text-slate-600 hover:bg-slate-100 border border-slate-200"
            }`}
          >
            <Clock className="h-4 w-4" />
            <span>Solicitudes Saldo ({solicitudesSaldo.length})</span>
            {solicitudesSaldoPendientesCount > 0 && (
              <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-black text-amber-900">
                {solicitudesSaldoPendientesCount} pend.
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setTabActual("FONDOS_ETAPA")}
            className={`flex items-center gap-2 rounded-xl px-4 py-2 text-xs sm:text-sm font-bold transition-all cursor-pointer ${
              tabActual === "FONDOS_ETAPA"
                ? "bg-indigo-700 text-white shadow-2xs"
                : "bg-white text-slate-600 hover:bg-slate-100 border border-slate-200"
            }`}
          >
            <HeartHandshake className="h-4 w-4" />
            <span>Fondos y Becas</span>
            {fondosSaldoTotalGlobal > 0 && (
              <span className="rounded-full bg-indigo-100 px-2 py-0.5 text-[11px] font-black text-indigo-900">
                {formatPrecio(fondosSaldoTotalGlobal)}
              </span>
            )}
            {fondosPagosConExcedente.length > 0 && (
              <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-black text-amber-900">
                {fondosPagosConExcedente.length} exc.
              </span>
            )}
          </button>
        </div>

        {tabActual === "GALERIAS" ? (
          <GaleriasPrivadasSection galerias={galerias} />
        ) : tabActual === "SALDOS" ? (
          <SaldosFavorSection
            resumenes={saldosResumenes}
            totalesGlobales={saldosTotales}
            migracionPendiente={saldosMigracionPendiente}
            errorCarga={saldosError}
            errorTipo={saldosErrorTipo}
          />
        ) : tabActual === "SOLICITUDES_SALDO" ? (
          <SolicitudesPagoSaldoSection
            solicitudes={solicitudesSaldo}
            migracionPendiente={solicitudesSaldoMigracionPendiente}
            errorCarga={solicitudesSaldoError}
            errorTipo={solicitudesSaldoErrorTipo}
          />
        ) : tabActual === "FONDOS_ETAPA" ? (
          <FondosEtapaSection
            resumenesPorEtapa={fondosResumenesPorEtapa}
            movimientos={fondosMovimientos}
            pagosPendientesConExcedente={fondosPagosConExcedente}
            saldoDisponibleTotalGlobal={fondosSaldoTotalGlobal}
            inscriptosActivos={inscriptos}
            migracionPendiente={fondosMigracionPendiente}
            errorCarga={fondosError}
            errorTipo={fondosErrorTipo}
          />
        ) : tabActual === "BAJAS" ? (
          <section className="space-y-4">
            <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs grid grid-cols-2 gap-3 sm:grid-cols-4 text-xs">
              <div>
                <span className="text-[11px] font-bold uppercase text-slate-400">Dados de baja</span>
                <p className="mt-1 text-xl font-black text-slate-900">{metricasIniciales.totalBajas}</p>
              </div>
              <div>
                <span className="text-[11px] font-bold uppercase text-slate-400">Cobrado histórico</span>
                <p className="mt-1 text-xl font-black text-slate-900">
                  {formatPrecio(metricasIniciales.totalCobradoHistorico)}
                </p>
              </div>
              <div>
                <span className="text-[11px] font-bold uppercase text-slate-400">Devuelto</span>
                <p className="mt-1 text-xl font-black text-rose-700">
                  {formatPrecio(metricasIniciales.totalDevuelto)}
                </p>
              </div>
              <div>
                <span className="text-[11px] font-bold uppercase text-slate-400">Neto retenido</span>
                <p className="mt-1 text-xl font-black text-emerald-700">
                  {formatPrecio(metricasIniciales.totalRecaudadoNeto)}
                </p>
              </div>
            </div>

            {inscriptosBaja.length === 0 ? (
              <div className="rounded-2xl border border-slate-200 bg-white p-10 text-center text-xs text-slate-500">
                No hay bajas administrativas registradas. Las bajas se gestionan exclusivamente desde
                el panel de coordinación de cada etapa.
              </div>
            ) : (
              <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xs">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs text-slate-700">
                    <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                      <tr>
                        <th className="px-4 py-3">Participante</th>
                        <th className="px-3 py-3">Campamento / Etapa</th>
                        <th className="px-3 py-3 text-right">Cobrado histórico</th>
                        <th className="px-3 py-3">Estado devolución</th>
                        <th className="px-3 py-3">Registrada por</th>
                        <th className="px-4 py-3 text-right">Ficha</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {inscriptosBaja.map((item) => (
                        <tr key={item.id} className="hover:bg-slate-50/70">
                          <td className="px-4 py-3">
                            <div className="font-bold text-slate-900">
                              {item.apellido}, {item.nombre}
                            </div>
                            <div className="font-mono text-[11px] text-slate-400">DNI {item.dni}</div>
                          </td>
                          <td className="px-3 py-3">
                            <span className="font-semibold text-slate-800">{item.destino}</span>
                            <div className="text-[11px] text-slate-500">{item.etapa}</div>
                          </td>
                          <td className="px-3 py-3 text-right font-bold text-slate-800">
                            {formatPrecio(item.totalPagado)}
                          </td>
                          <td className="px-3 py-3">
                            {!item.devolucion ? (
                              <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-500">
                                Sin devolución
                              </span>
                            ) : item.devolucion.estado === "PENDIENTE" ? (
                              <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-bold text-amber-900">
                                Devolución pendiente ({formatPrecio(item.devolucion.monto)})
                              </span>
                            ) : (
                              <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-bold text-emerald-800">
                                Realizada ({formatPrecio(item.devolucion.monto)})
                              </span>
                            )}
                          </td>
                          <td className="px-3 py-3 text-[11px] text-slate-500">
                            {item.baja_por || "-"}
                          </td>
                          <td className="px-4 py-3 text-right">
                            <button
                              type="button"
                              onClick={() => setInscriptoFichaId(item.id)}
                              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
                            >
                              <Eye className="h-3.5 w-3.5 text-slate-500" />
                              <span>Ficha</span>
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </section>
        ) : (
        <>
        {/* Navegación de Nivel 1: Selector de Campamento */}
        <section className="rounded-2xl border border-slate-200 bg-white p-3 sm:p-4 shadow-2xs space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
            <span className="text-xs font-bold uppercase tracking-wider text-slate-600">
              Seleccionar Campamento:
            </span>
            <span className="text-xs text-slate-400">
              {destino === "TODOS"
                ? "Consolidado total"
                : destino === "Junín"
                ? "1ra, 2da, 3ra, 6ta y 7ma Etapa ($550.000)"
                : "4ta y 5ta Etapa ($200.000)"}
            </span>
          </div>

          <div className="flex flex-wrap gap-2">
            {[
              { id: "TODOS", label: "Todos los Campamentos" },
              { id: "Junín", label: "Junín de los Andes ($550k)" },
              { id: "Regina", label: "Villa Regina ($200k)" },
            ].map((btn) => (
              <button
                key={btn.id}
                type="button"
                onClick={() => handleCambioDestino(btn.id as FiltroDestino)}
                className={`rounded-xl px-4 py-2 text-xs font-bold transition-all cursor-pointer ${
                  destino === btn.id
                    ? "bg-slate-900 text-white shadow-xs"
                    : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                }`}
              >
                {btn.label}
              </button>
            ))}
          </div>

          {/* Navegación de Nivel 2: Selector de Etapas del Campamento */}
          <div className="pt-2 flex flex-wrap items-center gap-2">
            <span className="text-[11px] font-bold uppercase text-slate-400 mr-1">
              Etapa:
            </span>
            <button
              type="button"
              onClick={() => setEtapa("TODAS")}
              className={`rounded-lg px-2.5 py-1 text-xs font-semibold cursor-pointer transition-colors ${
                etapa === "TODAS"
                  ? "bg-emerald-600 text-white"
                  : "bg-slate-100 text-slate-600 hover:bg-slate-200"
              }`}
            >
              Todas
            </button>
            {etapasDisponibles.map((et) => (
              <button
                key={et}
                type="button"
                onClick={() => setEtapa(et)}
                className={`rounded-lg px-2.5 py-1 text-xs font-semibold cursor-pointer transition-colors ${
                  etapa === et
                    ? "bg-emerald-600 text-white"
                    : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                }`}
              >
                {et} Etapa
              </button>
            ))}
          </div>
        </section>

        {/* Tarjetas de Métricas Consolidadas */}
        <section className="grid grid-cols-2 gap-3 sm:grid-cols-4 sm:gap-4">
          {/* Total Inscriptos */}
          <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
            <div className="flex items-center justify-between text-slate-500">
              <span className="text-xs font-bold uppercase tracking-wider">Inscriptos</span>
              <Users className="h-4 w-4 text-emerald-600" />
            </div>
            <p className="mt-2 text-2xl font-black text-slate-900 sm:text-3xl">
              {metricasVista.totalInscriptos}
            </p>
            <p className="text-[11px] text-slate-400">
              {destino === "TODOS"
                ? `${metricasIniciales.porDestino.Junín.totalInscriptos} Junín · ${metricasIniciales.porDestino.Regina.totalInscriptos} Regina`
                : `${metricasVista.conteoPagados} al día`}
            </p>
          </div>

          {/* Recaudado Aprobado / Neto Retenido */}
          <div className="rounded-2xl border border-emerald-200 bg-emerald-50/60 p-4 shadow-2xs">
            <div className="flex items-center justify-between text-emerald-800">
              <span className="text-xs font-bold uppercase tracking-wider">
                {metricasVista.totalDevuelto > 0 || metricasVista.totalDevolucionesPendientes > 0
                  ? "Recaudado Neto"
                  : "Abonado Aprobado"}
              </span>
              <DollarSign className="h-4 w-4 text-emerald-600" />
            </div>
            <p className="mt-2 text-2xl font-black text-emerald-900 sm:text-3xl">
              {formatPrecio(metricasVista.totalRecaudado)}
            </p>
            <p className="text-[11px] text-emerald-700 font-medium">
              {metricasVista.totalDevuelto > 0 || metricasVista.totalDevolucionesPendientes > 0
                ? `Hist: ${formatPrecio(metricasVista.totalCobradoHistorico)} · Dev: ${formatPrecio(metricasVista.totalDevuelto)}`
                : "Pagos verificados"}
            </p>
          </div>

          {/* Saldo Pendiente */}
          <div className="rounded-2xl border border-amber-200 bg-amber-50/60 p-4 shadow-2xs">
            <div className="flex items-center justify-between text-amber-800">
              <span className="text-xs font-bold uppercase tracking-wider">Saldo por Cobrar</span>
              <TrendingUp className="h-4 w-4 text-amber-600" />
            </div>
            <p className="mt-2 text-2xl font-black text-amber-900 sm:text-3xl">
              {formatPrecio(metricasVista.totalSaldoPendiente)}
            </p>
            <p className="text-[11px] text-amber-700 font-medium">
              Presupuesto: {formatPrecio(metricasVista.totalPresupuestado)}
            </p>
          </div>

          {/* Porcentaje de Cobranza */}
          <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
            <div className="flex items-center justify-between text-slate-500">
              <span className="text-xs font-bold uppercase tracking-wider">% Cobranza</span>
              <span className="text-xs font-bold text-emerald-600">🎯 Meta</span>
            </div>
            <p className="mt-2 text-2xl font-black text-emerald-700 sm:text-3xl">
              {metricasVista.porcentajeCobranza}%
            </p>
            <div className="mt-1 h-2 w-full rounded-full bg-slate-100 overflow-hidden">
              <div
                className="h-full bg-emerald-500 transition-all duration-500"
                style={{ width: `${Math.min(100, metricasVista.porcentajeCobranza)}%` }}
              />
            </div>
          </div>
        </section>

        {/* Sección de Búsqueda y Filtros Rápidos */}
        <section className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
          {/* Buscador Universal */}
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              value={busqueda}
              onChange={(e) => setBusqueda(e.target.value)}
              placeholder="Buscar por DNI, nombre, apellido o teléfono informado…"
              className="w-full rounded-xl border border-slate-300 py-2.5 pl-9 pr-3 text-sm focus:border-emerald-600 focus:outline-none focus:ring-2 focus:ring-emerald-600/20"
            />
          </div>

          {/* Filtros por Rol (opciones reales presentes en los datos) */}
          {rolesDisponibles.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <span className="text-[11px] font-bold uppercase text-slate-400 mr-1">
                Rol:
              </span>
              <button
                type="button"
                onClick={() => setFiltroRol(FILTRO_ROL_TODOS)}
                className={`rounded-full px-3 py-1 text-xs font-semibold cursor-pointer transition-colors ${
                  filtroRol === FILTRO_ROL_TODOS
                    ? "bg-emerald-600 text-white"
                    : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                }`}
              >
                Todos los roles
              </button>
              {rolesDisponibles.map((rolItem) => {
                const count = conteoPorRolEnAmbito[rolItem.toUpperCase()] ?? 0;
                const activo = filtroRol === rolItem;
                return (
                  <button
                    key={rolItem}
                    type="button"
                    onClick={() => setFiltroRol(rolItem)}
                    className={`rounded-full px-3 py-1 text-xs font-semibold cursor-pointer transition-colors ${
                      activo
                        ? "bg-emerald-600 text-white"
                        : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                    }`}
                  >
                    {rolItem} ({count})
                  </button>
                );
              })}
            </div>
          )}

          {/* Filtros de Estado */}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <span className="text-[11px] font-bold uppercase text-slate-400 mr-1">
              Estado:
            </span>
            <button
              type="button"
              onClick={() => setFiltroEstado([])}
              aria-pressed={filtroEstado.length === 0}
              className={`rounded-full px-3 py-1 text-xs font-semibold cursor-pointer transition-colors ${
                filtroEstado.length === 0
                  ? "bg-slate-900 text-white"
                  : "bg-slate-100 text-slate-600 hover:bg-slate-200"
              }`}
            >
              Todos los estados
            </button>
            {(
              [
                ["PAGADOS", `Al día (${metricasVista.conteoPagados})`],
                ["PARCIALES", `Pago parcial (${metricasVista.conteoParciales})`],
                ["PENDIENTES", `Sin pagos (${metricasVista.conteoPendientes})`],
                ["DIFICULTAD", `Con dificultad (${metricasVista.conteoDificultad})`],
                ["REVISION", `En revisión (${metricasVista.conteoConPagosRevision})`],
                ["COMPARTIDO", "Comprobante compartido"],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                onClick={() =>
                  setFiltroEstado((actuales) =>
                    actuales.includes(val)
                      ? actuales.filter((estado) => estado !== val)
                      : [...actuales, val],
                  )
                }
                className={`rounded-full px-3 py-1 text-xs font-semibold cursor-pointer transition-colors ${
                  filtroEstado.includes(val)
                    ? "bg-slate-900 text-white"
                    : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 pt-1">
            <div className="flex flex-wrap items-center gap-2">
              <p>
                Mostrando <strong>{inscriptosFiltrados.length}</strong> de{" "}
                <strong>{inscriptos.length}</strong> inscriptos totales.
              </p>
              {cantidadFiltrosActivos > 0 && (
                <span className="inline-flex items-center rounded-full bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[11px] font-bold text-emerald-800">
                  {cantidadFiltrosActivos}{" "}
                  {cantidadFiltrosActivos === 1 ? "filtro activo" : "filtros activos"}
                </span>
              )}
            </div>
            {cantidadFiltrosActivos > 0 && (
              <button
                type="button"
                onClick={limpiarTodosLosFiltros}
                className="text-emerald-700 font-bold hover:underline cursor-pointer"
              >
                Limpiar todos los filtros
              </button>
            )}
          </div>
        </section>

        {/* Barra de acciones para selección múltiple (Galería privada) */}
        {seleccionadosIds.size > 0 && (
          <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-emerald-300 bg-emerald-50 px-4 py-3 shadow-2xs">
            <div className="text-xs font-bold text-emerald-950">
              <span>
                {seleccionadosIds.size}{" "}
                {seleccionadosIds.size === 1
                  ? "participante seleccionado"
                  : "participantes seleccionados"}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={limpiarSeleccion}
                className="rounded-xl border border-emerald-300 bg-white px-3 py-1.5 text-xs font-bold text-emerald-900 hover:bg-emerald-100 cursor-pointer"
              >
                Limpiar selección
              </button>
              <button
                type="button"
                onClick={() => setMostrarModalGaleria(true)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-700 px-3.5 py-1.5 text-xs font-bold text-white shadow-xs hover:bg-emerald-800 cursor-pointer"
              >
                <Images className="h-3.5 w-3.5" />
                Generar galería privada
              </button>
            </div>
          </section>
        )}

        {/* Tabla / Listado de Inscriptos */}
        {inscriptosFiltrados.length === 0 ? (
          <div className="rounded-2xl border border-slate-200 bg-white p-12 text-center text-sm text-slate-500 shadow-2xs space-y-3">
            <div>
              <p className="font-bold text-slate-700">No se encontraron inscriptos</p>
              <p className="mt-1 text-xs text-slate-400">
                No hay participantes que coincidan con los filtros o la búsqueda ingresada.
              </p>
            </div>
            {cantidadFiltrosActivos > 0 && (
              <button
                type="button"
                onClick={limpiarTodosLosFiltros}
                className="inline-flex items-center rounded-xl border border-emerald-300 bg-emerald-50 px-3.5 py-1.5 text-xs font-bold text-emerald-800 hover:bg-emerald-100 transition-colors cursor-pointer"
              >
                Limpiar filtros
              </button>
            )}
          </div>
        ) : (
          <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xs">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs text-slate-700">
                <thead className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                  <tr>
                    <th className="w-10 px-3 py-3 text-center">
                      <input
                        type="checkbox"
                        checked={todosFiltradosSeleccionados}
                        onChange={toggleSeleccionarTodosFiltrados}
                        aria-label="Seleccionar todos los filtrados"
                        title="Seleccionar todos los filtrados"
                        className="h-4 w-4 rounded border-slate-300 accent-emerald-600 cursor-pointer"
                      />
                    </th>
                    <th className="px-4 py-3">Inscripto</th>
                    <th className="px-3 py-3">Campamento / Etapa</th>
                    <th className="px-3 py-3 text-right">Tarifa Base</th>
                    <th className="px-3 py-3 text-right">Abonado</th>
                    <th className="px-3 py-3 text-right">Saldo pendiente</th>
                    <th className="px-3 py-3 text-center">Estado</th>
                    <th className="px-3 py-3">Último Teléfono</th>
                    <th className="px-3 py-3">Alertas</th>
                    <th className="px-4 py-3 text-right">Ficha</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {inscriptosFiltrados.map((item) => (
                    <tr
                      key={item.id}
                      className={`hover:bg-slate-50/80 transition-colors ${
                        seleccionadosIds.has(item.id) ? "bg-emerald-50/40" : ""
                      }`}
                    >
                      {/* Checkbox selección múltiple */}
                      <td className="px-3 py-3.5 text-center">
                        <input
                          type="checkbox"
                          checked={seleccionadosIds.has(item.id)}
                          onChange={() => toggleSeleccion(item.id)}
                          aria-label={`Seleccionar a ${item.apellido}, ${item.nombre}`}
                          className="h-4 w-4 rounded border-slate-300 accent-emerald-600 cursor-pointer"
                        />
                      </td>
                      {/* Inscripto */}
                      <td className="px-4 py-3.5 font-medium">
                        <div className="font-bold text-slate-900 text-sm">
                          {item.apellido}, {item.nombre}
                        </div>
                        <div className="text-[11px] text-slate-400 font-mono flex items-center gap-1.5">
                          <span>DNI {item.dni}</span>
                          <span className="rounded bg-slate-100 px-1 text-[10px] text-slate-600">
                            {item.rol}
                          </span>
                        </div>
                      </td>

                      {/* Campamento / Etapa */}
                      <td className="px-3 py-3.5">
                        <span className="font-semibold text-slate-800">{item.destino}</span>
                        <div className="text-[11px] text-slate-500">{item.etapa}</div>
                      </td>

                      {/* Tarifa Base */}
                      <td className="px-3 py-3.5 text-right font-medium text-slate-600">
                        {formatPrecio(item.tarifa)}
                      </td>

                      {/* Abonado Aprobado */}
                      <td className="px-3 py-3.5 text-right font-bold text-emerald-700">
                        {formatPrecio(item.totalPagado)}
                      </td>

                      {/* Saldo Pendiente */}
                      <td className="px-3 py-3.5 text-right font-bold text-slate-800">
                        {item.saldoRestante === 0 ? (
                          <span className="text-emerald-600">$0</span>
                        ) : (
                          formatPrecio(item.saldoRestante)
                        )}
                      </td>

                      {/* Estado Contable */}
                      <td className="px-3 py-3.5 text-center">
                        {item.estadoPago === "PAGADO" ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-bold text-emerald-800">
                            <CheckCircle className="h-3 w-3" /> Pagado
                          </span>
                        ) : item.estadoPago === "PARCIAL" ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-bold text-amber-800">
                            <Clock className="h-3 w-3" /> Parcial
                          </span>
                        ) : (
                          <span className="inline-flex items-center rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-600">
                            Pendiente
                          </span>
                        )}
                      </td>

                      {/* Último Teléfono Informado */}
                      <td className="px-3 py-3.5">
                        {item.ultimoTelefono ? (
                          <div>
                            <span className="font-mono text-xs font-semibold text-slate-800">
                              {item.ultimoTelefono.telefono}
                            </span>
                            <div className="text-[10px] text-slate-400">
                              Último en pago
                            </div>
                          </div>
                        ) : (
                          <span className="text-slate-400 text-[11px] italic">Sin teléfono</span>
                        )}
                      </td>

                      {/* Alertas */}
                      <td className="px-3 py-3.5">
                        <div className="flex flex-wrap gap-1">
                          {item.dificultad_pago && (
                            <span
                              title="Familia declaró dificultad de pago"
                              className="inline-flex items-center gap-0.5 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800"
                            >
                              <AlertTriangle className="h-2.5 w-2.5" /> Dificultad
                            </span>
                          )}
                          {item.tieneComprobanteCompartido && (
                            <span
                              title="Comprobante bancario compartido con otros inscriptos"
                              className="rounded bg-violet-100 px-1.5 py-0.5 text-[10px] font-bold text-violet-800"
                            >
                              Compartido
                            </span>
                          )}
                          {item.montoPendienteRevision > 0 && (
                            <span
                              title={`Pagos pendientes de aprobación: ${formatPrecio(item.montoPendienteRevision)}`}
                              className="rounded bg-amber-50 border border-amber-200 px-1.5 py-0.5 text-[10px] font-bold text-amber-900"
                            >
                              En revisión
                            </span>
                          )}
                          {item.regimen_alimentario !== "Omnívoro" && (
                            <span
                              title={`Régimen: ${item.regimen_alimentario}`}
                              className="rounded bg-sky-100 px-1.5 py-0.5 text-[10px] font-bold text-sky-800"
                            >
                              {item.regimen_alimentario}
                            </span>
                          )}
                        </div>
                      </td>

                      {/* Acción Ficha */}
                      <td className="px-4 py-3.5 text-right">
                        <button
                          type="button"
                          onClick={() => setInscriptoFichaId(item.id)}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-100 hover:text-slate-900 transition-colors cursor-pointer"
                        >
                          <Eye className="h-3.5 w-3.5 text-slate-500" />
                          <span>Ficha</span>
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
        </>
        )}
      </main>

      {/* Modal Generar Galería Privada */}
      {mostrarModalGaleria && (
        <GenerarGaleriaModal
          seleccionados={inscriptosSeleccionadosLista}
          onClose={() => setMostrarModalGaleria(false)}
          onExportarExcelConGaleria={async (galeriaUrl, ids) => {
            await ejecutarDescargaExcel({ galeriaUrl, inscriptoIds: ids });
          }}
        />
      )}

      {/* Modal Ficha Individual */}
      {inscriptoFicha && (
        <FichaInscriptoModal
          inscripto={inscriptoFicha}
          saldoResumen={saldoResumenFicha}
          saldosMigracionPendiente={saldosMigracionPendiente}
          onClose={() => setInscriptoFichaId(null)}
          onSelectOtroInscripto={(nuevoId) => setInscriptoFichaId(nuevoId)}
        />
      )}
    </div>
  );
}
