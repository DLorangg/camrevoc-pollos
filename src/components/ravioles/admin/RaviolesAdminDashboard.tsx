"use client";

import { useMemo, useState, useSyncExternalStore, useTransition } from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Eye,
  FileSpreadsheet,
  LogOut,
  Package,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  UserCheck,
  UserX,
  Wallet,
  XCircle,
} from "lucide-react";
import {
  CIERRE_PEDIDOS_RAVIOLES_LABEL,
  ENTREGA_RAVIOLES_LABEL,
  ETAPAS_RAVIOLES,
  formatPrecioRavioles,
} from "@/config/ravioles";
import { logoutAdminGeneral } from "@/app/campamento/actions/admin-general-auth";
import {
  aprobarPedidoRaviolesAction,
  obtenerUrlComprobanteRaviolesAction,
  rechazarPedidoRaviolesAction,
  registrarRetiroRaviolesAction,
  revertirAprobacionRaviolesAction,
} from "@/app/ravioles/actions/admin-actions";
import { filtrarPedidosRavioles } from "@/lib/ravioles/domain";
import ResolverIdentidadModal from "./ResolverIdentidadModal";
import PedidoDetalleModal from "./PedidoDetalleModal";
import RaviolesRetiroSection from "./RaviolesRetiroSection";
import ImportadorHistoricoModal from "./ImportadorHistoricoModal";
import type { PersonaCampamento } from "@/types/campamento";
import type {
  EstadoPagoRavioles,
  IdentidadEstadoRavioles,
  MetricasRaviolesAdmin,
  RaviolesMovimientoHistorialItem,
  RaviolesPedidoAdmin,
} from "@/types/ravioles";

type TabRaviolesAdmin = "PEDIDOS" | "RETIRO" | "SALDOS";

interface RaviolesAdminDashboardProps {
  pedidos: RaviolesPedidoAdmin[];
  personas: PersonaCampamento[];
  historialMovimientos: RaviolesMovimientoHistorialItem[];
  metricas: MetricasRaviolesAdmin;
  migracionPendiente: boolean;
}

const RESPONSABLE_STORAGE_KEY = "camrevoc_ravioles_admin_responsable";
const responsableListeners = new Set<() => void>();

function subscribeResponsable(cb: () => void): () => void {
  responsableListeners.add(cb);
  return () => {
    responsableListeners.delete(cb);
  };
}

