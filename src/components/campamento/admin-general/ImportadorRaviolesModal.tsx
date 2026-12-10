"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  X,
  Upload,
  Loader2,
  AlertCircle,
  CheckCircle2,
  FileSpreadsheet,
  ShieldAlert,
} from "lucide-react";
import type { EstadoCoincidenciaRavioles, PreviewImportacionRavioles } from "@/types/campamento";
import {
  confirmarImportacionRaviolesAction,
  previsualizarCsvRaviolesAction,
  previsualizarCsvRaviolesLocalAction,
} from "@/app/campamento/actions/saldos-actions";
import { formatPrecio } from "@/config/campamento";

interface ImportadorRaviolesModalProps {
  onClose: () => void;
  permitirCsvLocal?: boolean;
}

const BADGE_ESTADO: Record<EstadoCoincidenciaRavioles, { label: string; cls: string }> = {
  COINCIDENCIA_EXACTA: {
    label: "Coincidencia exacta",
    cls: "bg-emerald-100 text-emerald-800",
  },
  COINCIDENCIA_DUDOSA: {
    label: "Coincidencia dudosa",
    cls: "bg-amber-100 text-amber-900 border border-amber-300",
  },
  PERSONA_NO_ENCONTRADA: {
    label: "No encontrada",
    cls: "bg-slate-200 text-slate-700",
  },
  DNI_DUPLICADO: {
    label: "DNI duplicado",
    cls: "bg-rose-100 text-rose-800",
  },
  REGISTRO_INCOMPLETO_O_INVALIDO: {
    label: "Incompleto / Inválido",
    cls: "bg-slate-100 text-slate-500",
  },
};

