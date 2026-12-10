"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  Wallet,
  Search,
  FileSpreadsheet,
  X,
  Eye,
  UserPlus,
  AlertCircle,
  Loader2,
} from "lucide-react";
import type { ResumenSaldoPersona, TipoErrorCargaSaldos } from "@/types/campamento";
import { formatPrecio } from "@/config/campamento";
import { crearPersonaAdminGeneralAction } from "@/app/campamento/actions/saldos-actions";
import SaldoPersonaPanel from "./SaldoPersonaPanel";
import ImportadorRaviolesModal from "./ImportadorRaviolesModal";

interface SaldosFavorSectionProps {
  resumenes: ResumenSaldoPersona[];
  totalesGlobales: {
    totalPersonas: number;
    personasConSaldoPositivo: number;
    totalCreditos: number;
    totalDebitos: number;
    saldoDisponibleTotal: number;
  };
  migracionPendiente?: boolean;
  errorCarga?: string | null;
  errorTipo?: TipoErrorCargaSaldos | null;
  permitirCsvLocal?: boolean;
}

export default function SaldosFavorSection({
  resumenes,
  totalesGlobales,
  migracionPendiente = false,
  errorCarga = null,
  errorTipo = null,
  permitirCsvLocal = false,
}: SaldosFavorSectionProps) {
  const router = useRouter();
  const [busqueda, setBusqueda] = useState("");
  const [soloConSaldo, setSoloConSaldo] = useState(false);
  const [personaModalId, setPersonaModalId] = useState<string | null>(null);
  const [mostrarImportador, setMostrarImportador] = useState(false);

  // Modal de alta manual de persona sin inscripción (H-06)
  const [mostrarNuevaPersona, setMostrarNuevaPersona] = useState(false);
  const [nuevoDni, setNuevoDni] = useState("");
  const [nuevoApellido, setNuevoApellido] = useState("");
  const [nuevoNombre, setNuevoNombre] = useState("");
  const [nuevaEtapaRef, setNuevaEtapaRef] = useState("");
  const [errorNuevaPersona, setErrorNuevaPersona] = useState<string | null>(null);
  const [isCreatingPersona, startCreatePersona] = useTransition();

  const handleCrearPersona = (e: React.FormEvent) => {
    e.preventDefault();
    if (isCreatingPersona) return;
    setErrorNuevaPersona(null);

    startCreatePersona(async () => {
      const res = await crearPersonaAdminGeneralAction({
        dni: nuevoDni,
        apellido: nuevoApellido,
        nombre: nuevoNombre,
        etapaReferencia: nuevaEtapaRef.trim() || null,
      });

      if (res.ok) {
        setNuevoDni("");
        setNuevoApellido("");
        setNuevoNombre("");
        setNuevaEtapaRef("");
        setMostrarNuevaPersona(false);
        router.refresh();
      } else {
        setErrorNuevaPersona(res.error || "No se pudo registrar la persona.");
      }
    });
  };

  const filtrados = useMemo(() => {
    const q = busqueda.trim().toLowerCase();
    const qDigits = q.replace(/\D/g, "");
    return resumenes.filter((r) => {
      if (soloConSaldo && r.saldoDisponible <= 0) return false;
      if (!q) return true;
      const full = `${r.persona.apellido} ${r.persona.nombre}`.toLowerCase();
      const rev = `${r.persona.nombre} ${r.persona.apellido}`.toLowerCase();
      return (
        full.includes(q) ||
        rev.includes(q) ||
        (qDigits.length >= 1 && r.persona.dni.includes(qDigits))
      );
    });
  }, [resumenes, busqueda, soloConSaldo]);

  const personaSeleccionada = useMemo(
    () => (personaModalId ? resumenes.find((r) => r.persona.id === personaModalId) || null : null),
    [resumenes, personaModalId],
  );

  return (
    <section className="space-y-5">
      {errorCarga && !migracionPendiente && (
        <div
          role="alert"
          className="rounded-2xl border border-rose-300 bg-rose-50 p-4 text-xs text-rose-950 space-y-1"
        >
          <div className="flex items-center gap-2 font-bold text-rose-900">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>
              Error al cargar saldos a favor
              {errorTipo ? ` (${errorTipo})` : ""}
            </span>
          </div>
          <p>{errorCarga}</p>
          <p className="text-[11px] text-rose-800">
            Por seguridad contable no se muestran saldos parciales. Recargá la página o verificá el estado de la base de datos.
          </p>
        </div>
      )}

      {migracionPendiente && (
        <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 text-xs text-amber-950">
          <p className="font-bold">Migración SQL de saldos a favor pendiente</p>
          <p className="mt-1">
            Ejecutá manualmente <code>docs/sql/2026-campamento-saldos-favor.sql</code> en el SQL
            Editor de <code>camrevoc-campa</code> para habilitar la tabla <code>personas</code> y el
            libro mayor <code>saldos_movimientos</code>.
          </p>
        </div>
      )}

      {/* Métricas globales de saldos */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-2xl border border-emerald-200 bg-emerald-50/70 p-4 shadow-2xs">
          <span className="text-[11px] font-bold uppercase tracking-wider text-emerald-800">
            Saldo disponible total
          </span>
          <p className="mt-1.5 text-2xl font-black text-emerald-900">
            {formatPrecio(totalesGlobales.saldoDisponibleTotal)}
          </p>
          <p className="text-[11px] text-emerald-700">
            {totalesGlobales.personasConSaldoPositivo} persona(s) con saldo positivo
          </p>
        </div>
        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
            Total créditos
          </span>
          <p className="mt-1.5 text-2xl font-black text-emerald-700">
            +{formatPrecio(totalesGlobales.totalCreditos)}
          </p>
        </div>
        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
            Total débitos
          </span>
          <p className="mt-1.5 text-2xl font-black text-rose-700">
            -{formatPrecio(totalesGlobales.totalDebitos)}
          </p>
        </div>
        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs flex flex-col justify-between gap-2">
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
            Acciones rápidas
          </span>
          <div className="flex flex-col gap-1.5">
            <button
              type="button"
              onClick={() => setMostrarImportador(true)}
              disabled={migracionPendiente || Boolean(errorCarga)}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-3 py-2 text-xs font-bold text-white hover:bg-emerald-700 cursor-pointer disabled:opacity-50"
            >
              <FileSpreadsheet className="h-4 w-4" />
              Importar Ravioles (CSV)
            </button>
            <button
              type="button"
              onClick={() => {
                setErrorNuevaPersona(null);
                setMostrarNuevaPersona(true);
              }}
              disabled={migracionPendiente || Boolean(errorCarga)}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50 cursor-pointer disabled:opacity-50"
            >
              <UserPlus className="h-3.5 w-3.5" />
              Nueva persona
            </button>
          </div>
        </div>
      </div>

      {/* Buscador y filtro */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            value={busqueda}
            onChange={(e) => setBusqueda(e.target.value)}
            placeholder="Buscar persona por apellido, nombre o DNI..."
            className="w-full rounded-xl border border-slate-300 py-2 pl-9 pr-3 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
          />
        </div>
        <label className="inline-flex items-center gap-2 text-xs font-semibold text-slate-700 cursor-pointer shrink-0">
          <input
            type="checkbox"
            checked={soloConSaldo}
            onChange={(e) => setSoloConSaldo(e.target.checked)}
            className="h-4 w-4 rounded border-slate-300 accent-emerald-600 cursor-pointer"
          />
          Solo con saldo disponible &gt; $0
        </label>
      </div>

      {/* Tabla de personas */}
      {filtrados.length === 0 ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-10 text-center text-xs text-slate-500">
          <Wallet className="mx-auto h-7 w-7 text-slate-300" />
          <p className="mt-2 font-bold text-slate-700">No se encontraron personas</p>
        </div>
      ) : (
        <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xs">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs text-slate-700">
              <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                <tr>
                  <th className="px-4 py-3">Persona</th>
                  <th className="px-3 py-3">Estado Campamento</th>
                  <th className="px-3 py-3 text-right">Créditos</th>
                  <th className="px-3 py-3 text-right">Débitos</th>
                  <th className="px-3 py-3 text-right">Saldo disponible</th>
                  <th className="px-3 py-3 text-center">Movs.</th>
                  <th className="px-4 py-3 text-right">Detalle</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filtrados.map((item) => (
                  <tr key={item.persona.id} className="hover:bg-slate-50/70">
                    <td className="px-4 py-3">
                      <div className="font-bold text-slate-900">
                        {item.persona.apellido}, {item.persona.nombre}
                      </div>
                      <div className="font-mono text-[11px] text-slate-400">
                        DNI {item.persona.dni}
                        {item.persona.etapa_referencia
                          ? ` · Ref: ${item.persona.etapa_referencia}`
                          : ""}
                      </div>
                    </td>
                    <td className="px-3 py-3">
                      {item.tieneInscripcionActiva ? (
                        <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-800">
                          Inscripción activa
                        </span>
                      ) : (
                        <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-600">
                          Sin inscripción activa
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-3 text-right font-semibold text-emerald-700">
                      +{formatPrecio(item.totalCreditos)}
                    </td>
                    <td className="px-3 py-3 text-right font-semibold text-rose-700">
                      -{formatPrecio(item.totalDebitos)}
                    </td>
                    <td className="px-3 py-3 text-right font-black text-slate-900">
                      {formatPrecio(item.saldoDisponible)}
                    </td>
                    <td className="px-3 py-3 text-center font-mono text-slate-500">
                      {item.cantidadMovimientos}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <button
                        type="button"
                        onClick={() => setPersonaModalId(item.persona.id)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
                      >
                        <Eye className="h-3.5 w-3.5 text-slate-500" />
                        Gestionar
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Modal de detalle individual de saldo (funciona incluso sin inscripción activa) */}
      {personaSeleccionada && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-3 sm:p-4 backdrop-blur-xs"
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setPersonaModalId(null);
          }}
        >
          <div className="relative flex max-h-[92vh] w-full max-w-3xl flex-col rounded-3xl border border-slate-200 bg-white shadow-2xl">
            <div className="flex items-start justify-between border-b border-slate-100 p-5 sm:px-6">
              <div>
                <h3 className="text-xl font-black text-slate-900">
                  {personaSeleccionada.persona.apellido}, {personaSeleccionada.persona.nombre}
                </h3>
                <p className="font-mono text-xs text-slate-500">
                  DNI {personaSeleccionada.persona.dni}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPersonaModalId(null)}
                className="flex h-9 w-9 items-center justify-center rounded-xl bg-slate-100 text-slate-500 hover:bg-slate-200 cursor-pointer"
                aria-label="Cerrar"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="overflow-y-auto p-5 sm:px-6">
              <SaldoPersonaPanel
                resumen={personaSeleccionada}
                migracionPendiente={migracionPendiente}
              />
            </div>
          </div>
        </div>
      )}

      {/* Modal Importador de Ravioles */}
      {mostrarImportador && (
        <ImportadorRaviolesModal
          onClose={() => setMostrarImportador(false)}
          permitirCsvLocal={permitirCsvLocal}
        />
      )}

      {/* Modal Alta Manual de Persona sin Inscripción (H-06) */}
      {mostrarNuevaPersona && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-3 sm:p-4 backdrop-blur-xs"
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !isCreatingPersona) setMostrarNuevaPersona(false);
          }}
        >
          <form
            onSubmit={handleCrearPersona}
            className="w-full max-w-md rounded-3xl border border-slate-200 bg-white p-5 sm:p-6 shadow-2xl space-y-4"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-base font-black text-slate-900">Registrar nueva persona</h3>
                <p className="mt-0.5 text-[11px] text-slate-500">
                  Crea una identidad en <code>personas</code> para gestionar saldos a favor sin
                  requerir inscripción activa en Campamentos 2027.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setMostrarNuevaPersona(false)}
                disabled={isCreatingPersona}
                className="flex h-8 w-8 items-center justify-center rounded-xl bg-slate-100 text-slate-500 hover:bg-slate-200 cursor-pointer"
                aria-label="Cerrar"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {errorNuevaPersona && (
              <div
                role="alert"
                className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 p-2.5 text-xs font-semibold text-rose-800"
              >
                <AlertCircle className="h-4 w-4 shrink-0" />
                <span>{errorNuevaPersona}</span>
              </div>
            )}

            <div className="space-y-3 text-xs">
              <div>
                <label className="mb-1 block font-bold text-slate-700">DNI (7 a 9 dígitos) *</label>
                <input
                  type="text"
                  required
                  value={nuevoDni}
                  onChange={(e) => setNuevoDni(e.target.value)}
                  disabled={isCreatingPersona}
                  placeholder="Ej: 40123456"
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                />
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block font-bold text-slate-700">Apellido *</label>
                  <input
                    type="text"
                    required
                    value={nuevoApellido}
                    onChange={(e) => setNuevoApellido(e.target.value)}
                    disabled={isCreatingPersona}
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-slate-700">Nombre *</label>
                  <input
                    type="text"
                    required
                    value={nuevoNombre}
                    onChange={(e) => setNuevoNombre(e.target.value)}
                    disabled={isCreatingPersona}
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                  />
                </div>
              </div>
              <div>
                <label className="mb-1 block font-bold text-slate-700">
                  Etapa de referencia (opcional)
                </label>
                <input
                  type="text"
                  value={nuevaEtapaRef}
                  onChange={(e) => setNuevaEtapaRef(e.target.value)}
                  disabled={isCreatingPersona}
                  placeholder="Ej: Animadores · 4ta Etapa"
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setMostrarNuevaPersona(false)}
                disabled={isCreatingPersona}
                className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={isCreatingPersona}
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-bold text-white hover:bg-emerald-700 cursor-pointer disabled:opacity-50"
              >
                {isCreatingPersona ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Guardando…
                  </>
                ) : (
                  <>
                    <UserPlus className="h-3.5 w-3.5" />
                    Registrar persona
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