function getResponsableSnapshot(): string {
  try {
    return window.sessionStorage.getItem(RESPONSABLE_STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

function getResponsableServerSnapshot(): string {
  return "";
}

function formatFechaAr(iso: string | null): string {
  if (!iso) return "—";
  try {
    return new Intl.DateTimeFormat("es-AR", {
      dateStyle: "short",
      timeStyle: "short",
      timeZone: "America/Argentina/Buenos_Aires",
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

export default function RaviolesAdminDashboard({
  pedidos,
  personas,
  historialMovimientos,
  metricas,
  migracionPendiente,
}: RaviolesAdminDashboardProps) {
  const router = useRouter();
  const [tab, setTab] = useState<TabRaviolesAdmin>("PEDIDOS");
  const responsable = useSyncExternalStore(
    subscribeResponsable,
    getResponsableSnapshot,
    getResponsableServerSnapshot,
  );
  const [busqueda, setBusqueda] = useState("");
  const [etapaFiltro, setEtapaFiltro] = useState("TODAS");
  const [estadoPagoFiltro, setEstadoPagoFiltro] = useState<"TODOS" | EstadoPagoRavioles>("TODOS");
  const [identidadFiltro, setIdentidadFiltro] = useState<"TODOS" | IdentidadEstadoRavioles>(
    "TODOS",
  );

  const [pedidoResolver, setPedidoResolver] = useState<RaviolesPedidoAdmin | null>(null);
  const [pedidoDetalle, setPedidoDetalle] = useState<RaviolesPedidoAdmin | null>(null);
  const [mostrarImportadorHistorico, setMostrarImportadorHistorico] = useState(false);
  const [modalAccion, setModalAccion] = useState<
    | { tipo: "RECHAZAR"; pedido: RaviolesPedidoAdmin }
    | { tipo: "REVERTIR"; pedido: RaviolesPedidoAdmin }
    | null
  >(null);
  const [motivoModal, setMotivoModal] = useState("");

  const [feedback, setFeedback] = useState<{ tipo: "ok" | "error"; texto: string } | null>(null);
  const [isPending, startTransition] = useTransition();

  const handleResponsableChange = (val: string) => {
    try {
      window.sessionStorage.setItem(RESPONSABLE_STORAGE_KEY, val);
    } catch {
      // ignore
    }
    responsableListeners.forEach((fn) => fn());
  };

  const responsableValido = responsable.trim().length >= 2;

  const pedidosFiltrados = useMemo(
    () =>
      filtrarPedidosRavioles(pedidos, {
        busqueda,
        etapa: etapaFiltro,
        estadoPago: estadoPagoFiltro,
        identidadEstado: identidadFiltro,
      }),
    [pedidos, busqueda, etapaFiltro, estadoPagoFiltro, identidadFiltro],
  );

  const movimientosPorPersona = useMemo(() => {
    const map = new Map<string, RaviolesMovimientoHistorialItem[]>();
    for (const m of historialMovimientos) {
      const arr = map.get(m.persona_id) || [];
      arr.push(m);
      map.set(m.persona_id, arr);
    }
    return map;
  }, [historialMovimientos]);

  const handleVerComprobante = (pedidoId: string) => {
    setFeedback(null);
    startTransition(async () => {
      const res = await obtenerUrlComprobanteRaviolesAction(pedidoId);
      if (!res.ok) {
        setFeedback({ tipo: "error", texto: res.error });
        return;
      }
      window.open(res.signedUrl, "_blank", "noopener,noreferrer");
    });
  };

  const handleAprobar = (pedido: RaviolesPedidoAdmin) => {
    setFeedback(null);
    if (!responsableValido) {
      setFeedback({
        tipo: "error",
        texto: "Ingresá tu nombre de responsable arriba antes de aprobar pedidos.",
      });
      return;
    }
    const nombreDestino = pedido.persona
      ? `${pedido.persona.nombre} ${pedido.persona.apellido} (DNI ${pedido.persona.dni})`
      : `${pedido.nombre} ${pedido.apellido}`;
    const confirmed = window.confirm(
      `¿Aprobar el pedido RAV-${pedido.id.slice(0, 8).toUpperCase()}?\n\n` +
        `Persona: ${nombreDestino}\n` +
        `Cajas: ${pedido.cajas_pollo} pollo + ${pedido.cajas_verdura} verdura (${pedido.total_cajas} total)\n` +
        `Importe esperado: ${formatPrecioRavioles(pedido.importe_total)}\n` +
        `Crédito a acreditar en saldo a favor: ${formatPrecioRavioles(pedido.credito_total)}\n\n` +
        `Responsable: ${responsable.trim()}`,
    );
    if (!confirmed) return;

    startTransition(async () => {
      const res = await aprobarPedidoRaviolesAction({
        pedidoId: pedido.id,
        responsable: responsable.trim(),
      });
      if (!res.ok) {
        setFeedback({ tipo: "error", texto: res.error || "No se pudo aprobar el pedido." });
        return;
      }
      setFeedback({
        tipo: "ok",
        texto: res.alreadyApproved
          ? "El pedido ya estaba aprobado (operación idempotente, no se duplicó el crédito)."
          : `Pedido aprobado y crédito de ${formatPrecioRavioles(res.credito || pedido.credito_total)} acreditado en saldos a favor.`,
      });
      router.refresh();
    });
  };

  const handleConfirmarModalAccion = (e: React.FormEvent) => {
    e.preventDefault();
    if (!modalAccion) return;
    setFeedback(null);
    if (!responsableValido) {
      setFeedback({ tipo: "error", texto: "Ingresá tu nombre de responsable." });
      return;
    }

    startTransition(async () => {
      if (modalAccion.tipo === "RECHAZAR") {
        const res = await rechazarPedidoRaviolesAction({
          pedidoId: modalAccion.pedido.id,
          responsable: responsable.trim(),
          motivo: motivoModal.trim(),
        });
        if (!res.ok) {
          setFeedback({ tipo: "error", texto: res.error || "No se pudo rechazar el pedido." });
          return;
        }
        setFeedback({
          tipo: "ok",
          texto: res.alreadyRejected
            ? "El pedido ya se encontraba rechazado."
            : "Pedido rechazado (sin movimiento de saldo).",
        });
      } else {
        const res = await revertirAprobacionRaviolesAction({
          pedidoId: modalAccion.pedido.id,
          responsable: responsable.trim(),
          motivo: motivoModal.trim(),
        });
        if (!res.ok) {
          setFeedback({ tipo: "error", texto: res.error || "No se pudo revertir la aprobación." });
          return;
        }
        setFeedback({
          tipo: "ok",
          texto: res.alreadyReverted
            ? "La aprobación ya se encontraba revertida."
            : "Aprobación revertida mediante movimiento compensatorio en el libro mayor.",
        });
      }
      setModalAccion(null);
      setMotivoModal("");
      router.refresh();
    });
  };

  const handleToggleRetiro = (pedido: RaviolesPedidoAdmin, retirado: boolean) => {
    setFeedback(null);
    if (!responsableValido) {
      setFeedback({
        tipo: "error",
        texto: "Ingresá tu nombre de responsable antes de registrar retiros.",
      });
      return;
    }
    startTransition(async () => {
      const res = await registrarRetiroRaviolesAction({
        pedidoId: pedido.id,
        retirado,
        responsable: responsable.trim(),
      });
      if (!res.ok) {
        setFeedback({ tipo: "error", texto: res.error || "No se pudo actualizar el retiro." });
        return;
      }
      setFeedback({
        tipo: "ok",
        texto: res.sinCambios
          ? `El estado de retiro de RAV-${pedido.id.slice(0, 8).toUpperCase()} ya estaba actualizado.`
          : retirado
            ? `Retiro confirmado para RAV-${pedido.id.slice(0, 8).toUpperCase()}.`
            : `Retiro anulado para RAV-${pedido.id.slice(0, 8).toUpperCase()}.`,
      });
      router.refresh();
    });
  };

  const handleLogout = () => {
    startTransition(async () => {
      await logoutAdminGeneral();
      router.push("/ravioles/admin/login");
      router.refresh();
    });
  };

  return (
    <div className="min-h-screen bg-slate-50 pb-12">
      {/* Cabecera */}
      <header className="border-b border-slate-200 bg-white print:hidden">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-4">
          <div className="flex items-center gap-3">
            <Image
              src="/logo.png"
              alt="CamReVoc"
              width={40}
              height={40}
              className="h-10 w-10 rounded-xl object-contain"
            />
            <div>
              <h1 className="text-lg font-extrabold text-slate-900">
                Administración · Venta de Ravioles
              </h1>
              <p className="text-xs text-slate-500">
                Cierre: {CIERRE_PEDIDOS_RAVIOLES_LABEL} · Retiro: {ENTREGA_RAVIOLES_LABEL} ·
                Integrado a <code>saldos_movimientos</code>
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50/70 px-3 py-1.5">
              <label htmlFor="rav-responsable" className="text-[11px] font-bold text-amber-900">
                Responsable:
              </label>
              <input
                id="rav-responsable"
                type="text"
                value={responsable}
                onChange={(e) => handleResponsableChange(e.target.value)}
                placeholder="Tu nombre (ej: Sol C.)"
                className="w-40 rounded-lg border border-amber-300 bg-white px-2.5 py-1 text-xs text-slate-900"
              />
            </div>

            <Link
              href="/campamento/admin-general"
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              <Wallet className="h-3.5 w-3.5 text-emerald-600" />
              Admin Campamento
            </Link>

            <button
              type="button"
              onClick={() => router.refresh()}
              className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Actualizar
            </button>

            <button
              type="button"
              onClick={handleLogout}
              className="inline-flex items-center gap-1 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-700 hover:bg-rose-100"
            >
              <LogOut className="h-3.5 w-3.5" />
              Salir
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl space-y-6 px-4 pt-6">
        {migracionPendiente && (
          <div className="flex items-start gap-3 rounded-2xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-600" />
            <div>
              <p className="font-bold">Migración SQL pendiente en Supabase (`camrevoc-campa`)</p>
              <p className="mt-0.5 text-xs">
                Todavía no se ejecutó <code>docs/sql/2026-ravioles-pedidos.sql</code> (ni sus
                prerrequisitos) en el proyecto Supabase. Una vez aplicada manualmente la cadena de
                migraciones, los pedidos y métricas aparecerán aquí automáticamente.
              </p>
            </div>
          </div>
        )}

        {!responsableValido && !migracionPendiente && (
          <div className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-2.5 text-xs text-amber-900 print:hidden">
            <AlertCircle className="h-4 w-4 shrink-0 text-amber-600" />
            <span>
              Ingresá tu nombre en el campo <strong>Responsable</strong> en la barra superior para
              habilitar aprobaciones, rechazos, verificaciones y retiros auditables.
            </span>
          </div>
        )}

        {pedidos.some((p) => p.creditoRevertidoExternamente) && (
          <div className="flex items-start gap-2.5 rounded-xl border border-purple-300 bg-purple-50 px-4 py-3 text-xs text-purple-950 print:hidden">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-purple-700" />
            <span>
              Hay{" "}
              <strong>
                {pedidos.filter((p) => p.creditoRevertidoExternamente).length} pedido(s)
              </strong>{" "}
              cuyo crédito ya fue revertido directamente desde el Panel General de Saldos. Usá el
              botón <strong>Revertir</strong> en esas filas para sincronizar su estado y las
              métricas sin duplicar el débito.
            </span>
          </div>
        )}

        {feedback && (
          <div
            className={`flex items-center justify-between gap-2 rounded-xl border px-4 py-3 text-xs font-semibold ${
              feedback.tipo === "ok"
                ? "border-emerald-200 bg-emerald-50 text-emerald-900"
                : "border-rose-200 bg-rose-50 text-rose-900"
            }`}
          >
            <span>{feedback.texto}</span>
            <button
              type="button"
              onClick={() => setFeedback(null)}
              className="text-[11px] underline opacity-75 hover:opacity-100"
            >
              Cerrar
            </button>
          </div>
        )}

        {/* 8 KPIs solicitados */}
        <section className="grid grid-cols-2 gap-3 sm:grid-cols-4 print:hidden">
          <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
            <p className="text-[11px] font-semibold uppercase text-slate-400">Total pedidos</p>
            <p className="mt-1 text-2xl font-extrabold text-slate-900">{metricas.totalPedidos}</p>
            <p className="text-[11px] text-slate-500">
              {metricas.pedidosAprobados} aprob. · {metricas.pedidosRechazados} rech. ·{" "}
              {metricas.pedidosRevertidos} rev.
            </p>
          </div>
          <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
            <p className="text-[11px] font-semibold uppercase text-amber-700">Cajas de pollo</p>
            <p className="mt-1 text-2xl font-extrabold text-slate-900">
              {metricas.cajasPolloVendidas}
            </p>
            <p className="text-[11px] text-slate-500">
              Aprobadas: {metricas.cajasPolloAprobadas}
            </p>
          </div>
          <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
            <p className="text-[11px] font-semibold uppercase text-emerald-700">Cajas de verdura</p>
            <p className="mt-1 text-2xl font-extrabold text-slate-900">
              {metricas.cajasVerduraVendidas}
            </p>
            <p className="text-[11px] text-slate-500">
              Aprobadas: {metricas.cajasVerduraAprobadas}
            </p>
          </div>
          <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
            <p className="text-[11px] font-semibold uppercase text-slate-500">
              Total cajas vendidas
            </p>
            <p className="mt-1 text-2xl font-extrabold text-slate-900">
              {metricas.totalCajasVendidas}
            </p>
            <p className="text-[11px] text-slate-500">
              Aprobadas: {metricas.totalCajasAprobadas} · Retiradas: {metricas.totalCajasRetiradas}
            </p>
          </div>

          <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
            <p className="text-[11px] font-semibold uppercase text-slate-500">
              Recaudación esperada
            </p>
            <p className="mt-1 text-xl font-extrabold text-slate-900">
              {formatPrecioRavioles(metricas.recaudacionEsperada)}
            </p>
            <p className="text-[11px] text-slate-500">Pendientes + Aprobados</p>
          </div>
          <div className="rounded-2xl border border-emerald-200 bg-emerald-50/50 p-4 shadow-xs">
            <p className="text-[11px] font-semibold uppercase text-emerald-800">
              Recaudación aprobada
            </p>
            <p className="mt-1 text-xl font-extrabold text-emerald-900">
              {formatPrecioRavioles(metricas.recaudacionAprobada)}
            </p>
            <p className="text-[11px] text-emerald-700">Efectivamente validada</p>
          </div>
          <div className="rounded-2xl border border-indigo-200 bg-indigo-50/50 p-4 shadow-xs">
            <p className="text-[11px] font-semibold uppercase text-indigo-800">
              Créditos generados
            </p>
            <p className="mt-1 text-xl font-extrabold text-indigo-900">
              {formatPrecioRavioles(metricas.creditosGenerados)}
            </p>
            <p className="text-[11px] text-indigo-700">
              Pendientes: {formatPrecioRavioles(metricas.creditosPendientes)}
            </p>
          </div>
          <div className="rounded-2xl border border-amber-200 bg-amber-50/60 p-4 shadow-xs">
            <p className="text-[11px] font-semibold uppercase text-amber-800">
              Pendientes de revisión
            </p>
            <p className="mt-1 text-2xl font-extrabold text-amber-900">
              {metricas.pedidosPendientesRevision}
            </p>
            <p className="text-[11px] text-amber-800">
              Sin identidad en padrón: {metricas.pedidosSinIdentidad}
            </p>
          </div>
        </section>

        {/* Navegación por pestañas */}
        <nav className="flex flex-wrap gap-2 border-b border-slate-200 pb-3 print:hidden">
          {[
            {
              id: "PEDIDOS" as const,
              label: `Pedidos (${pedidos.length})`,
              icon: Package,
            },
            {
              id: "RETIRO" as const,
              label: `Entrega y Retiro 19/12 (${metricas.pedidosAprobadosPendientesRetiro} pend.)`,
              icon: CheckCircle2,
            },
            {
              id: "SALDOS" as const,
              label: `Historial de Saldos (${historialMovimientos.length})`,
              icon: Wallet,
            },
          ].map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-bold transition-colors ${
                  active
                    ? "bg-slate-900 text-white shadow-xs"
                    : "border border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                }`}
              >
                <Icon className="h-4 w-4" />
                {item.label}
              </button>
            );
          })}
        </nav>

        {/* ─── PESTAÑA 1: PEDIDOS Y APROBACIÓN ─── */}
        {tab === "PEDIDOS" && (
          <section className="space-y-4">
            <div className="grid grid-cols-1 gap-2.5 rounded-2xl border border-slate-200 bg-white p-3.5 sm:grid-cols-4">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
                <input
                  type="text"
                  value={busqueda}
                  onChange={(e) => setBusqueda(e.target.value)}
                  placeholder="Animador, DNI o código..."
                  className="w-full rounded-xl border border-slate-200 py-2 pl-9 pr-3 text-xs text-slate-900"
                />
              </div>
              <select
                value={etapaFiltro}
                onChange={(e) => setEtapaFiltro(e.target.value)}
                className="rounded-xl border border-slate-200 px-3 py-2 text-xs text-slate-800"
              >
                <option value="TODAS">Todas las etapas</option>
                {ETAPAS_RAVIOLES.map((et) => (
                  <option key={et} value={et}>
                    {et}
                  </option>
                ))}
                <option value="SIN_ETAPA">Sin etapa</option>
              </select>
              <select
                value={estadoPagoFiltro}
                onChange={(e) =>
                  setEstadoPagoFiltro(e.target.value as "TODOS" | EstadoPagoRavioles)
                }
                className="rounded-xl border border-slate-200 px-3 py-2 text-xs text-slate-800"
              >
                <option value="TODOS">Todos los estados de pago</option>
                <option value="PENDIENTE">Pendientes</option>
                <option value="APROBADO">Aprobados</option>
                <option value="RECHAZADO">Rechazados</option>
                <option value="REVERTIDO">Revertidos</option>
              </select>
              <select
                value={identidadFiltro}
                onChange={(e) =>
                  setIdentidadFiltro(e.target.value as "TODOS" | IdentidadEstadoRavioles)
                }
                className="rounded-xl border border-slate-200 px-3 py-2 text-xs text-slate-800"
              >
                <option value="TODOS">Todas las identidades</option>
                <option value="COINCIDENCIA_DECLARADA">Coincidencia declarada</option>
                <option value="NO_ENCONTRADA">DNI no encontrado</option>
                <option value="VERIFICADA_ADMIN">Verificada por admin</option>
                <option value="EXCEPCION_ADMIN">Excepción auditada</option>
              </select>
            </div>

            <div className="overflow-x-auto rounded-2xl border border-slate-200 bg-white shadow-xs">
              <table className="w-full text-left text-xs text-slate-700">
                <thead className="bg-slate-50 text-[11px] uppercase text-slate-500">
                  <tr>
                    <th className="px-4 py-3">Pedido / Fecha</th>
                    <th className="px-3 py-3">Animador e Identidad</th>
                    <th className="px-3 py-3">Etapa</th>
                    <th className="px-3 py-3 text-center">Pollo / Verdura</th>
                    <th className="px-3 py-3 text-right">Importe / Crédito</th>
                    <th className="px-3 py-3">Estado pago</th>
                    <th className="px-4 py-3 text-right">Acciones</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {pedidosFiltrados.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-4 py-8 text-center text-slate-400">
                        No hay pedidos registrados que coincidan con los filtros.
                      </td>
                    </tr>
                  ) : (
                    pedidosFiltrados.map((p) => (
                      <tr key={p.id} className="hover:bg-slate-50/70">
                        <td className="whitespace-nowrap px-4 py-3">
                          <p className="font-mono font-bold text-slate-900">
                            RAV-{p.id.slice(0, 8).toUpperCase()}
                          </p>
                          <p className="text-[11px] text-slate-400">{formatFechaAr(p.created_at)}</p>
                        </td>

                        <td className="px-3 py-3">
                          <p className="font-bold text-slate-900">
                            {p.persona
                              ? `${p.persona.apellido}, ${p.persona.nombre}`
                              : `${p.apellido}, ${p.nombre}`}
                          </p>
                          <p className="font-mono text-[11px] text-slate-500">
                            DNI {p.dni}
                            {p.persona && p.persona.dni !== p.dni
                              ? ` → padrón ${p.persona.dni}`
                              : ""}
                          </p>
                          <div className="mt-1">
                            {p.identidad_estado === "NO_ENCONTRADA" && (
                              <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-900">
                                <UserX className="h-3 w-3" />
                                DNI no encontrado
                              </span>
                            )}
                            {p.identidad_estado === "COINCIDENCIA_DECLARADA" && (
                              <span className="inline-flex items-center gap-1 rounded-full bg-sky-100 px-2 py-0.5 text-[10px] font-semibold text-sky-900">
                                Coincidencia declarada
                              </span>
                            )}
                            {p.identidad_estado === "VERIFICADA_ADMIN" && (
                              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-900">
                                <UserCheck className="h-3 w-3" />
                                Verificada admin
                              </span>
                            )}
                            {p.identidad_estado === "EXCEPCION_ADMIN" && (
                              <span className="inline-flex items-center gap-1 rounded-full bg-amber-200 px-2 py-0.5 text-[10px] font-bold text-amber-950">
                                <ShieldAlert className="h-3 w-3" />
                                Excepción auditada
                              </span>
                            )}
                          </div>
                        </td>

                        <td className="px-3 py-3 text-slate-600">
                          {p.persona ? p.persona.etapa_referencia || "—" : p.etapa || "—"}
                        </td>

                        <td className="px-3 py-3 text-center">
                          <p className="font-bold text-slate-900">
                            {p.cajas_pollo} P · {p.cajas_verdura} V
                          </p>
                          <p className="text-[11px] text-slate-500">{p.total_cajas} cajas</p>
                        </td>

                        <td className="whitespace-nowrap px-3 py-3 text-right">
                          <p className="font-bold text-slate-900">
                            {formatPrecioRavioles(p.importe_total)}
                          </p>
                          <p className="text-[11px] font-semibold text-emerald-700">
                            +{formatPrecioRavioles(p.credito_total)} créd.
                          </p>
                        </td>

                        <td className="px-3 py-3">
                          {p.estado_pago === "PENDIENTE" && (
                            <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-bold text-amber-800">
                              Pendiente
                            </span>
                          )}
                          {p.estado_pago === "APROBADO" && (
                            <div>
                              <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-bold text-emerald-800">
                                Aprobado
                              </span>
                              {p.estado_retiro === "RETIRADO" && (
                                <span className="ml-1 rounded-full bg-slate-200 px-2 py-0.5 text-[10px] font-bold text-slate-700">
                                  Retirado
                                </span>
                              )}
                              {p.creditoRevertidoExternamente && (
                                <p className="mt-0.5 text-[10px] font-bold text-purple-700">
                                  Revertido en Saldos (sincronizar)
                                </p>
                              )}
                              <p className="mt-0.5 text-[10px] text-slate-400">
                                {p.revisado_por}
                              </p>
                            </div>
                          )}
                          {p.estado_pago === "RECHAZADO" && (
                            <div>
                              <span className="rounded-full bg-rose-100 px-2.5 py-0.5 text-[11px] font-bold text-rose-800">
                                Rechazado
                              </span>
                              {p.motivo_rechazo && (
                                <p className="mt-0.5 max-w-[160px] truncate text-[10px] text-rose-600">
                                  {p.motivo_rechazo}
                                </p>
                              )}
                            </div>
                          )}
                          {p.estado_pago === "REVERTIDO" && (
                            <div>
                              <span className="rounded-full bg-purple-100 px-2.5 py-0.5 text-[11px] font-bold text-purple-800">
                                Revertido
                              </span>
                              {p.revertido_por && (
                                <p className="mt-0.5 text-[10px] text-purple-600">
                                  {p.revertido_por}
                                </p>
                              )}
                            </div>
                          )}
                        </td>

                        <td className="px-4 py-3 text-right">
                          <div className="flex flex-wrap items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => handleVerComprobante(p.id)}
                              title="Ver comprobante privado"
                              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
                            >
                              <ExternalLink className="h-3 w-3" />
                              Comp.
                            </button>

                            <button
                              type="button"
                              onClick={() => setPedidoDetalle(p)}
                              title="Ver detalle, auditoría e historial de saldo"
                              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
                            >
                              <Eye className="h-3 w-3" />
                              Ver
                            </button>

                            {p.estado_pago === "PENDIENTE" &&
                              p.identidad_estado === "NO_ENCONTRADA" && (
                                <button
                                  type="button"
                                  disabled={!responsableValido || isPending}
                                  onClick={() => setPedidoResolver(p)}
                                  className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-amber-700 disabled:opacity-40"
                                >
                                  <UserCheck className="h-3 w-3" />
                                  Verificar DNI
                                </button>
                              )}

                            {p.estado_pago === "PENDIENTE" && p.persona_id && (
                              <button
                                type="button"
                                disabled={!responsableValido || isPending}
                                onClick={() => handleAprobar(p)}
                                className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-emerald-700 disabled:opacity-40"
                              >
                                <CheckCircle2 className="h-3 w-3" />
                                Aprobar
                              </button>
                            )}

                            {p.estado_pago === "PENDIENTE" && (
                              <button
                                type="button"
                                disabled={!responsableValido || isPending}
                                onClick={() => {
                                  setMotivoModal("");
                                  setModalAccion({ tipo: "RECHAZAR", pedido: p });
                                }}
                                className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2 py-1 text-[11px] font-bold text-rose-700 hover:bg-rose-100 disabled:opacity-40"
                              >
                                <XCircle className="h-3 w-3" />
                                Rechazar
                              </button>
                            )}

                            {p.estado_pago === "APROBADO" && (
                              <button
                                type="button"
                                disabled={!responsableValido || isPending}
                                onClick={() => {
                                  setMotivoModal("");
                                  setModalAccion({ tipo: "REVERTIR", pedido: p });
                                }}
                                className="inline-flex items-center gap-1 rounded-lg border border-purple-200 bg-purple-50 px-2 py-1 text-[11px] font-bold text-purple-700 hover:bg-purple-100 disabled:opacity-40"
                              >
                                <RotateCcw className="h-3 w-3" />
                                Revertir
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {/* ─── PESTAÑA 2: ENTREGA Y RETIRO 19/12 ─── */}
        {tab === "RETIRO" && (
          <RaviolesRetiroSection
            pedidos={pedidos}
            disabledMutaciones={!responsableValido}
            isBusy={isPending}
            onToggleRetiro={handleToggleRetiro}
          />
        )}

        {/* ─── PESTAÑA 3: HISTORIAL DE MOVIMIENTOS DE SALDO ─── */}
        {tab === "SALDOS" && (
          <section className="space-y-3">
            <div className="flex flex-col gap-3 rounded-2xl border border-slate-200 bg-white p-4 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="text-sm font-extrabold text-slate-900">
                  Historial auditable en libro mayor (<code>public.saldos_movimientos</code>)
                </h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  Muestra los movimientos de categoría <code>VENTA_RAVIOLES</code> y los movimientos
                  de las personas vinculadas a pedidos de ravioles. Ningún movimiento se borra; las
                  correcciones se registran mediante movimientos compensatorios.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setMostrarImportadorHistorico(true)}
                disabled={migracionPendiente}
                className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl bg-amber-600 px-3.5 py-2 text-xs font-bold text-white shadow-xs hover:bg-amber-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <FileSpreadsheet className="h-4 w-4" />
                Importar histórico (CSV)
              </button>
            </div>

            <div className="overflow-x-auto rounded-2xl border border-slate-200 bg-white shadow-xs">
              <table className="w-full text-left text-xs text-slate-700">
                <thead className="bg-slate-50 text-[11px] uppercase text-slate-500">
                  <tr>
                    <th className="px-4 py-3">Fecha</th>
                    <th className="px-3 py-3">Persona</th>
                    <th className="px-3 py-3">Tipo / Categoría</th>
                    <th className="px-3 py-3">Concepto y Referencia</th>
                    <th className="px-3 py-3">Responsable</th>
                    <th className="px-4 py-3 text-right">Importe</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {historialMovimientos.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-4 py-8 text-center text-slate-400">
                        Sin movimientos registrados aún.
                      </td>
                    </tr>
                  ) : (
                    historialMovimientos.map((m) => (
                      <tr key={m.id} className="hover:bg-slate-50/70">
                        <td className="whitespace-nowrap px-4 py-3 text-slate-500">
                          {formatFechaAr(m.created_at)}
                        </td>
                        <td className="px-3 py-3">
                          <p className="font-bold text-slate-900">
                            {m.personaApellido}, {m.personaNombre}
                          </p>
                          <p className="font-mono text-[11px] text-slate-400">
                            DNI {m.personaDni}
                          </p>
                        </td>
                        <td className="px-3 py-3">
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                              m.tipo === "CREDITO"
                                ? "bg-emerald-100 text-emerald-800"
                                : "bg-rose-100 text-rose-800"
                            }`}
                          >
                            {m.tipo}
                          </span>
                          <span className="ml-1.5 text-[11px] text-slate-500">{m.categoria}</span>
                          {m.estaRevertido && (
                            <span className="ml-1.5 rounded bg-purple-100 px-1.5 py-0.5 text-[10px] font-semibold text-purple-700">
                              Revertido
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-3">
                          <p className="text-slate-800">{m.concepto}</p>
                          {m.referencia_origen && (
                            <p className="font-mono text-[10px] text-slate-400">
                              {m.referencia_origen}
                            </p>
                          )}
                        </td>
                        <td className="px-3 py-3 text-slate-600">{m.responsable}</td>
                        <td className="whitespace-nowrap px-4 py-3 text-right font-extrabold text-slate-900">
                          {m.tipo === "CREDITO" ? "+" : "-"}
                          {formatPrecioRavioles(m.importe)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>
        )}
      </main>

      {/* Modal: Resolver identidad / Excepción auditada */}
      {pedidoResolver && (
        <ResolverIdentidadModal
          pedido={pedidoResolver}
          personas={personas}
          responsable={responsable.trim()}
          onClose={() => setPedidoResolver(null)}
          onResolved={(msg) => {
            setPedidoResolver(null);
            setFeedback({ tipo: "ok", texto: msg });
            router.refresh();
          }}
        />
      )}

      {/* Modal: Detalle, auditoría e historial de saldo */}
      {pedidoDetalle && (
        <PedidoDetalleModal
          pedido={pedidoDetalle}
          movimientosPersona={
            pedidoDetalle.persona_id ? movimientosPorPersona.get(pedidoDetalle.persona_id) || [] : []
          }
          onClose={() => setPedidoDetalle(null)}
          onVerComprobante={handleVerComprobante}
        />
      )}

      {/* Modal: Importador histórico de ganancias de Ravioles */}
      {mostrarImportadorHistorico && (
        <ImportadorHistoricoModal
          responsableDefault={responsable.trim()}
          onClose={() => setMostrarImportadorHistorico(false)}
          onImported={(msg) => {
            setFeedback({ tipo: "ok", texto: msg });
          }}
        />
      )}

      {/* Modal: Rechazar pedido o Revertir aprobación */}
      {modalAccion && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form
            onSubmit={handleConfirmarModalAccion}
            className="w-full max-w-md space-y-4 rounded-2xl bg-white p-5 shadow-2xl"
          >
            <h3 className="text-base font-extrabold text-slate-900">
              {modalAccion.tipo === "RECHAZAR"
                ? `Rechazar pedido RAV-${modalAccion.pedido.id.slice(0, 8).toUpperCase()}`
                : `Revertir aprobación RAV-${modalAccion.pedido.id.slice(0, 8).toUpperCase()}`}
            </h3>
            <p className="text-xs text-slate-600">
              {modalAccion.tipo === "RECHAZAR"
                ? "El pedido pasará a RECHAZADO y no generará ningún movimiento de saldo."
                : `Se generará un débito compensatorio de ${formatPrecioRavioles(
                    modalAccion.pedido.credito_total,
                  )} en public.saldos_movimientos (el crédito original se conserva inmutable).`}
            </p>
            <div>
              <label className="block text-xs font-semibold text-slate-700">
                Motivo obligatorio *
              </label>
              <textarea
                rows={3}
                value={motivoModal}
                onChange={(e) => setMotivoModal(e.target.value)}
                placeholder={
                  modalAccion.tipo === "RECHAZAR"
                    ? "Ej: Comprobante ilegible / monto transferido insuficiente"
                    : "Ej: Transferencia devuelta por el banco / pedido cargado por error"
                }
                className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-xs text-slate-900"
                required
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setModalAccion(null)}
                className="rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={isPending}
                className={`rounded-xl px-4 py-2 text-xs font-bold text-white disabled:opacity-60 ${
                  modalAccion.tipo === "RECHAZAR"
                    ? "bg-rose-600 hover:bg-rose-700"
                    : "bg-purple-600 hover:bg-purple-700"
                }`}
              >
                {modalAccion.tipo === "RECHAZAR" ? "Confirmar rechazo" : "Confirmar reversión"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