export default function ImportadorRaviolesModal({
  onClose,
  permitirCsvLocal = false,
}: ImportadorRaviolesModalProps) {
  const router = useRouter();
  const [csvText, setCsvText] = useState<string>("");
  const [preview, setPreview] = useState<PreviewImportacionRavioles | null>(null);
  const [filasSeleccionadas, setFilasSeleccionadas] = useState<Set<number>>(() => new Set());
  const [responsable, setResponsable] = useState("Admin General");
  const [confirmacionExplicita, setConfirmacionExplicita] = useState(false);
  const [resumenFinal, setResumenFinal] = useState<{
    procesados: number;
    acreditados: number;
    omitidosDuplicados: number;
    omitidosNoSeleccionados: number;
    errores: number;
    totalAcreditado: number;
  } | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const inicializarSeleccion = (p: PreviewImportacionRavioles) => {
    const defaults = new Set<number>();
    for (const f of p.filas) {
      if (f.seleccionablePorDefecto) {
        defaults.add(f.filaNumero);
      }
    }
    setFilasSeleccionadas(defaults);
    setConfirmacionExplicita(false);
    setResumenFinal(null);
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setErrorMsg(null);
    const text = await file.text();
    setCsvText(text);
    startTransition(async () => {
      const res = await previsualizarCsvRaviolesAction(text);
      if (res.ok && res.preview) {
        setPreview(res.preview);
        inicializarSeleccion(res.preview);
      } else {
        setPreview(null);
        setErrorMsg(res.error || "No se pudo analizar el CSV.");
      }
    });
  };

  const handleCargarLocal = () => {
    setErrorMsg(null);
    startTransition(async () => {
      const res = await previsualizarCsvRaviolesLocalAction();
      if (res.ok && res.preview && res.csvText) {
        setCsvText(res.csvText);
        setPreview(res.preview);
        inicializarSeleccion(res.preview);
      } else {
        setErrorMsg(res.error || "No se pudo leer el archivo local.");
      }
    });
  };

  const toggleFila = (filaNum: number) => {
    setFilasSeleccionadas((prev) => {
      const next = new Set(prev);
      if (next.has(filaNum)) next.delete(filaNum);
      else next.add(filaNum);
      return next;
    });
  };

  const totalSeleccionado = useMemo(() => {
    if (!preview) return 0;
    return preview.filas
      .filter((f) => filasSeleccionadas.has(f.filaNumero) && !f.yaAcreditado)
      .reduce((sum, f) => sum + (f.gananciaIndividual || 0), 0);
  }, [preview, filasSeleccionadas]);

  const handleConfirmarImportacion = () => {
    if (!preview || !confirmacionExplicita || filasSeleccionadas.size === 0 || isPending) return;
    setErrorMsg(null);

    startTransition(async () => {
      const res = await confirmarImportacionRaviolesAction({
        csvText,
        filasAprobadas: Array.from(filasSeleccionadas),
        responsable: responsable.trim() || "Admin General",
        confirmacionExplicita: true,
      });

      if (res.ok && res.resumen) {
        setResumenFinal(res.resumen);
        router.refresh();
      } else {
        setErrorMsg(res.error || "No se pudo completar la importación.");
      }
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-3 sm:p-4 backdrop-blur-xs"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isPending) onClose();
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="importador-ravioles-title"
        className="flex max-h-[92vh] w-full max-w-5xl flex-col rounded-3xl border border-slate-200 bg-white shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-slate-100 p-5 sm:px-6">
          <div>
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-bold text-emerald-900">
              <FileSpreadsheet className="h-3 w-3" />
              Importador de Ganancias · Venta de Ravioles
            </span>
            <h2 id="importador-ravioles-title" className="mt-1 text-lg sm:text-xl font-black text-slate-900">
              Previsualización y acreditación idempotente de saldos
            </h2>
            <p className="text-xs text-slate-500">
              Utiliza exclusivamente la columna <strong>«Ganacia para c/u»</strong>. No crea personas
              automáticamente ni duplica acreditaciones ya registradas.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isPending}
            className="flex h-9 w-9 items-center justify-center rounded-xl bg-slate-100 text-slate-500 hover:bg-slate-200 cursor-pointer"
            aria-label="Cerrar"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Body */}
        <div className="overflow-y-auto p-5 sm:px-6 space-y-4">
          {/* Selector de archivo CSV */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-slate-50 p-4">
            <div className="space-y-1">
              <label className="block text-xs font-bold text-slate-800">
                Seleccionar archivo CSV de respuestas
              </label>
              <input
                type="file"
                accept=".csv,text/csv"
                onChange={handleFileChange}
                disabled={isPending}
                className="text-xs text-slate-600 file:mr-3 file:rounded-lg file:border-0 file:bg-emerald-100 file:px-3 file:py-1.5 file:text-xs file:font-bold file:text-emerald-800 hover:file:bg-emerald-200 cursor-pointer"
              />
            </div>

            {permitirCsvLocal && (
              <button
                type="button"
                onClick={handleCargarLocal}
                disabled={isPending}
                className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-300 bg-white px-3.5 py-2 text-xs font-bold text-emerald-800 hover:bg-emerald-50 cursor-pointer disabled:opacity-50"
              >
                {isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
                Previsualizar CSV local (dev)
              </button>
            )}
          </div>

          {errorMsg && (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs font-semibold text-rose-800"
            >
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {resumenFinal && (
            <div className="rounded-2xl border border-emerald-300 bg-emerald-50 p-4 space-y-2 text-xs text-emerald-950">
              <div className="flex items-center gap-2 font-black text-emerald-900">
                <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                <span>Importación completada</span>
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-5 pt-1">
                <div>Procesados: <strong>{resumenFinal.procesados}</strong></div>
                <div>Acreditados: <strong>{resumenFinal.acreditados}</strong></div>
                <div>Omitidos (duplicados): <strong>{resumenFinal.omitidosDuplicados}</strong></div>
                <div>Omitidos (no selec.): <strong>{resumenFinal.omitidosNoSeleccionados}</strong></div>
                <div>Total acreditado: <strong>{formatPrecio(resumenFinal.totalAcreditado)}</strong></div>
              </div>
            </div>
          )}

          {preview && (
            <>
              {/* Tarjetas de diagnóstico */}
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-6 text-xs">
                <div className="rounded-xl border border-slate-200 bg-white p-3">
                  <span className="text-[10px] font-bold uppercase text-slate-400">Filas CSV</span>
                  <p className="text-lg font-black text-slate-900">{preview.totalFilasLeidas}</p>
                </div>
                <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-3">
                  <span className="text-[10px] font-bold uppercase text-emerald-800">Exactas</span>
                  <p className="text-lg font-black text-emerald-900">{preview.conteos.coincidenciaExacta}</p>
                </div>
                <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-3">
                  <span className="text-[10px] font-bold uppercase text-amber-800">Dudosas</span>
                  <p className="text-lg font-black text-amber-900">{preview.conteos.coincidenciaDudosa}</p>
                </div>
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                  <span className="text-[10px] font-bold uppercase text-slate-500">No encontradas</span>
                  <p className="text-lg font-black text-slate-700">{preview.conteos.personaNoEncontrada}</p>
                </div>
                <div className="rounded-xl border border-rose-200 bg-rose-50/70 p-3">
                  <span className="text-[10px] font-bold uppercase text-rose-800">Duplicados</span>
                  <p className="text-lg font-black text-rose-900">{preview.conteos.dniDuplicado}</p>
                </div>
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                  <span className="text-[10px] font-bold uppercase text-slate-500">Inválidas/Pie</span>
                  <p className="text-lg font-black text-slate-600">{preview.conteos.incompletoOInvalido}</p>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50/50 px-4 py-2.5 text-xs">
                <span>
                  Período detectado: <strong>{preview.periodoDetectado}</strong> · Seleccionados para
                  acreditar: <strong>{filasSeleccionadas.size}</strong>
                </span>
                <span className="text-sm font-black text-emerald-900">
                  Total a acreditar: {formatPrecio(totalSeleccionado)}
                </span>
              </div>

              {/* Tabla de vista previa */}
              <div className="overflow-hidden rounded-2xl border border-slate-200">
                <div className="max-h-72 overflow-y-auto">
                  <table className="w-full text-left text-xs text-slate-700">
                    <thead className="sticky top-0 border-b border-slate-200 bg-slate-50 text-[10px] font-bold uppercase tracking-wider text-slate-500">
                      <tr>
                        <th className="w-9 px-2.5 py-2 text-center">Inc.</th>
                        <th className="px-2.5 py-2">Fila</th>
                        <th className="px-2.5 py-2">DNI</th>
                        <th className="px-2.5 py-2">Nombre CSV / Padrón</th>
                        <th className="px-2.5 py-2 text-right">Ganacia c/u</th>
                        <th className="px-2.5 py-2">Estado</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {preview.filas.map((f) => {
                        const badge = BADGE_ESTADO[f.estado];
                        const habilitable =
                          (f.estado === "COINCIDENCIA_EXACTA" ||
                            f.estado === "COINCIDENCIA_DUDOSA" ||
                            f.estado === "DNI_DUPLICADO") &&
                          Boolean(f.personaId) &&
                          !f.yaAcreditado;

                        return (
                          <tr key={f.filaNumero} className="hover:bg-slate-50/70">
                            <td className="px-2.5 py-2 text-center">
                              <input
                                type="checkbox"
                                checked={filasSeleccionadas.has(f.filaNumero)}
                                disabled={!habilitable || isPending}
                                onChange={() => toggleFila(f.filaNumero)}
                                className="h-3.5 w-3.5 rounded border-slate-300 accent-emerald-600 cursor-pointer disabled:opacity-40"
                              />
                            </td>
                            <td className="px-2.5 py-2 font-mono text-[11px] text-slate-400">
                              #{f.filaNumero}
                            </td>
                            <td className="px-2.5 py-2 font-mono text-[11px]">
                              {f.dniNormalizado || f.dniOriginal || "—"}
                            </td>
                            <td className="px-2.5 py-2">
                              <div className="font-semibold text-slate-800">{f.nombreCsv || "—"}</div>
                              {f.personaNombreSistema && (
                                <div className="text-[11px] text-emerald-700">
                                  Padrón: {f.personaNombreSistema}
                                </div>
                              )}
                              <div className="text-[10px] text-slate-400">{f.motivo}</div>
                            </td>
                            <td className="px-2.5 py-2 text-right font-bold text-slate-900">
                              {f.gananciaIndividual ? formatPrecio(f.gananciaIndividual) : "—"}
                            </td>
                            <td className="px-2.5 py-2">
                              <span
                                className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-bold ${badge.cls}`}
                              >
                                {badge.label}
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Confirmación explícita */}
              <div className="rounded-2xl border border-amber-300 bg-amber-50/70 p-4 space-y-3 text-xs">
                <div className="flex items-start gap-2 text-amber-950">
                  <ShieldAlert className="h-4 w-4 shrink-0 text-amber-700 mt-0.5" />
                  <div>
                    <p className="font-bold">Confirmación administrativa requerida</p>
                    <p className="text-[11px] text-amber-900">
                      Se acreditará como <code>CREDITO</code> / <code>VENTA_RAVIOLES</code> el
                      importe exacto de <strong>«Ganacia para c/u»</strong> para las{" "}
                      <strong>{filasSeleccionadas.size}</strong> fila(s) aprobadas. Cualquier error
                      posterior se corrige mediante movimiento compensatorio.
                    </p>
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row sm:items-center gap-3">
                  <div className="flex-1">
                    <label className="mb-1 block text-[11px] font-bold text-slate-700">
                      Responsable de la importación
                    </label>
                    <input
                      type="text"
                      value={responsable}
                      onChange={(e) => setResponsable(e.target.value)}
                      disabled={isPending}
                      className="w-full rounded-lg border border-amber-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
                    />
                  </div>
                  <label className="flex items-center gap-2 cursor-pointer pt-4">
                    <input
                      type="checkbox"
                      checked={confirmacionExplicita}
                      onChange={(e) => setConfirmacionExplicita(e.target.checked)}
                      disabled={isPending || filasSeleccionadas.size === 0}
                      className="h-4 w-4 rounded border-amber-400 accent-emerald-600 cursor-pointer"
                    />
                    <span className="text-xs font-bold text-amber-950">
                      Confirmo la acreditación de {formatPrecio(totalSeleccionado)}
                    </span>
                  </label>
                </div>
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-col-reverse sm:flex-row justify-end gap-2 border-t border-slate-100 p-4 sm:px-6">
          <button
            type="button"
            onClick={onClose}
            disabled={isPending}
            className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
          >
            Cerrar
          </button>
          {preview && (
            <button
              type="button"
              onClick={handleConfirmarImportacion}
              disabled={!confirmacionExplicita || filasSeleccionadas.size === 0 || isPending}
              className="inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-bold text-white shadow-xs hover:bg-emerald-700 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isPending ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Acreditando saldos…
                </>
              ) : (
                <>
                  <CheckCircle2 className="h-4 w-4" />
                  Confirmar e importar ({filasSeleccionadas.size})
                </>
              )}
            </button>
          )}
        </div>
      </section>
    </div>
  );
}
