"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  AlertCircle,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  Loader2,
  ShieldAlert,
  Upload,
  UserPlus,
  X,
} from "lucide-react";
import { ETAPAS_RAVIOLES, formatPrecioRavioles } from "@/config/ravioles";
import {
  confirmarImportacionHistoricaRaviolesAction,
  previsualizarImportacionHistoricaRaviolesAction,
  type ResumenImportacionHistorica,
} from "@/app/ravioles/actions/importador-historico-actions";
import type {
  DecisionFilaImportacionRavioles,
  EstadoCoincidenciaRavioles,
  ManifiestoDecisionesRavioles,
  PreviewImportacionRavioles,
} from "@/types/campamento";

interface ImportadorHistoricoModalProps {
  responsableDefault: string;
  onClose: () => void;
  onImported: (mensaje: string) => void;
}

interface EdicionIdentidadFila {
  apellido: string;
  nombre: string;
  etapaReferencia: string;
  motivo: string;
}

const BADGE_ESTADO: Record<EstadoCoincidenciaRavioles, { label: string; cls: string }> = {
  COINCIDENCIA_EXACTA: {
    label: "Existente · Exacta",
    cls: "bg-emerald-100 text-emerald-800",
  },
  ALTA_NUEVA_IDENTIDAD: {
    label: "Nueva identidad",
    cls: "bg-sky-100 text-sky-900 border border-sky-200",
  },
  COINCIDENCIA_DUDOSA: {
    label: "Existente · Contrastar nombre",
    cls: "bg-amber-100 text-amber-900 border border-amber-300",
  },
  MULTIPLE_REGISTRO_MISMO_DNI: {
    label: "Múltiple fila mismo DNI",
    cls: "bg-indigo-100 text-indigo-900 border border-indigo-200",
  },
  EXCLUIDO_O_INVALIDO: {
    label: "Excluido / Inválido",
    cls: "bg-slate-100 text-slate-500",
  },
};

