"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  X,
  Images,
  Copy,
  Check,
  Loader2,
  AlertCircle,
  FileSpreadsheet,
  KeyRound,
  Link as LinkIcon,
  ShieldAlert,
} from "lucide-react";
import type { InscriptoAdminGeneral } from "@/types/campamento";
import { crearGaleriaComprobantesAction } from "@/app/campamento/actions/galerias-privadas";

interface GenerarGaleriaModalProps {
  seleccionados: InscriptoAdminGeneral[];
  onClose: () => void;
  onExportarExcelConGaleria: (galeriaUrl: string, inscriptoIds: string[]) => Promise<void>;
}

export default function GenerarGaleriaModal({
  seleccionados,
  onClose,
  onExportarExcelConGaleria,
}: GenerarGaleriaModalProps) {
  const router = useRouter();
  const [titulo, setTitulo] = useState("");
  const [isPending, startTransition] = useTransition();
  const [isExportingExcel, setIsExportingExcel] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<"url" | "password" | null>(null);

  const [galeriaCreada, setGaleriaCreada] = useState<{
    id: string;
    slug: string;
    path: string;
    titulo: string;
    password: string;
    totalParticipantes: number;
    totalComprobantes: number;
  } | null>(null);

  const fullUrl =
    galeriaCreada && typeof window !== "undefined"
      ? `${window.location.origin}${galeriaCreada.path}`
      : galeriaCreada?.path || "";

  const totalComprobantesEstimados = seleccionados.reduce((sum, ins) => {
    const urls = new Set(
      ins.pagos
        .filter(
          (p) =>
            p.estado !== "RECHAZADO" &&
            p.estado !== "REVERTIDO" &&
            Boolean(p.comprobante_url?.trim()),
        )
        .map((p) => p.comprobante_url!.trim()),
    );
    return sum + urls.size;
  }, 0);

  const handleCopy = async (value: string, field: "url" | "password") => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      setTimeout(() => setCopiedField(null), 2000);
    } catch {
      // Fallback silencioso si el portapapeles no está disponible
    }
  };

  const handleGenerar = (e: React.FormEvent) => {
    e.preventDefault();
    if (isPending || seleccionados.length === 0) return;
    setError(null);

    startTransition(async () => {
      const res = await crearGaleriaComprobantesAction({
        inscriptoIds: seleccionados.map((s) => s.id),
        titulo: titulo.trim() || undefined,
      });

      if (res.ok && res.galeria) {
        setGaleriaCreada(res.galeria);
        router.refresh();
      } else {
        setError(res.error || "No se pudo generar la galería privada.");
      }
    });
  };

  const handleDescargarExcel = async () => {
    if (!galeriaCreada || !fullUrl || isExportingExcel) return;
    setIsExportingExcel(true);
    try {
      await onExportarExcelConGaleria(
        fullUrl,
        seleccionados.map((s) => s.id),
      );
    } finally {
      setIsExportingExcel(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isPending && !isExportingExcel) onClose();
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="generar-galeria-title"
        className="flex max-h-[92vh] w-full max-w-xl flex-col rounded-3xl border border-slate-200 bg-white shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-slate-100 p-5 sm:px-6">
          <div>
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-bold text-emerald-900">
              <Images className="h-3 w-3" />
              Galería Privada de Comprobantes
            </span>
            <h3 id="generar-galeria-title" className="mt-1 text-lg font-black text-slate-900">
              {galeriaCreada
                ? "Galería generada correctamente"
                : `Generar galería para ${seleccionados.length} participante(s)`}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isPending || isExportingExcel}
            className="flex h-9 w-9 items-center justify-center rounded-xl bg-slate-100 text-slate-500 hover:bg-slate-200 cursor-pointer"
            aria-label="Cerrar"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Body */}
        <div className="overflow-y-auto p-5 sm:px-6 space-y-4">
          {!galeriaCreada ? (
            <form onSubmit={handleGenerar} className="space-y-4">
              <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4 text-xs text-slate-700 space-y-1.5">
                <p>
                  <strong>Participantes seleccionados:</strong> {seleccionados.length}
                </p>
                <p>
                  <strong>Comprobantes detectados:</strong> {totalComprobantesEstimados} (incluye
                  múltiples comprobantes por persona sin duplicados; participantes sin comprobantes
                  también se incluyen sin error).
                </p>
                <p className="text-[11px] text-slate-500">
                  Se generará un enlace aleatorio sin datos personales y una contraseña
                  independiente para esta galería. El almacenamiento permanecerá privado y podrás
                  revocar el acceso en cualquier momento.
                </p>
              </div>

              <div>
                <label
                  htmlFor="titulo-galeria-input"
                  className="mb-1 block text-xs font-bold text-slate-700"
                >
                  Nombre / referencia de la galería (opcional)
                </label>
                <input
                  id="titulo-galeria-input"
                  type="text"
                  maxLength={160}
                  value={titulo}
                  onChange={(e) => setTitulo(e.target.value)}
                  disabled={isPending}
                  placeholder="Ej: Rendición Casa — Junín 1ra Etapa"
                  className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-emerald-600 focus:outline-none focus:ring-2 focus:ring-emerald-600/20"
                />
              </div>

              {error && (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs font-semibold text-rose-800"
                >
                  <AlertCircle className="h-4 w-4 shrink-0" />
                  <span>{error}</span>
                </div>
              )}

              <div className="flex flex-col-reverse sm:flex-row justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={isPending}
                  className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={isPending}
                  className="inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-bold text-white shadow-xs hover:bg-emerald-700 cursor-pointer disabled:opacity-50"
                >
                  {isPending ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      Generando galería…
                    </>
                  ) : (
                    <>
                      <Images className="h-4 w-4" />
                      Generar galería privada
                    </>
                  )}
                </button>
              </div>
            </form>
          ) : (
            <div className="space-y-4">
              <div className="rounded-2xl border border-amber-300 bg-amber-50 p-3.5 text-xs text-amber-950 flex items-start gap-2.5">
                <ShieldAlert className="h-4 w-4 shrink-0 text-amber-700 mt-0.5" />
                <div>
                  <p className="font-bold">
                    Guardá la contraseña ahora: se muestra una sola vez.
                  </p>
                  <p className="mt-0.5 text-[11px] text-amber-900">
                    Compartí el enlace y la contraseña por canales separados. La contraseña nunca se
                    incluye dentro del archivo Excel ni en la URL.
                  </p>
                </div>
              </div>

              {/* Enlace */}
              <div className="rounded-2xl border border-slate-200 bg-slate-50 p-3.5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-600">
                    <LinkIcon className="h-3.5 w-3.5 text-emerald-600" />
                    Enlace compartible
                  </span>
                  <button
                    type="button"
                    onClick={() => handleCopy(fullUrl, "url")}
                    className="inline-flex items-center gap-1 rounded-lg bg-white border border-slate-200 px-2.5 py-1 text-[11px] font-bold text-slate-700 hover:bg-slate-100 cursor-pointer"
                  >
                    {copiedField === "url" ? (
                      <>
                        <Check className="h-3 w-3 text-emerald-600" />
                        Copiado
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" />
                        Copiar enlace
                      </>
                    )}
                  </button>
                </div>
                <p className="break-all rounded-lg bg-white border border-slate-200 p-2 font-mono text-xs text-slate-800">
                  {fullUrl}
                </p>
              </div>

              {/* Contraseña */}
              <div className="rounded-2xl border border-emerald-200 bg-emerald-50/70 p-3.5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-emerald-900">
                    <KeyRound className="h-3.5 w-3.5 text-emerald-700" />
                    Contraseña independiente
                  </span>
                  <button
                    type="button"
                    onClick={() => handleCopy(galeriaCreada.password, "password")}
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-700 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-emerald-800 cursor-pointer"
                  >
                    {copiedField === "password" ? (
                      <>
                        <Check className="h-3 w-3" />
                        Copiada
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" />
                        Copiar contraseña
                      </>
                    )}
                  </button>
                </div>
                <p className="rounded-lg bg-white border border-emerald-200 p-2.5 text-center font-mono text-lg font-black tracking-widest text-slate-900">
                  {galeriaCreada.password}
                </p>
              </div>

              <p className="text-[11px] text-slate-500">
                Incluye <strong>{galeriaCreada.totalParticipantes}</strong> participante(s) y{" "}
                <strong>{galeriaCreada.totalComprobantes}</strong> comprobante(s).
              </p>

              {/* Integración directa con Excel */}
              <div className="flex flex-col sm:flex-row justify-between gap-2 border-t border-slate-100 pt-3">
                <button
                  type="button"
                  onClick={handleDescargarExcel}
                  disabled={isExportingExcel}
                  className="inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-bold text-white shadow-xs hover:bg-emerald-700 cursor-pointer disabled:opacity-50"
                >
                  {isExportingExcel ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <FileSpreadsheet className="h-4 w-4" />
                  )}
                  {isExportingExcel
                    ? "Generando Excel…"
                    : "Exportar Excel con columna Comprobantes"}
                </button>

                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-xs font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
                >
                  Listo
                </button>
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
