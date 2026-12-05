"use client";

import { useMemo, useState } from "react";
import { CheckCircle2, Clock, PackageCheck, Printer, RotateCcw, Search } from "lucide-react";
import { ENTREGA_RAVIOLES_LABEL, ETAPAS_RAVIOLES } from "@/config/ravioles";
import { agruparRetirosPorAnimador, normalizarTextoBusqueda } from "@/lib/ravioles/domain";
import type { EstadoRetiroRavioles, RaviolesPedidoAdmin } from "@/types/ravioles";

interface RaviolesRetiroSectionProps {
  pedidos: RaviolesPedidoAdmin[];
  disabledMutaciones: boolean;
  isBusy: boolean;
  onToggleRetiro: (pedido: RaviolesPedidoAdmin, retirado: boolean) => void;
}

export default function RaviolesRetiroSection({
  pedidos,
  disabledMutaciones,
  isBusy,
  onToggleRetiro,
}: RaviolesRetiroSectionProps) {
  const [busqueda, setBusqueda] = useState("");
  const [etapa, setEtapa] = useState("TODAS");
  const [filtroRetiro, setFiltroRetiro] = useState<"TODOS" | EstadoRetiroRavioles>("TODOS");
  const [incluirPendientesPago, setIncluirPendientesPago] = useState(false);

  const grupos = useMemo(() => agruparRetirosPorAnimador(pedidos), [pedidos]);

  const gruposFiltrados = useMemo(() => {
    const q = normalizarTextoBusqueda(busqueda);
    const digits = busqueda.replace(/\D/g, "");

    return grupos.filter((g) => {
      if (!incluirPendientesPago && g.pedidosAprobados.length === 0) return false;
      if (etapa !== "TODAS") {
        const et = (g.etapa || "").trim();
        if (etapa === "SIN_ETAPA") {
          if (et.length > 0) return false;
        } else if (normalizarTextoBusqueda(et) !== normalizarTextoBusqueda(etapa)) {
          return false;
        }
      }
      if (filtroRetiro === "RETIRADO" && !g.todosRetirados) return false;
      if (filtroRetiro === "PENDIENTE" && g.todosRetirados) return false;

      if (q.length > 0) {
        const full = normalizarTextoBusqueda(`${g.apellido} ${g.nombre}`);
        if (!full.includes(q) && !(digits.length > 0 && g.dni.includes(digits))) {
          return false;
        }
      }
      return true;
    });
  }, [grupos, busqueda, etapa, filtroRetiro, incluirPendientesPago]);

  const totales = useMemo(() => {
    let polloTotal = 0;
    let verduraTotal = 0;
    let retiradasTotal = 0;
    for (const g of gruposFiltrados) {
      polloTotal += g.cajasPolloAprobadas;
      verduraTotal += g.cajasVerduraAprobadas;
      retiradasTotal += g.cajasRetiradas;
    }
    return {
      animadores: gruposFiltrados.length,
      polloTotal,
      verduraTotal,
      cajasTotal: polloTotal + verduraTotal,
      retiradasTotal,
      pendientesTotal: polloTotal + verduraTotal - retiradasTotal,
    };
  }, [gruposFiltrados]);

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-emerald-200 bg-emerald-50/70 p-4">
        <div>
          <h2 className="text-base font-extrabold text-emerald-950">
            Listado Operativo de Entrega y Retiro · {ENTREGA_RAVIOLES_LABEL}
          </h2>
          <p className="mt-0.5 text-xs text-emerald-900">
            Cada animador retira sus cajas aprobadas y las distribuye. El retiro se habilita
            exclusivamente para pedidos con pago <strong>APROBADO</strong> (estado independiente del
            pago).
          </p>
        </div>
        <button
          type="button"
          onClick={() => window.print()}
          className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-300 bg-white px-3.5 py-2 text-xs font-bold text-emerald-800 hover:bg-emerald-50 print:hidden"
        >
          <Printer className="h-3.5 w-3.5" />
          Imprimir listado
        </button>
      </div>

      {/* Totales de mesa de entrega */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        <div className="rounded-xl border border-slate-200 bg-white p-3">
          <p className="text-[11px] uppercase text-slate-400">Animadores</p>
          <p className="text-xl font-extrabold text-slate-900">{totales.animadores}</p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-3">
          <p className="text-[11px] uppercase text-amber-600">Pollo aprobadas</p>
          <p className="text-xl font-extrabold text-slate-900">{totales.polloTotal}</p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-3">
          <p className="text-[11px] uppercase text-emerald-600">Verdura aprobadas</p>
          <p className="text-xl font-extrabold text-slate-900">{totales.verduraTotal}</p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-3">
          <p className="text-[11px] uppercase text-slate-500">Total cajas</p>
          <p className="text-xl font-extrabold text-slate-900">{totales.cajasTotal}</p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-3">
          <p className="text-[11px] uppercase text-emerald-700">Retiradas / Restan</p>
          <p className="text-xl font-extrabold text-emerald-700">
            {totales.retiradasTotal}{" "}
            <span className="text-sm font-semibold text-slate-400">/ {totales.pendientesTotal}</span>
          </p>
        </div>
      </div>

      {/* Filtros de retiro */}
      <div className="grid grid-cols-1 gap-2.5 rounded-2xl border border-slate-200 bg-white p-3.5 sm:grid-cols-4 print:hidden">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
          <input
            type="text"
            value={busqueda}
            onChange={(e) => setBusqueda(e.target.value)}
            placeholder="Buscar animador o DNI..."
            className="w-full rounded-xl border border-slate-200 py-2 pl-9 pr-3 text-xs text-slate-900"
          />
        </div>
        <select
          value={etapa}
          onChange={(e) => setEtapa(e.target.value)}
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
          value={filtroRetiro}
          onChange={(e) => setFiltroRetiro(e.target.value as "TODOS" | EstadoRetiroRavioles)}
          className="rounded-xl border border-slate-200 px-3 py-2 text-xs text-slate-800"
        >
          <option value="TODOS">Todos los estados de retiro</option>
          <option value="PENDIENTE">Pendientes de retiro</option>
          <option value="RETIRADO">Ya retirados</option>
        </select>
        <label className="flex cursor-pointer items-center gap-2 px-2 text-xs text-slate-600">
          <input
            type="checkbox"
            checked={incluirPendientesPago}
            onChange={(e) => setIncluirPendientesPago(e.target.checked)}
            className="h-4 w-4 rounded border-slate-300 text-amber-600"
          />
          Mostrar con pago pendiente
        </label>
      </div>

      {/* Tabla operativa */}
      <div className="overflow-x-auto rounded-2xl border border-slate-200 bg-white shadow-xs">
        <table className="w-full text-left text-xs text-slate-700">
          <thead className="bg-slate-50 text-[11px] uppercase text-slate-500">
            <tr>
              <th className="px-4 py-3">Animador</th>
              <th className="px-3 py-3">Etapa</th>
              <th className="px-3 py-3 text-center">Pollo</th>
              <th className="px-3 py-3 text-center">Verdura</th>
              <th className="px-3 py-3 text-center">Total cajas</th>
              <th className="px-3 py-3">Estado del retiro</th>
              <th className="px-4 py-3 text-right print:hidden">Acción por pedido</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {gruposFiltrados.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-slate-400">
                  No hay pedidos que coincidan con los filtros actuales.
                </td>
              </tr>
            ) : (
              gruposFiltrados.map((g) => (
                <tr key={g.clave} className="hover:bg-slate-50/70">
                  <td className="px-4 py-3">
                    <p className="font-bold text-slate-900">
                      {g.apellido}, {g.nombre}
                    </p>
                    <p className="font-mono text-[11px] text-slate-400">DNI {g.dni}</p>
                    {g.pedidosPendientesPago.length > 0 && (
                      <p className="mt-0.5 text-[11px] font-semibold text-amber-700">
                        + {g.pedidosPendientesPago.length} pedido(s) con pago PENDIENTE (no
                        habilitado para retiro)
                      </p>
                    )}
                  </td>
                  <td className="px-3 py-3 text-slate-600">{g.etapa || "—"}</td>
                  <td className="px-3 py-3 text-center text-sm font-bold text-amber-800">
                    {g.cajasPolloAprobadas}
                  </td>
                  <td className="px-3 py-3 text-center text-sm font-bold text-emerald-800">
                    {g.cajasVerduraAprobadas}
                  </td>
                  <td className="px-3 py-3 text-center text-sm font-extrabold text-slate-900">
                    {g.totalCajasAprobadas}
                  </td>
                  <td className="px-3 py-3">
                    {g.pedidosAprobados.length === 0 ? (
                      <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-bold text-amber-800">
                        <Clock className="h-3 w-3" />
                        Pago pendiente
                      </span>
                    ) : g.todosRetirados ? (
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-bold text-emerald-800">
                        <CheckCircle2 className="h-3 w-3" />
                        Retirado ({g.cajasRetiradas}/{g.totalCajasAprobadas})
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-bold text-slate-700">
                        <Clock className="h-3 w-3" />
                        Pendiente ({g.cajasRetiradas}/{g.totalCajasAprobadas})
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-right print:hidden">
                    <div className="flex flex-col items-end gap-1.5">
                      {g.pedidosAprobados.map((ped) => (
                        <div key={ped.id} className="inline-flex items-center gap-2">
                          <span className="font-mono text-[10px] text-slate-400">
                            RAV-{ped.id.slice(0, 8).toUpperCase()} ({ped.cajas_pollo}P/
                            {ped.cajas_verdura}V)
                          </span>
                          {ped.estado_retiro === "PENDIENTE" ? (
                            <button
                              type="button"
                              disabled={disabledMutaciones || isBusy}
                              onClick={() => onToggleRetiro(ped, true)}
                              className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-emerald-700 disabled:opacity-40"
                            >
                              <PackageCheck className="h-3.5 w-3.5" />
                              Marcar retirado
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={disabledMutaciones || isBusy}
                              onClick={() => onToggleRetiro(ped, false)}
                              className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-40"
                            >
                              <RotateCcw className="h-3 w-3" />
                              Deshacer
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
