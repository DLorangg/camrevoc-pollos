"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  FileText,
  Loader2,
  RotateCcw,
  Search,
  Wallet,
  X,
  XCircle,
} from "lucide-react";
import type {
  EstadoSolicitudPagoSaldo,
  SolicitudPagoSaldoAdmin,
  TipoErrorCargaSaldos,
} from "@/types/campamento";
import { formatPrecio } from "@/config/campamento";
import {
  aprobarSolicitudPagoSaldoAction,
  rechazarSolicitudPagoSaldoAction,
  revertirSolicitudPagoSaldoAction,
} from "@/app/campamento/actions/saldos-actions";
import { obtenerUrlFirmadaComprobanteSolicitudSaldo } from "@/app/campamento/actions/comprobantes-privados";

interface SolicitudesPagoSaldoSectionProps {
  solicitudes: SolicitudPagoSaldoAdmin[];
  migracionPendiente?: boolean;
  errorCarga?: string | null;
  errorTipo?: TipoErrorCargaSaldos | null;
}

type FiltroEstado = "TODAS" | EstadoSolicitudPagoSaldo;

const BADGE_ESTADO: Record<EstadoSolicitudPagoSaldo, { label: string; cls: string }> = {
  PENDIENTE: {
    label: "Pendiente",
    cls: "bg-amber-100 text-amber-900 border border-amber-200",
  },
  APROBADA: {
    label: "Aprobada",
    cls: "bg-emerald-100 text-emerald-900 border border-emerald-200",
  },
  RECHAZADA: {
    label: "Rechazada",
    cls: "bg-rose-100 text-rose-900 border border-rose-200",
  },
  REVERTIDA: {
    label: "Revertida",
    cls: "bg-slate-200 text-slate-700 border border-slate-300",
  },
};

