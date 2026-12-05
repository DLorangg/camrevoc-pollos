"use client";

import { ExternalLink, History, Wallet, X } from "lucide-react";
import { formatPrecioRavioles } from "@/config/ravioles";
import type { RaviolesMovimientoHistorialItem, RaviolesPedidoAdmin } from "@/types/ravioles";

interface PedidoDetalleModalProps {
  pedido: RaviolesPedidoAdmin;
  movimientosPersona: RaviolesMovimientoHistorialItem[];
  onClose: () => void;
  onVerComprobante: (pedidoId: string) => void;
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

export default function PedidoDetalleModal({
  pedido,
  movimientosPersona,
  onClose,
  onVerComprobante,
}: PedidoDetalleModalProps) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
      <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-2xl bg-white p-5 shadow-2xl sm:p-6">
        <div className="flex items-start justify-between gap-3 border-b border-slate-100 pb-3">
          <div>
            <h3 className="text-base font-extrabold text-slate-900">
              Detalle Pedido RAV-{pedido.id.slice(0, 8).toUpperCase()}
            </h3>
            <p className="mt-0.5 text-xs text-slate-500">
              Creado: {formatFechaAr(pedido.created_at)} · Campaña {pedido.campania}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="mt-4 space-y-5 text-xs">
          {/* Datos del pedido e identidad */}
          <div className="grid grid-cols-1 gap-3 rounded-xl border border-slate-200 bg-slate-50 p-4 sm:grid-cols-2">
            <div>
              <p className="text-[11px] uppercase text-slate-400">Animador (declarado)</p>
              <p className="font-bold text-slate-900">
                {pedido.apellido}, {pedido.nombre}
              </p>
              <p className="font-mono text-slate-600">DNI {pedido.dni}</p>
              <p className="text-slate-500">Etapa: {pedido.etapa || "Sin etapa"}</p>
            </div>
            <div>
              <p className="text-[11px] uppercase text-slate-400">Identidad vinculada</p>
              <p className="font-bold text-slate-900">{pedido.identidad_estado}</p>
              {pedido.persona ? (
                <p className="text-slate-700">
                  {pedido.persona.apellido}, {pedido.persona.nombre} (DNI{" "}
                  <span className="font-mono">{pedido.persona.dni}</span>)
                </p>
              ) : (
                <p className="font-semibold text-amber-700">Sin persona vinculada</p>
              )}
              {pedido.identidad_excepcion_motivo && (
                <p className="mt-1 rounded bg-amber-100 px-2 py-1 text-[11px] text-amber-950">
                  Motivo excepción: {pedido.identidad_excepcion_motivo}
                </p>
              )}
            </div>

            <div>
              <p className="text-[11px] uppercase text-slate-400">Detalle comercial (snapshot)</p>
              <p className="font-bold text-slate-900">
                {pedido.cajas_pollo} pollo + {pedido.cajas_verdura} verdura = {pedido.total_cajas}{" "}
                cajas
              </p>
              <p className="text-slate-700">
                Importe: <strong>{formatPrecioRavioles(pedido.importe_total)}</strong> (
                {formatPrecioRavioles(pedido.precio_caja)}/caja)
              </p>
              <p className="text-emerald-700">
                Crédito: <strong>{formatPrecioRavioles(pedido.credito_total)}</strong> (
                {formatPrecioRavioles(pedido.credito_caja)}/caja)
              </p>
            </div>

            <div>
              <p className="text-[11px] uppercase text-slate-400">Estados y auditoría</p>
              <p>
                Pago: <strong>{pedido.estado_pago}</strong>
                {pedido.revisado_por ? ` (${pedido.revisado_por} · ${formatFechaAr(pedido.revisado_at)})` : ""}
              </p>
              {pedido.motivo_rechazo && (
                <p className="text-rose-700">Rechazo: {pedido.motivo_rechazo}</p>
              )}
              {pedido.motivo_reversion && (
                <p className="text-purple-700">
                  Reversión ({pedido.revertido_por}): {pedido.motivo_reversion}
                </p>
              )}
              <p className="mt-1">
                Retiro: <strong>{pedido.estado_retiro}</strong>
                {pedido.retiro_registrado_por
                  ? ` (${pedido.retiro_registrado_por} · ${formatFechaAr(pedido.retirado_at)})`
                  : ""}
              </p>
            </div>
          </div>

          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={() => onVerComprobante(pedido.id)}
              className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-3.5 py-2 text-xs font-bold text-white hover:bg-slate-800"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              Abrir comprobante privado (enlace 120s)
            </button>
            {pedido.saldoDisponiblePersona !== null && (
              <div className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-50 px-3 py-1.5 font-bold text-emerald-800">
                <Wallet className="h-3.5 w-3.5" />
                Saldo actual persona: {formatPrecioRavioles(pedido.saldoDisponiblePersona)}
              </div>
            )}
          </div>

          {/* Bitácora de eventos del pedido */}
          <div>
            <h4 className="mb-2 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-slate-600">
              <History className="h-3.5 w-3.5" />
              Bitácora inmutable del pedido ({pedido.eventos.length})
            </h4>
            <div className="space-y-1.5">
              {pedido.eventos.map((ev) => (
                <div
                  key={ev.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-100 bg-slate-50 px-3 py-2"
                >
                  <div>
                    <span className="font-bold text-slate-800">{ev.tipo}</span>
                    <span className="ml-2 text-slate-500">por {ev.responsable}</span>
                  </div>
                  <span className="text-[11px] text-slate-400">{formatFechaAr(ev.created_at)}</span>
                </div>
              ))}
            </div>
          </div>

          {/* Historial de movimientos de saldo de la persona */}
          {pedido.persona_id && (
            <div>
              <h4 className="mb-2 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-slate-600">
                <Wallet className="h-3.5 w-3.5" />
                Movimientos en libro mayor de saldos ({movimientosPersona.length})
              </h4>
              {movimientosPersona.length === 0 ? (
                <p className="rounded-lg bg-slate-50 p-3 text-slate-500">
                  Sin movimientos registrados todavía.
                </p>
              ) : (
                <div className="max-h-48 overflow-y-auto rounded-xl border border-slate-200">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-slate-50 text-[11px] uppercase text-slate-500">
                      <tr>
                        <th className="px-3 py-2">Fecha</th>
                        <th className="px-3 py-2">Tipo</th>
                        <th className="px-3 py-2">Concepto</th>
                        <th className="px-3 py-2 text-right">Importe</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {movimientosPersona.map((m) => (
                        <tr key={m.id}>
                          <td className="whitespace-nowrap px-3 py-2 text-slate-500">
                            {formatFechaAr(m.created_at)}
                          </td>
                          <td className="px-3 py-2">
                            <span
                              className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                                m.tipo === "CREDITO"
                                  ? "bg-emerald-100 text-emerald-800"
                                  : "bg-rose-100 text-rose-800"
                              }`}
                            >
                              {m.tipo}
                            </span>
                            {m.estaRevertido && (
                              <span className="ml-1 text-[10px] text-purple-600">(revertido)</span>
                            )}
                          </td>
                          <td className="px-3 py-2 text-slate-700">{m.concepto}</td>
                          <td className="whitespace-nowrap px-3 py-2 text-right font-bold text-slate-900">
                            {m.tipo === "CREDITO" ? "+" : "-"}
                            {formatPrecioRavioles(m.importe)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