export default function ImportadorHistoricoModal({
  responsableDefault,
  onClose,
  onImported,
}: ImportadorHistoricoModalProps) {
  const router = useRouter();
  const [csvText, setCsvText] = useState("");
  const [nombreArchivo, setNombreArchivo] = useState("");
  const [periodoExplicito, setPeriodoExplicito] = useState("");
  const [preview, setPreview] = useState<PreviewImportacionRavioles | null>(null);
  const [seleccionados, setSeleccionados] = useState<Set<string>>(() => new Set());
  const [ediciones, setEdiciones] = useState<Record<string, EdicionIdentidadFila>>({});
  const [filtroEstado, setFiltroEstado] = useState<"TODOS" | EstadoCoincidenciaRavioles>("TODOS");
  const [responsable, setResponsable] = useState(responsableDefault || "");
  const [confirmacionExplicita, setConfirmacionExplicita] = useState(false);
  const [confirmacionAltas, setConfirmacionAltas] = useState(false);
  const [resumenFinal, setResumenFinal] = useState<ResumenImportacionHistorica | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const inicializarDesdePreview = (p: PreviewImportacionRavioles) => {
    const defaults = new Set<string>();
    const initialEdits: Record<string, EdicionIdentidadFila> = {};
    for (const f of p.filas) {
      if (f.seleccionablePorDefecto) {
        defaults.add(f.registroId);
      }
      initialEdits[f.registroId] = {
        apellido: f.apellidoPropuesto,
        nombre: f.nombrePropuesto,
        etapaReferencia: f.etapaPropuesta || "",
        motivo: "",
      };
    }
    setSeleccionados(defaults);
    setEdiciones(initialEdits);
    setFiltroEstado("TODOS");
    setConfirmacionExplicita(false);
    setConfirmacionAltas(false);
    setResumenFinal(null);
    setInfoMsg(null);
  };

  const ejecutarPreview = (text: string, periodoManual: string) => {
    setErrorMsg(null);
    setInfoMsg(null);
    startTransition(async () => {
      const res = await previsualizarImportacionHistoricaRaviolesAction(
        text,
        periodoManual.trim() || null,
      );
      if (res.ok && res.preview) {
        setPreview(res.preview);
        inicializarDesdePreview(res.preview);
      } else {
        setPreview(null);
        setErrorMsg(res.error || "No se pudo analizar el CSV.");
      }
    });
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setNombreArchivo(file.name);
    const text = await file.text();
    setCsvText(text);
    ejecutarPreview(text, periodoExplicito);
  };

  const toggleFila = (registroId: string) => {
    setSeleccionados((prev) => {
      const next = new Set(prev);
      if (next.has(registroId)) next.delete(registroId);
      else next.add(registroId);
      return next;
    });
  };

  const actualizarEdicion = (
    registroId: string,
    patch: Partial<EdicionIdentidadFila>,
  ) => {
    setEdiciones((prev) => ({
      ...prev,
      [registroId]: {
        ...(prev[registroId] || { apellido: "", nombre: "", etapaReferencia: "", motivo: "" }),
        ...patch,
      },
    }));
  };

  const construirDecisiones = (): DecisionFilaImportacionRavioles[] => {
    if (!preview) return [];
    return preview.filas.map((f) => {
      const ed = ediciones[f.registroId];
      const incluir = f.habilitadoParaImportar && seleccionados.has(f.registroId);
      return {
        registroId: f.registroId,
        accion: incluir ? "IMPORTAR" : "EXCLUIR",
        ...(f.modoIdentidad === "CREAR_PERSONA"
          ? {
              apellido: (ed?.apellido ?? f.apellidoPropuesto).trim(),
              nombre: (ed?.nombre ?? f.nombrePropuesto).trim(),
              etapaReferencia: (ed?.etapaReferencia ?? f.etapaPropuesta ?? "") || null,
            }
          : {}),
        ...(ed?.motivo?.trim() ? { motivo: ed.motivo.trim() } : {}),
      };
    });
  };

  const handleExportarManifiesto = () => {
    if (!preview) return;
    const manifiesto: ManifiestoDecisionesRavioles = {
      version: 1,
      periodo: preview.periodoDetectado,
      generadoEn: new Date().toISOString(),
      decisiones: construirDecisiones(),
    };
    const blob = new Blob([JSON.stringify(manifiesto, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `decisiones-ravioles-${preview.periodoDetectado}.json`;
    a.click();
    URL.revokeObjectURL(url);
    setInfoMsg("Manifiesto de decisiones exportado localmente (reproducible por registroId).");
  };

  const handleImportarManifiesto = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !preview) return;
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      const parsed = JSON.parse(await file.text()) as Partial<ManifiestoDecisionesRavioles>;
      if (parsed.version !== 1 || !Array.isArray(parsed.decisiones)) {
        setErrorMsg("El archivo JSON no corresponde a un manifiesto de decisiones versión 1.");
        return;
      }
      const validIds = new Set(preview.filas.map((f) => f.registroId));
      const decMap = new Map<string, DecisionFilaImportacionRavioles>();
      for (const d of parsed.decisiones) {
        if (d && typeof d.registroId === "string" && validIds.has(d.registroId)) {
          decMap.set(d.registroId, d);
        }
      }

      const nextSel = new Set<string>();
      const nextEdits: Record<string, EdicionIdentidadFila> = { ...ediciones };
      let aplicadas = 0;

      for (const f of preview.filas) {
        const d = decMap.get(f.registroId);
        if (!d) continue;
        aplicadas++;
        if (d.accion === "IMPORTAR" && f.habilitadoParaImportar && !f.yaAcreditado) {
          nextSel.add(f.registroId);
        }
        nextEdits[f.registroId] = {
          apellido: d.apellido ?? nextEdits[f.registroId]?.apellido ?? f.apellidoPropuesto,
          nombre: d.nombre ?? nextEdits[f.registroId]?.nombre ?? f.nombrePropuesto,
          etapaReferencia:
            d.etapaReferencia !== undefined
              ? d.etapaReferencia || ""
              : nextEdits[f.registroId]?.etapaReferencia ?? f.etapaPropuesta ?? "",
          motivo: d.motivo ?? nextEdits[f.registroId]?.motivo ?? "",
        };
      }

      setSeleccionados(nextSel);
      setEdiciones(nextEdits);
      setConfirmacionExplicita(false);
      setConfirmacionAltas(false);
      setInfoMsg(`Se aplicaron ${aplicadas} decisión(es) desde el manifiesto reproducible.`);
    } catch {
      setErrorMsg("No se pudo leer el archivo JSON de decisiones.");
    } finally {
      e.target.value = "";
    }
  };

  const resumenSeleccion = useMemo(() => {
    if (!preview) {
      return {
        filasAprobadas: 0,
        totalAcreditable: 0,
        dnisNuevos: 0,
        dnisExistentes: 0,
        altasIncompletas: 0,
      };
    }
    const dnisNuevosSet = new Set<string>();
    const dnisExistentesSet = new Set<string>();
    let filasAprobadas = 0;
    let totalAcreditable = 0;
    let altasIncompletas = 0;

    for (const f of preview.filas) {
      if (!f.habilitadoParaImportar || !seleccionados.has(f.registroId)) continue;
      filasAprobadas++;
      if (!f.yaAcreditado) {
        totalAcreditable += f.gananciaIndividual || 0;
      }
      if (f.modoIdentidad === "CREAR_PERSONA" && f.dniNormalizado) {
        dnisNuevosSet.add(f.dniNormalizado);
        const ed = ediciones[f.registroId];
        const ap = (ed?.apellido ?? f.apellidoPropuesto).trim();
        const nom = (ed?.nombre ?? f.nombrePropuesto).trim();
        if (!ap || !nom) altasIncompletas++;
      } else if (f.modoIdentidad === "EXISTENTE" && f.dniNormalizado) {
        dnisExistentesSet.add(f.dniNormalizado);
      }
    }

    return {
      filasAprobadas,
      totalAcreditable,
      dnisNuevos: dnisNuevosSet.size,
      dnisExistentes: dnisExistentesSet.size,
      altasIncompletas,
    };
  }, [preview, seleccionados, ediciones]);

  const filasVisibles = useMemo(() => {
    if (!preview) return [];
    if (filtroEstado === "TODOS") return preview.filas;
    return preview.filas.filter((f) => f.estado === filtroEstado);
  }, [preview, filtroEstado]);

  const puedeConfirmar =
    Boolean(preview) &&
    resumenSeleccion.filasAprobadas > 0 &&
    resumenSeleccion.altasIncompletas === 0 &&
    responsable.trim().length >= 2 &&
    confirmacionExplicita &&
    (resumenSeleccion.dnisNuevos === 0 || confirmacionAltas) &&
    !isPending;

  const handleConfirmar = () => {
    if (!puedeConfirmar || !preview) return;
    setErrorMsg(null);
    setInfoMsg(null);
    const decisiones = construirDecisiones();

    startTransition(async () => {
      const res = await confirmarImportacionHistoricaRaviolesAction({
        csvText,
        decisiones,
        responsable: responsable.trim(),
        confirmacionExplicita: true,
        confirmacionCreacionIdentidades: resumenSeleccion.dnisNuevos > 0 ? confirmacionAltas : false,
        periodoExplicito: periodoExplicito.trim() || null,
      });

      if (res.ok && res.resumen) {
        setResumenFinal(res.resumen);
        router.refresh();
        onImported(
          `Importación histórica (${res.resumen.periodo}): ${res.resumen.acreditados} crédito(s) acreditado(s) (${formatPrecioRavioles(res.resumen.totalAcreditado)}), ${res.resumen.personasCreadas} identidad(es) nueva(s) creada(s) y ${res.resumen.omitidosDuplicados} duplicado(s) omitido(s).`,
        );
      } else {
        setErrorMsg(res.error || "No se pudo completar la importación histórica.");
      }
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-3 backdrop-blur-xs sm:p-4"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isPending) onClose();
      }}
    >
      <section className="flex max-h-[92vh] w-full max-w-6xl flex-col overflow-hidden rounded-3xl bg-white shadow-2xl">
        {/* Header */}
        <header className="flex items-start justify-between gap-3 border-b border-slate-100 p-4 sm:px-6">
          <div className="flex items-start gap-2.5">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-amber-100 text-amber-800">
              <FileSpreadsheet className="h-5 w-5" />
            </div>
            <div>
              <h3 className="text-base font-extrabold text-slate-900">
                Importador histórico de ganancias de Ravioles (CSV)
              </h3>
              <p className="text-xs text-slate-500">
                Identidad canónica en <code>public.personas</code> (sin crear inscripciones en{" "}
                <code>inscriptos</code>) · Acreditación transaccional en{" "}
                <code>saldos_movimientos</code> · Idempotencia estable v2.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isPending}
            className="rounded-xl p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
            aria-label="Cerrar modal"
          >
            <X className="h-5 w-5" />
          </button>
        </header>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto p-4 sm:p-6">
          {/* Selector de archivo CSV + Manifiesto reproducible */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-slate-50/70 p-3.5">
            <div className="flex flex-wrap items-center gap-2.5">
              <label className="inline-flex cursor-pointer items-center gap-2 rounded-xl bg-slate-900 px-3.5 py-2 text-xs font-bold text-white hover:bg-slate-800">
                <Upload className="h-3.5 w-3.5" />
                {nombreArchivo ? `Cambiar CSV (${nombreArchivo})` : "Seleccionar CSV conciliado"}
                <input
                  type="file"
                  accept=".csv,text/csv"
                  onChange={handleFileChange}
                  disabled={isPending}
                  className="hidden"
                />
              </label>

              <div className="flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-2.5 py-1">
                <label
                  htmlFor="rav-hist-periodo"
                  className="text-[11px] font-semibold text-slate-600"
                >
                  Período (opcional):
                </label>
                <input
                  id="rav-hist-periodo"
                  type="text"
                  value={periodoExplicito}
                  onChange={(e) => setPeriodoExplicito(e.target.value)}
                  placeholder="YYYY-MM"
                  disabled={isPending}
                  className="w-20 font-mono text-xs text-slate-900 outline-none"
                />
                {csvText && (
                  <button
                    type="button"
                    onClick={() => ejecutarPreview(csvText, periodoExplicito)}
                    disabled={isPending}
                    className="rounded-lg bg-slate-100 px-2 py-0.5 text-[10px] font-bold text-slate-700 hover:bg-slate-200"
                  >
                    Reanalizar
                  </button>
                )}
              </div>

              {preview && (
                <>
                  <button
                    type="button"
                    onClick={handleExportarManifiesto}
                    disabled={isPending}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    <Download className="h-3.5 w-3.5" />
                    Exportar decisiones (JSON)
                  </button>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50">
                    <Upload className="h-3.5 w-3.5" />
                    Cargar decisiones (JSON)
                    <input
                      type="file"
                      accept=".json,application/json"
                      onChange={handleImportarManifiesto}
                      disabled={isPending}
                      className="hidden"
                    />
                  </label>
                </>
              )}
            </div>

            {preview && (
              <span className="rounded-full bg-amber-100 px-3 py-1 text-[11px] font-bold text-amber-900">
                Período detectado: {preview.periodoDetectado} · {preview.totalFilasLeidas} filas
              </span>
            )}
          </div>

          {errorMsg && (
            <div className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-semibold text-rose-800">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {infoMsg && (
            <div className="flex items-start gap-2 rounded-xl border border-sky-200 bg-sky-50 px-3.5 py-2.5 text-xs font-semibold text-sky-900">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{infoMsg}</span>
            </div>
          )}

          {resumenFinal && (
            <div className="rounded-2xl border border-emerald-300 bg-emerald-50 p-4 text-xs text-emerald-950">
              <p className="flex items-center gap-1.5 font-extrabold">
                <CheckCircle2 className="h-4 w-4 text-emerald-700" />
                Importación histórica completada ({resumenFinal.batchId})
              </p>
              <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-6">
                <div>
                  <span className="text-[10px] uppercase text-emerald-700">Procesados</span>
                  <p className="font-bold">{resumenFinal.procesados}</p>
                </div>
                <div>
                  <span className="text-[10px] uppercase text-emerald-700">Identidades nuevas</span>
                  <p className="font-bold">{resumenFinal.personasCreadas}</p>
                </div>
                <div>
                  <span className="text-[10px] uppercase text-emerald-700">Reutilizadas</span>
                  <p className="font-bold">{resumenFinal.personasReutilizadas}</p>
                </div>
                <div>
                  <span className="text-[10px] uppercase text-emerald-700">Acreditados</span>
                  <p className="font-bold">{resumenFinal.acreditados}</p>
                </div>
                <div>
                  <span className="text-[10px] uppercase text-emerald-700">Duplicados omit.</span>
                  <p className="font-bold">{resumenFinal.omitidosDuplicados}</p>
                </div>
                <div>
                  <span className="text-[10px] uppercase text-emerald-700">Total acreditado</span>
                  <p className="font-extrabold">
                    {formatPrecioRavioles(resumenFinal.totalAcreditado)}
                  </p>
                </div>
              </div>
            </div>
          )}

          {preview && (
            <>
              {/* Tarjetas resumen */}
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-6">
                <button
                  type="button"
                  onClick={() => setFiltroEstado("TODOS")}
                  className={`rounded-xl border p-2.5 text-left text-xs ${
                    filtroEstado === "TODOS"
                      ? "border-slate-900 bg-slate-900 text-white"
                      : "border-slate-200 bg-white text-slate-700"
                  }`}
                >
                  <p className="text-[10px] uppercase opacity-75">Total filas</p>
                  <p className="text-lg font-extrabold">{preview.filas.length}</p>
                </button>
                <button
                  type="button"
                  onClick={() => setFiltroEstado("COINCIDENCIA_EXACTA")}
                  className={`rounded-xl border p-2.5 text-left text-xs ${
                    filtroEstado === "COINCIDENCIA_EXACTA"
                      ? "border-emerald-700 bg-emerald-50"
                      : "border-slate-200 bg-white"
                  }`}
                >
                  <p className="text-[10px] uppercase text-emerald-700">Existentes exactas</p>
                  <p className="text-lg font-extrabold text-emerald-900">
                    {preview.conteos.coincidenciaExacta}
                  </p>
                </button>
                <button
                  type="button"
                  onClick={() => setFiltroEstado("ALTA_NUEVA_IDENTIDAD")}
                  className={`rounded-xl border p-2.5 text-left text-xs ${
                    filtroEstado === "ALTA_NUEVA_IDENTIDAD"
                      ? "border-sky-700 bg-sky-50"
                      : "border-slate-200 bg-white"
                  }`}
                >
                  <p className="text-[10px] uppercase text-sky-700">Nuevas identidades</p>
                  <p className="text-lg font-extrabold text-sky-900">
                    {preview.conteos.altaNuevaIdentidad}
                  </p>
                </button>
                <button
                  type="button"
                  onClick={() => setFiltroEstado("COINCIDENCIA_DUDOSA")}
                  className={`rounded-xl border p-2.5 text-left text-xs ${
                    filtroEstado === "COINCIDENCIA_DUDOSA"
                      ? "border-amber-700 bg-amber-50"
                      : "border-slate-200 bg-white"
                  }`}
                >
                  <p className="text-[10px] uppercase text-amber-700">Contrastar nombre</p>
                  <p className="text-lg font-extrabold text-amber-900">
                    {preview.conteos.coincidenciaDudosa}
                  </p>
                </button>
                <button
                  type="button"
                  onClick={() => setFiltroEstado("MULTIPLE_REGISTRO_MISMO_DNI")}
                  className={`rounded-xl border p-2.5 text-left text-xs ${
                    filtroEstado === "MULTIPLE_REGISTRO_MISMO_DNI"
                      ? "border-indigo-700 bg-indigo-50"
                      : "border-slate-200 bg-white"
                  }`}
                >
                  <p className="text-[10px] uppercase text-indigo-700">Múltiple DNI</p>
                  <p className="text-lg font-extrabold text-indigo-900">
                    {preview.conteos.multipleRegistroMismoDni}
                  </p>
                </button>
                <button
                  type="button"
                  onClick={() => setFiltroEstado("EXCLUIDO_O_INVALIDO")}
                  className={`rounded-xl border p-2.5 text-left text-xs ${
                    filtroEstado === "EXCLUIDO_O_INVALIDO"
                      ? "border-slate-700 bg-slate-100"
                      : "border-slate-200 bg-white"
                  }`}
                >
                  <p className="text-[10px] uppercase text-slate-500">Excluidos / Invál.</p>
                  <p className="text-lg font-extrabold text-slate-700">
                    {preview.conteos.excluidoOInvalido}
                  </p>
                </button>
              </div>

              {/* Tabla de vista previa y conciliación */}
              <div className="overflow-hidden rounded-2xl border border-slate-200">
                <div className="max-h-[38vh] overflow-auto">
                  <table className="w-full text-left text-xs text-slate-700">
                    <thead className="sticky top-0 bg-slate-50 text-[10px] uppercase text-slate-500">
                      <tr>
                        <th className="px-2.5 py-2.5">Inc.</th>
                        <th className="px-2.5 py-2.5">DNI / ID</th>
                        <th className="px-2.5 py-2.5">Persona y datos de alta</th>
                        <th className="px-2.5 py-2.5 text-right">Ganancia c/u</th>
                        <th className="px-2.5 py-2.5">Clasificación</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {filasVisibles.map((f) => {
                        const badge = BADGE_ESTADO[f.estado];
                        const checked = seleccionados.has(f.registroId);
                        const ed = ediciones[f.registroId] || {
                          apellido: f.apellidoPropuesto,
                          nombre: f.nombrePropuesto,
                          etapaReferencia: f.etapaPropuesta || "",
                          motivo: "",
                        };
                        const disabledCheck = !f.habilitadoParaImportar || f.yaAcreditado || isPending;

                        return (
                          <tr
                            key={f.registroId}
                            className={`${
                              f.yaAcreditado
                                ? "bg-slate-50/70 opacity-70"
                                : checked
                                  ? "bg-white"
                                  : "bg-slate-50/40"
                            }`}
                          >
                            <td className="px-2.5 py-2 align-top">
                              <input
                                type="checkbox"
                                checked={checked && !f.yaAcreditado}
                                disabled={disabledCheck}
                                onChange={() => toggleFila(f.registroId)}
                                className="mt-1 h-4 w-4 rounded border-slate-300 accent-emerald-600"
                              />
                            </td>
                            <td className="whitespace-nowrap px-2.5 py-2 align-top font-mono text-[11px]">
                              <div className="font-bold text-slate-900">
                                {f.dniNormalizado || f.dniOriginal || "—"}
                              </div>
                              <div className="text-[10px] text-slate-400">
                                #{f.filaNumero} · {f.registroId.slice(0, 12)}
                              </div>
                              {f.fechaRegistro && (
                                <div className="text-[10px] text-slate-400">{f.fechaRegistro}</div>
                              )}
                            </td>
                            <td className="px-2.5 py-2 align-top">
                              <div className="font-semibold text-slate-900">
                                {f.nombreCsv || "—"}
                              </div>
                              {f.personaNombreSistema && (
                                <div className="text-[11px] font-medium text-emerald-700">
                                  Padrón existente: {f.personaNombreSistema}
                                </div>
                              )}
                              <div className="text-[10px] text-slate-500">{f.motivo}</div>

                              {f.modoIdentidad === "CREAR_PERSONA" && checked && !f.yaAcreditado && (
                                <div className="mt-2 grid grid-cols-1 gap-1.5 rounded-xl border border-sky-200 bg-sky-50/60 p-2 sm:grid-cols-3">
                                  <input
                                    type="text"
                                    value={ed.apellido}
                                    onChange={(e) =>
                                      actualizarEdicion(f.registroId, { apellido: e.target.value })
                                    }
                                    placeholder="Apellido *"
                                    className="rounded-lg border border-sky-300 bg-white px-2 py-1 text-[11px] text-slate-900"
                                  />
                                  <input
                                    type="text"
                                    value={ed.nombre}
                                    onChange={(e) =>
                                      actualizarEdicion(f.registroId, { nombre: e.target.value })
                                    }
                                    placeholder="Nombre *"
                                    className="rounded-lg border border-sky-300 bg-white px-2 py-1 text-[11px] text-slate-900"
                                  />
                                  <select
                                    value={ed.etapaReferencia}
                                    onChange={(e) =>
                                      actualizarEdicion(f.registroId, {
                                        etapaReferencia: e.target.value,
                                      })
                                    }
                                    className="rounded-lg border border-sky-300 bg-white px-2 py-1 text-[11px] text-slate-900"
                                  >
                                    <option value="">Etapa (opcional)</option>
                                    {ETAPAS_RAVIOLES.map((et) => (
                                      <option key={et} value={et}>
                                        {et}
                                      </option>
                                    ))}
                                  </select>
                                </div>
                              )}
                            </td>
                            <td className="whitespace-nowrap px-2.5 py-2 text-right align-top font-bold text-slate-900">
                              {f.gananciaIndividual ? formatPrecioRavioles(f.gananciaIndividual) : "—"}
                              {f.yaAcreditado && (
                                <div className="text-[10px] font-semibold text-emerald-700">
                                  Ya acreditado
                                </div>
                              )}
                            </td>
                            <td className="px-2.5 py-2 align-top">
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

              {/* Panel de confirmación explícita */}
              <div className="space-y-3 rounded-2xl border border-amber-300 bg-amber-50/70 p-4 text-xs">
                <div className="flex items-start gap-2 text-amber-950">
                  <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
                  <div className="space-y-1">
                    <p className="font-bold">Resumen transaccional antes de confirmar</p>
                    <p className="text-[11px] text-amber-900">
                      Se procesarán <strong>{resumenSeleccion.filasAprobadas}</strong> operación(es)
                      por un total de{" "}
                      <strong>{formatPrecioRavioles(resumenSeleccion.totalAcreditable)}</strong>{" "}
                      (<strong>{resumenSeleccion.dnisExistentes}</strong> identidad(es) existente(s)
                      reutilizada(s) y <strong>{resumenSeleccion.dnisNuevos}</strong> identidad(es)
                      nueva(s) en <code>public.personas</code>, con{" "}
                      <strong>0 inscripciones</strong> en <code>inscriptos</code>).
                    </p>
                    {resumenSeleccion.altasIncompletas > 0 && (
                      <p className="font-bold text-rose-700">
                        Hay {resumenSeleccion.altasIncompletas} identidad(es) nueva(s) sin apellido o
                        nombre completo. Completá esos campos para habilitar la confirmación.
                      </p>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-[11px] font-bold text-slate-700">
                      Responsable de la importación
                    </label>
                    <input
                      type="text"
                      value={responsable}
                      onChange={(e) => setResponsable(e.target.value)}
                      disabled={isPending}
                      placeholder="Tu nombre (ej: Sol C.)"
                      className="w-full rounded-lg border border-amber-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
                    />
                  </div>
                  <div className="flex flex-col justify-end gap-2">
                    {resumenSeleccion.dnisNuevos > 0 && (
                      <label className="flex cursor-pointer items-center gap-2">
                        <input
                          type="checkbox"
                          checked={confirmacionAltas}
                          onChange={(e) => setConfirmacionAltas(e.target.checked)}
                          disabled={isPending}
                          className="h-4 w-4 rounded border-sky-400 accent-sky-600"
                        />
                        <span className="inline-flex items-center gap-1 text-[11px] font-bold text-sky-950">
                          <UserPlus className="h-3.5 w-3.5" />
                          Confirmo crear {resumenSeleccion.dnisNuevos} identidad(es) en{" "}
                          <code>public.personas</code> (sin inscripción)
                        </span>
                      </label>
                    )}
                    <label className="flex cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        checked={confirmacionExplicita}
                        onChange={(e) => setConfirmacionExplicita(e.target.checked)}
                        disabled={isPending || resumenSeleccion.filasAprobadas === 0}
                        className="h-4 w-4 rounded border-amber-400 accent-emerald-600"
                      />
                      <span className="text-[11px] font-bold text-amber-950">
                        Confirmo acreditar {formatPrecioRavioles(resumenSeleccion.totalAcreditable)}
                      </span>
                    </label>
                  </div>
                </div>
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <footer className="flex flex-col-reverse justify-end gap-2 border-t border-slate-100 p-4 sm:flex-row sm:px-6">
          <button
            type="button"
            onClick={onClose}
            disabled={isPending}
            className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50"
          >
            Cerrar
          </button>
          {preview && (
            <button
              type="button"
              onClick={handleConfirmar}
              disabled={!puedeConfirmar}
              className="inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-bold text-white shadow-xs hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isPending ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Importando en transacción…
                </>
              ) : (
                <>
                  <CheckCircle2 className="h-4 w-4" />
                  Confirmar e importar ({resumenSeleccion.filasAprobadas})
                </>
              )}
            </button>
          )}
        </footer>
      </section>
    </div>
  );
}