function formatFechaHora(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("es-AR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function SolicitudesPagoSaldoSection({
  solicitudes,
  migracionPendiente = false,
  errorCarga = null,
  errorTipo = null,
}: SolicitudesPagoSaldoSectionProps) {
  const router = useRouter();
  const [filtroEstado, setFiltroEstado] = useState<FiltroEstado>("PENDIENTE");
  const [busqueda, setBusqueda] = useState("");
  const [abriendoComprobanteId, setAbriendoComprobanteId] = useState<string | null>(null);
  const [errorComprobante, setErrorComprobante] = useState<string | null>(null);

  // Modales de acción administrativa
  const [modalAccion, setModalAccion] = useState<{
    tipo: "APROBAR" | "RECHAZAR" | "REVERTIR";
    solicitud: SolicitudPagoSaldoAdmin;
  } | null>(null);
  const [responsable, setResponsable] = useState("Admin General");
  const [motivoOObservacion, setMotivoOObservacion] = useState("");
  const [errorModal, setErrorModal] = useState<string | null>(null);
  const [isProcessing, startTransition] = useTransition();

  const metricas = useMemo(() => {
    let pendientes = 0;
    let aprobadas = 0;
    let rechazadas = 0;
    let revertidas = 0;
    let totalSaldoPendiente = 0;
    let totalSaldoAprobado = 0;

    for (const s of solicitudes) {
      if (s.estado === "PENDIENTE") {
        pendientes++;
        totalSaldoPendiente += s.monto_saldo;
      } else if (s.estado === "APROBADA") {
        aprobadas++;
        totalSaldoAprobado += s.monto_saldo;
      } else if (s.estado === "RECHAZADA") {
        rechazadas++;
      } else if (s.estado === "REVERTIDA") {
        revertidas++;
      }
    }
    return {
      pendientes,
      aprobadas,
      rechazadas,
      revertidas,
      totalSaldoPendiente,
      totalSaldoAprobado,
    };
  }, [solicitudes]);

  const filtradas = useMemo(() => {
    const q = busqueda.trim().toLowerCase();
    const qDigits = q.replace(/\D/g, "");
    return solicitudes.filter((s) => {
      if (filtroEstado !== "TODAS" && s.estado !== filtroEstado) return false;
      if (!q) return true;
      const full = `${s.inscriptoApellido} ${s.inscriptoNombre}`.toLowerCase();
      const rev = `${s.inscriptoNombre} ${s.inscriptoApellido}`.toLowerCase();
      return (
        full.includes(q) ||
        rev.includes(q) ||
        (qDigits.length >= 1 && s.inscriptoDni.includes(qDigits)) ||
        s.destino.toLowerCase().includes(q) ||
        s.etapa.toLowerCase().includes(q)
      );
    });
  }, [solicitudes, filtroEstado, busqueda]);

  const handleVerComprobante = async (solicitudId: string) => {
    if (abriendoComprobanteId) return;
    setAbriendoComprobanteId(solicitudId);
    setErrorComprobante(null);

    const popup = typeof window !== "undefined" ? window.open("", "_blank") : null;
    if (popup) popup.opener = null;

    try {
      const res = await obtenerUrlFirmadaComprobanteSolicitudSaldo(solicitudId);
      if (!res.ok) {
        if (popup && !popup.closed) popup.close();
        setErrorComprobante(res.error);
        return;
      }
      if (popup && !popup.closed) {
        popup.location.replace(res.signedUrl);
      } else {
        window.open(res.signedUrl, "_blank", "noopener,noreferrer");
      }
    } catch {
      if (popup && !popup.closed) popup.close();
      setErrorComprobante("No se pudo abrir el comprobante en este momento.");
    } finally {
      setAbriendoComprobanteId(null);
    }
  };

  const abrirModal = (
    tipo: "APROBAR" | "RECHAZAR" | "REVERTIR",
    solicitud: SolicitudPagoSaldoAdmin,
  ) => {
    setErrorModal(null);
    setMotivoOObservacion("");
    setModalAccion({ tipo, solicitud });
  };

  const handleConfirmarAccion = (e: React.FormEvent) => {
    e.preventDefault();
    if (!modalAccion || isProcessing) return;
    setErrorModal(null);

    const { tipo, solicitud } = modalAccion;

    startTransition(async () => {
      if (tipo === "APROBAR") {
        const res = await aprobarSolicitudPagoSaldoAction({
          solicitudId: solicitud.id,
          responsable,
          observacionAdmin: motivoOObservacion.trim() || null,
        });
        if (res.ok) {
          setModalAccion(null);
          router.refresh();
        } else {
          setErrorModal(res.error || "No se pudo aprobar la solicitud.");
        }
        return;
      }

      if (tipo === "RECHAZAR") {
        const res = await rechazarSolicitudPagoSaldoAction({
          solicitudId: solicitud.id,
          motivo: motivoOObservacion,
          responsable,
        });
        if (res.ok) {
          setModalAccion(null);
          router.refresh();
        } else {
          setErrorModal(res.error || "No se pudo rechazar la solicitud.");
        }
        return;
      }

      const res = await revertirSolicitudPagoSaldoAction({
        solicitudId: solicitud.id,
        motivo: motivoOObservacion,
        responsable,
      });
      if (res.ok) {
        setModalAccion(null);
        router.refresh();
      } else {
        setErrorModal(res.error || "No se pudo revertir la solicitud.");
      }
    });
  };

  return (
    <section className="space-y-5">
      {migracionPendiente && (
        <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 text-xs text-amber-950">
          <p className="font-bold">Migración 9 pendiente de ejecución manual en Supabase</p>
          <p className="mt-1">
            Ejecutá manualmente <code>docs/sql/2026-campamento-pagos-con-saldo.sql</code> en el SQL
            Editor de <code>camrevoc-campa</code> para habilitar las solicitudes y la aprobación
            atómica de pagos con saldo a favor.
          </p>
        </div>
      )}

      {errorCarga && !migracionPendiente && (
        <div
          role="alert"
          className="rounded-2xl border border-rose-300 bg-rose-50 p-4 text-xs text-rose-950 space-y-1"
        >
          <div className="flex items-center gap-2 font-bold text-rose-900">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>
              Error al cargar solicitudes de pago con saldo
              {errorTipo ? ` (${errorTipo})` : ""}
            </span>
          </div>
          <p>{errorCarga}</p>
        </div>
      )}

      {errorComprobante && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-800"
        >
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{errorComprobante}</span>
          </div>
          <button
            type="button"
            onClick={() => setErrorComprobante(null)}
            className="text-rose-600 hover:text-rose-900 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Métricas */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-2xl border border-amber-200 bg-amber-50/70 p-4 shadow-2xs">
          <span className="text-[11px] font-bold uppercase tracking-wider text-amber-800">
            Pendientes de revisión
          </span>
          <p className="mt-1 text-2xl font-black text-amber-950">{metricas.pendientes}</p>
          <p className="text-[11px] text-amber-800">
            Saldo solicitado: {formatPrecio(metricas.totalSaldoPendiente)}
          </p>
        </div>
        <div className="rounded-2xl border border-emerald-200 bg-emerald-50/70 p-4 shadow-2xs">
          <span className="text-[11px] font-bold uppercase tracking-wider text-emerald-800">
            Aprobadas
          </span>
          <p className="mt-1 text-2xl font-black text-emerald-900">{metricas.aprobadas}</p>
          <p className="text-[11px] text-emerald-700">
            Aplicado: {formatPrecio(metricas.totalSaldoAprobado)}
          </p>
        </div>
        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
            Rechazadas
          </span>
          <p className="mt-1 text-2xl font-black text-rose-700">{metricas.rechazadas}</p>
        </div>
        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
            Revertidas
          </span>
          <p className="mt-1 text-2xl font-black text-slate-700">{metricas.revertidas}</p>
        </div>
      </div>

      {/* Filtros y búsqueda */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
        <div className="flex flex-wrap items-center gap-1.5">
          {(["PENDIENTE", "APROBADA", "RECHAZADA", "REVERTIDA", "TODAS"] as FiltroEstado[]).map(
            (st) => (
              <button
                key={st}
                type="button"
                onClick={() => setFiltroEstado(st)}
                className={`rounded-xl px-3 py-1.5 text-xs font-bold transition-colors cursor-pointer ${
                  filtroEstado === st
                    ? "bg-slate-900 text-white"
                    : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                }`}
              >
                {st === "TODAS"
                  ? `Todas (${solicitudes.length})`
                  : st === "PENDIENTE"
                    ? `Pendientes (${metricas.pendientes})`
                    : st === "APROBADA"
                      ? `Aprobadas (${metricas.aprobadas})`
                      : st === "RECHAZADA"
                        ? `Rechazadas (${metricas.rechazadas})`
                        : `Revertidas (${metricas.revertidas})`}
              </button>
            ),
          )}
        </div>

        <div className="relative sm:w-64">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            value={busqueda}
            onChange={(e) => setBusqueda(e.target.value)}
            placeholder="Buscar DNI, nombre o etapa..."
            className="w-full rounded-xl border border-slate-300 py-1.5 pl-9 pr-3 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
          />
        </div>
      </div>

      {/* Lista de solicitudes */}
      {filtradas.length === 0 ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-10 text-center text-xs text-slate-500">
          <Wallet className="mx-auto h-7 w-7 text-slate-300" />
          <p className="mt-2 font-bold text-slate-700">
            No hay solicitudes de pago con saldo para el filtro seleccionado
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {filtradas.map((sol) => {
            const badge = BADGE_ESTADO[sol.estado];
            const totalOperacion = sol.monto_saldo + sol.monto_complemento;
            const excedeDeudaAhora =
              sol.estado === "PENDIENTE" && totalOperacion > sol.deudaActualCampamento;
            const bloqueadaPorBaja = sol.estado === "PENDIENTE" && sol.inscriptoEstado === "BAJA";
            const bloqueadaPorSaldo = sol.estado === "PENDIENTE" && !sol.saldoSuficienteAhora;
            const reversionBloqueada =
              sol.estado === "APROBADA" && (sol.inscriptoEstado === "BAJA" || sol.tieneDevolucion);

            return (
              <div
                key={sol.id}
                className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 shadow-2xs space-y-3"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-black text-slate-900">
                        {sol.inscriptoApellido}, {sol.inscriptoNombre}
                      </h3>
                      <span className="rounded-full bg-slate-100 px-2 py-0.5 font-mono text-[11px] font-semibold text-slate-600">
                        DNI {sol.inscriptoDni}
                      </span>
                      <span
                        className={`rounded-full px-2.5 py-0.5 text-[10px] font-extrabold uppercase ${badge.cls}`}
                      >
                        {badge.label}
                      </span>
                      {sol.inscriptoEstado === "BAJA" && (
                        <span className="rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-bold text-rose-800">
                          INSCRIPTO EN BAJA
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-xs text-slate-500">
                      {sol.etapa} · Campamento <strong>{sol.destino}</strong> · Solicitado el{" "}
                      {formatFechaHora(sol.created_at)}
                    </p>
                  </div>

                  {sol.comprobante_url && (
                    <button
                      type="button"
                      disabled={abriendoComprobanteId === sol.id}
                      onClick={() => handleVerComprobante(sol.id)}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-sky-200 bg-sky-50 px-3 py-1.5 text-xs font-bold text-sky-900 hover:bg-sky-100 cursor-pointer disabled:opacity-50"
                    >
                      {abriendoComprobanteId === sol.id ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <FileText className="h-3.5 w-3.5" />
                      )}
                      <span>Ver comprobante</span>
                      <ExternalLink className="h-3 w-3" />
                    </button>
                  )}
                </div>

                {/* Cuadro financiero en vivo */}
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 rounded-xl border border-slate-100 bg-slate-50 p-3 text-xs">
                  <div>
                    <span className="block text-[10px] font-bold uppercase text-slate-400">
                      Saldo a aplicar
                    </span>
                    <span className="text-sm font-black text-emerald-700">
                      {formatPrecio(sol.monto_saldo)}
                    </span>
                  </div>
                  <div>
                    <span className="block text-[10px] font-bold uppercase text-slate-400">
                      {sol.monto_complemento === 0
                        ? "Complemento"
                        : sol.es_efectivo
                          ? "Complemento efectivo"
                          : "Transferencia comp."}
                    </span>
                    <span className="text-sm font-black text-sky-700">
                      {sol.monto_complemento === 0
                        ? "Sin complemento (100% saldo)"
                        : formatPrecio(sol.monto_complemento)}
                    </span>
                    {sol.es_efectivo && sol.recibido_por && (
                      <span className="block text-[10px] text-slate-500">
                        Recibió: {sol.recibido_por}
                      </span>
                    )}
                  </div>
                  <div>
                    <span className="block text-[10px] font-bold uppercase text-slate-400">
                      Saldo disponible HOY
                    </span>
                    <span
                      className={`text-sm font-black ${
                        sol.estado === "PENDIENTE" && !sol.saldoSuficienteAhora
                          ? "text-rose-700"
                          : "text-slate-900"
                      }`}
                    >
                      {formatPrecio(sol.saldoDisponibleActual)}
                    </span>
                  </div>
                  <div>
                    <span className="block text-[10px] font-bold uppercase text-slate-400">
                      Deuda campamento HOY
                    </span>
                    <span className="text-sm font-black text-amber-800">
                      {formatPrecio(sol.deudaActualCampamento)}
                    </span>
                  </div>
                </div>

                {/* Alertas en vivo para solicitudes PENDIENTE */}
                {bloqueadaPorSaldo && (
                  <div className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-900">
                    <AlertCircle className="h-4 w-4 shrink-0 text-rose-600" />
                    <span>
                      Saldo insuficiente en este momento ({formatPrecio(sol.saldoDisponibleActual)}{" "}
                      disponibles vs {formatPrecio(sol.monto_saldo)} solicitados). PostgreSQL
                      rechazará la aprobación.
                    </span>
                  </div>
                )}

                {excedeDeudaAhora && (
                  <div className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-900">
                    <AlertCircle className="h-4 w-4 shrink-0 text-amber-600" />
                    <span>
                      El total solicitado ({formatPrecio(totalOperacion)}) supera la deuda actual
                      del campamento ({formatPrecio(sol.deudaActualCampamento)}).
                    </span>
                  </div>
                )}

                {sol.estado === "PENDIENTE" && sol.montoPagosPendientesTradicionales > 0 && (
                  <div className="flex items-center gap-2 rounded-xl border border-sky-200 bg-sky-50 px-3 py-2 text-xs font-semibold text-sky-900">
                    <AlertCircle className="h-4 w-4 shrink-0 text-sky-600" />
                    <span>
                      Atención: este inscripto también tiene comprobantes tradicionales en revisión
                      en su etapa por {formatPrecio(sol.montoPagosPendientesTradicionales)}.
                      Verificá para evitar aprobaciones superpuestas.
                    </span>
                  </div>
                )}

                {sol.comprobanteDuplicadoCount > 1 && (
                  <div className="flex items-center gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-950">
                    <AlertCircle className="h-4 w-4 shrink-0 text-amber-700" />
                    <span>
                      Comprobante repetido: este archivo coincide (SHA-256) con{" "}
                      {sol.comprobanteDuplicadoCount} solicitudes activas/aprobadas. Revisá que no
                      se esté reutilizando el mismo comprobante.
                    </span>
                  </div>
                )}

                {(sol.contacto_telefono || sol.observaciones) && (
                  <div className="text-xs text-slate-600 space-y-0.5">
                    {sol.contacto_telefono && (
                      <p>
                        <strong>Contacto:</strong> {sol.contacto_telefono}
                      </p>
                    )}
                    {sol.observaciones && (
                      <p>
                        <strong>Obs. familia:</strong> {sol.observaciones}
                      </p>
                    )}
                  </div>
                )}

                {/* Trazabilidad de resolución / reversión */}
                {sol.estado !== "PENDIENTE" && (
                  <div className="rounded-xl border border-slate-100 bg-slate-50/80 px-3 py-2 text-[11px] text-slate-600 space-y-0.5">
                    {sol.resuelto_por && (
                      <p>
                        <strong>
                          {sol.estado === "RECHAZADA" ? "Rechazada" : "Aprobada"} por:
                        </strong>{" "}
                        {sol.resuelto_por} ({formatFechaHora(sol.resuelto_at)})
                      </p>
                    )}
                    {sol.motivo_rechazo && (
                      <p className="text-rose-800">
                        <strong>Motivo de rechazo:</strong> {sol.motivo_rechazo}
                      </p>
                    )}
                    {sol.estado === "REVERTIDA" && (
                      <p className="text-slate-700">
                        <strong>Revertida por:</strong> {sol.revertido_por} (
                        {formatFechaHora(sol.revertido_at)}) — {sol.motivo_reversion}
                      </p>
                    )}
                  </div>
                )}

                {/* Acciones */}
                <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                  {sol.estado === "PENDIENTE" && (
                    <>
                      <button
                        type="button"
                        onClick={() => abrirModal("RECHAZAR", sol)}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-rose-200 bg-white px-3.5 py-1.5 text-xs font-bold text-rose-700 hover:bg-rose-50 cursor-pointer"
                      >
                        <XCircle className="h-3.5 w-3.5" />
                        Rechazar
                      </button>
                      <button
                        type="button"
                        disabled={bloqueadaPorSaldo || excedeDeudaAhora || bloqueadaPorBaja}
                        onClick={() => abrirModal("APROBAR", sol)}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-emerald-700 cursor-pointer disabled:opacity-45"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        Aprobar y debitar saldo
                      </button>
                    </>
                  )}
                  {sol.estado === "APROBADA" &&
                    (reversionBloqueada ? (
                      <span className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-[11px] font-semibold text-slate-500">
                        Reversión bloqueada (
                        {sol.inscriptoEstado === "BAJA"
                          ? "inscripto dado de baja"
                          : "devolución registrada"}
                        )
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => abrirModal("REVERTIR", sol)}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-100 cursor-pointer"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                        Revertir aprobación
                      </button>
                    ))}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Modal de confirmación Aprobar / Rechazar / Revertir */}
      {modalAccion && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-3 sm:p-4 backdrop-blur-xs"
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !isProcessing) setModalAccion(null);
          }}
        >
          <form
            onSubmit={handleConfirmarAccion}
            className="w-full max-w-md rounded-3xl border border-slate-200 bg-white p-5 sm:p-6 shadow-2xl space-y-4"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-base font-black text-slate-900">
                  {modalAccion.tipo === "APROBAR"
                    ? "Confirmar aprobación atómica"
                    : modalAccion.tipo === "RECHAZAR"
                      ? "Rechazar solicitud de saldo"
                      : "Revertir solicitud aprobada"}
                </h3>
                <p className="mt-0.5 text-xs text-slate-500">
                  {modalAccion.solicitud.inscriptoApellido},{" "}
                  {modalAccion.solicitud.inscriptoNombre} · DNI{" "}
                  {modalAccion.solicitud.inscriptoDni}
                </p>
              </div>
              <button
                type="button"
                disabled={isProcessing}
                onClick={() => setModalAccion(null)}
                className="flex h-8 w-8 items-center justify-center rounded-xl bg-slate-100 text-slate-500 hover:bg-slate-200 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs space-y-1">
              <div className="flex justify-between">
                <span className="text-slate-600">Saldo a favor:</span>
                <strong className="text-emerald-700">
                  {formatPrecio(modalAccion.solicitud.monto_saldo)}
                </strong>
              </div>
              {modalAccion.solicitud.monto_complemento > 0 && (
                <div className="flex justify-between">
                  <span className="text-slate-600">Complemento:</span>
                  <strong className="text-sky-700">
                    {formatPrecio(modalAccion.solicitud.monto_complemento)}
                  </strong>
                </div>
              )}
              {modalAccion.tipo === "APROBAR" && (
                <p className="pt-1 text-[11px] text-slate-500">
                  Se ejecutará en una única transacción PostgreSQL: débito en{" "}
                  <code>saldos_movimientos</code> + registro de pago <code>APROBADO</code> en{" "}
                  <code>pagos</code>.
                </p>
              )}
              {modalAccion.tipo === "REVERTIR" && (
                <p className="pt-1 text-[11px] text-amber-800">
                  Generará un movimiento compensatorio <code>CREDITO</code> en{" "}
                  <code>saldos_movimientos</code> (sin borrar historial) y marcará los pagos
                  asociados como <code>REVERTIDO</code>.
                </p>
              )}
            </div>

            {errorModal && (
              <div
                role="alert"
                className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 p-2.5 text-xs font-semibold text-rose-800"
              >
                <AlertCircle className="h-4 w-4 shrink-0" />
                <span>{errorModal}</span>
              </div>
            )}

            <div className="space-y-3 text-xs">
              <div>
                <label className="mb-1 block font-bold text-slate-700">Responsable *</label>
                <input
                  type="text"
                  required
                  minLength={2}
                  maxLength={120}
                  disabled={isProcessing}
                  value={responsable}
                  onChange={(e) => setResponsable(e.target.value)}
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                />
              </div>

              <div>
                <label className="mb-1 block font-bold text-slate-700">
                  {modalAccion.tipo === "APROBAR"
                    ? "Observación interna (opcional)"
                    : modalAccion.tipo === "RECHAZAR"
                      ? "Motivo de rechazo *"
                      : "Motivo de reversión *"}
                </label>
                <textarea
                  rows={3}
                  required={modalAccion.tipo !== "APROBAR"}
                  minLength={modalAccion.tipo === "APROBAR" ? 0 : 3}
                  maxLength={modalAccion.tipo === "REVERTIR" ? 180 : 300}
                  disabled={isProcessing}
                  value={motivoOObservacion}
                  onChange={(e) => setMotivoOObservacion(e.target.value)}
                  placeholder={
                    modalAccion.tipo === "APROBAR"
                      ? "Ej: Verificado comprobante complementario y saldo disponible"
                      : modalAccion.tipo === "RECHAZAR"
                        ? "Ej: Comprobante complementario ilegible o importe incorrecto"
                        : "Ej: Error de imputación solicitado por Tesorería"
                  }
                  className="w-full rounded-xl border border-slate-300 p-2.5 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none resize-none"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={isProcessing}
                onClick={() => setModalAccion(null)}
                className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={isProcessing}
                className={`inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-bold text-white cursor-pointer disabled:opacity-50 ${
                  modalAccion.tipo === "APROBAR"
                    ? "bg-emerald-600 hover:bg-emerald-700"
                    : modalAccion.tipo === "RECHAZAR"
                      ? "bg-rose-600 hover:bg-rose-700"
                      : "bg-slate-900 hover:bg-slate-800"
                }`}
              >
                {isProcessing ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>Procesando…</span>
                  </>
                ) : modalAccion.tipo === "APROBAR" ? (
                  <>
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    <span>Confirmar aprobación</span>
                  </>
                ) : modalAccion.tipo === "RECHAZAR" ? (
                  <>
                    <XCircle className="h-3.5 w-3.5" />
                    <span>Confirmar rechazo</span>
                  </>
                ) : (
                  <>
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>Confirmar reversión</span>
                  </>
                )}
              </button>
            </div>
          </form>
        </div>
      )}
    </section>
  );
}
