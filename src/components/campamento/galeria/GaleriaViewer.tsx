"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import Image from "next/image";
import {
  FileText,
  Download,
  LogOut,
  ChevronLeft,
  ChevronRight,
  X,
  ExternalLink,
  ShieldCheck,
  Users,
  Images,
} from "lucide-react";
import type {
  GaleriaPublicaAutorizadaDTO,
  GaleriaPublicaComprobanteItem,
} from "@/types/campamento";
import { cerrarSesionGaleriaPrivadaAction } from "@/app/campamento/actions/galerias-privadas";
import { formatPrecio } from "@/config/campamento";

interface GaleriaViewerProps {
  galeria: GaleriaPublicaAutorizadaDTO;
}

interface FlatViewerItem {
  item: GaleriaPublicaComprobanteItem;
  participanteLabel: string;
  etapaDestino: string;
  url: string;
}

const fmtFecha = new Intl.DateTimeFormat("es-AR", {
  dateStyle: "short",
  timeStyle: "short",
  timeZone: "America/Argentina/Buenos_Aires",
});

export default function GaleriaViewer({ galeria }: GaleriaViewerProps) {
  const router = useRouter();
  const [isLoggingOut, startLogout] = useTransition();
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const [failedImages, setFailedImages] = useState<Set<string>>(() => new Set());

  const markImageFailed = (itemId: string) => {
    setFailedImages((prev) => {
      if (prev.has(itemId)) return prev;
      const next = new Set(prev);
      next.add(itemId);
      return next;
    });
  };

  const buildArchivoUrl = (itemId: string, download = false) =>
    `/campamento/galeria/${encodeURIComponent(galeria.slug)}/archivo/${encodeURIComponent(itemId)}${download ? "?download=1" : ""}`;

  // Lista plana de todos los comprobantes para navegar con Anterior / Siguiente
  const flatItems = useMemo<FlatViewerItem[]>(() => {
    const arr: FlatViewerItem[] = [];
    for (const grupo of galeria.grupos) {
      const participanteLabel = `${grupo.apellido}, ${grupo.nombre}`.trim();
      const etapaDestino = [grupo.destino, grupo.etapa].filter(Boolean).join(" · ");
      for (const item of grupo.comprobantes) {
        arr.push({
          item,
          participanteLabel,
          etapaDestino,
          url: buildArchivoUrl(item.itemId),
        });
      }
    }
    return arr;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [galeria]);

  const indexByItemId = useMemo(() => {
    const map = new Map<string, number>();
    flatItems.forEach((entry, idx) => map.set(entry.item.itemId, idx));
    return map;
  }, [flatItems]);

  // Navegación por teclado dentro del visor
  useEffect(() => {
    if (viewerIndex === null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setViewerIndex(null);
      } else if (e.key === "ArrowLeft") {
        setViewerIndex((prev) => (prev === null ? null : (prev - 1 + flatItems.length) % flatItems.length));
      } else if (e.key === "ArrowRight") {
        setViewerIndex((prev) => (prev === null ? null : (prev + 1) % flatItems.length));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [viewerIndex, flatItems.length]);

  const handleLogout = () => {
    startLogout(async () => {
      await cerrarSesionGaleriaPrivadaAction(galeria.slug);
      router.refresh();
    });
  };

  const currentViewerItem = viewerIndex !== null ? flatItems[viewerIndex] : null;

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 pb-16">
      {/* Header */}
      <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur-md">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3 min-w-0">
            <Image
              src="/logo.png"
              alt="CamReVoc"
              width={36}
              height={36}
              className="h-9 w-9 shrink-0 rounded-xl object-contain"
            />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="truncate text-sm sm:text-base font-black text-slate-900">
                  {galeria.titulo}
                </h1>
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-900">
                  <ShieldCheck className="h-3 w-3 text-emerald-700" />
                  Solo lectura
                </span>
              </div>
              <p className="text-[11px] text-slate-500">
                Generada el {fmtFecha.format(new Date(galeria.createdAt))} ·{" "}
                {galeria.totalParticipantes} participante(s) · {galeria.totalComprobantes}{" "}
                comprobante(s)
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleLogout}
            disabled={isLoggingOut}
            className="flex shrink-0 items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer disabled:opacity-50"
          >
            <LogOut className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Cerrar sesión</span>
            <span className="sm:hidden">Salir</span>
          </button>
        </div>
      </header>

      {/* Contenido principal */}
      <main className="mx-auto max-w-6xl px-4 pt-6 sm:px-6 space-y-6">
        {/* Resumen */}
        <section className="grid grid-cols-2 gap-3 sm:max-w-md">
          <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
            <div className="flex items-center justify-between text-slate-500">
              <span className="text-[11px] font-bold uppercase tracking-wider">Participantes</span>
              <Users className="h-4 w-4 text-emerald-600" />
            </div>
            <p className="mt-1.5 text-2xl font-black text-slate-900">
              {galeria.totalParticipantes}
            </p>
          </div>
          <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
            <div className="flex items-center justify-between text-slate-500">
              <span className="text-[11px] font-bold uppercase tracking-wider">Comprobantes</span>
              <Images className="h-4 w-4 text-emerald-600" />
            </div>
            <p className="mt-1.5 text-2xl font-black text-slate-900">
              {galeria.totalComprobantes}
            </p>
          </div>
        </section>

        {/* Grupos por participante */}
        <div className="space-y-5">
          {galeria.grupos.map((grupo) => (
            <section
              key={grupo.grupoKey}
              className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 shadow-2xs space-y-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
                <div>
                  <h2 className="text-base sm:text-lg font-black text-slate-900">
                    {grupo.apellido}, {grupo.nombre}
                  </h2>
                  <p className="text-xs text-slate-500">
                    {[grupo.destino, grupo.etapa].filter(Boolean).join(" · ")}
                  </p>
                </div>
                <span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-bold text-slate-700">
                  {grupo.comprobantes.length}{" "}
                  {grupo.comprobantes.length === 1 ? "comprobante" : "comprobantes"}
                </span>
              </div>

              {grupo.comprobantes.length === 0 ? (
                <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/60 p-5 text-center text-xs text-slate-400">
                  Este participante no posee comprobantes adjuntos en esta rendición.
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {grupo.comprobantes.map((comp) => {
                    const url = buildArchivoUrl(comp.itemId);
                    const downloadUrl = buildArchivoUrl(comp.itemId, true);
                    const flatIdx = indexByItemId.get(comp.itemId) ?? 0;

                    return (
                      <article
                        key={comp.itemId}
                        className="flex flex-col overflow-hidden rounded-2xl border border-slate-200 bg-slate-50/50 transition-shadow hover:shadow-md"
                      >
                        <button
                          type="button"
                          onClick={() => setViewerIndex(flatIdx)}
                          className="group relative flex h-44 w-full items-center justify-center overflow-hidden bg-slate-100 cursor-pointer"
                        >
                          {comp.esPdf ? (
                            <div className="flex flex-col items-center gap-2 text-slate-600 group-hover:text-emerald-700 transition-colors">
                              <FileText className="h-12 w-12" />
                              <span className="text-xs font-bold">Documento PDF · Clic para ver</span>
                            </div>
                          ) : failedImages.has(comp.itemId) ? (
                            <div className="flex flex-col items-center gap-1.5 px-4 text-center text-slate-400">
                              <FileText className="h-8 w-8" />
                              <span className="text-[11px] font-semibold">
                                Archivo no disponible en almacenamiento
                              </span>
                            </div>
                          ) : (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img
                              src={url}
                              alt={`Comprobante de ${grupo.apellido}, ${grupo.nombre}`}
                              loading="lazy"
                              onError={() => markImageFailed(comp.itemId)}
                              className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-105"
                            />
                          )}
                        </button>

                        <div className="flex flex-1 flex-col justify-between gap-2 p-3 text-xs">
                          <div className="space-y-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-black text-slate-900">
                                {formatPrecio(comp.monto)}
                              </span>
                              <span
                                className={`rounded-md px-1.5 py-0.5 text-[10px] font-bold ${
                                  comp.estadoPago === "APROBADO"
                                    ? "bg-emerald-100 text-emerald-800"
                                    : "bg-amber-100 text-amber-900 border border-amber-300"
                                }`}
                              >
                                {comp.estadoPago === "APROBADO"
                                  ? "APROBADO"
                                  : "PENDIENTE DE APROBACIÓN"}
                              </span>
                            </div>
                            <p className="text-[11px] text-slate-500">
                              {comp.esEfectivo ? "💵 Efectivo" : "🏦 Transferencia"}
                              {comp.fechaPago
                                ? ` · ${fmtFecha.format(new Date(comp.fechaPago))}`
                                : ""}
                            </p>
                          </div>

                          <div className="flex items-center justify-between gap-2 border-t border-slate-200/70 pt-2">
                            <button
                              type="button"
                              onClick={() => setViewerIndex(flatIdx)}
                              className="text-xs font-bold text-emerald-700 hover:underline cursor-pointer"
                            >
                              Ampliar
                            </button>
                            <a
                              href={downloadUrl}
                              className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-600 hover:text-slate-900"
                            >
                              <Download className="h-3.5 w-3.5" />
                              Descargar
                            </a>
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </section>
          ))}
        </div>
      </main>

      {/* Lightbox / Visor con navegación */}
      {currentViewerItem && viewerIndex !== null && (
        <div
          className="fixed inset-0 z-50 flex flex-col bg-slate-950/90 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
        >
          {/* Barra superior */}
          <div className="flex items-center justify-between gap-3 border-b border-white/10 px-4 py-3 text-white">
            <div className="min-w-0">
              <p className="truncate text-sm font-bold">{currentViewerItem.participanteLabel}</p>
              <p className="text-[11px] text-slate-300">
                {currentViewerItem.etapaDestino} · {formatPrecio(currentViewerItem.item.monto)} ·{" "}
                {viewerIndex + 1} de {flatItems.length}
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <a
                href={currentViewerItem.url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 rounded-lg bg-white/10 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-white/20"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Abrir</span>
              </a>
              <a
                href={`${currentViewerItem.url}?download=1`}
                className="inline-flex items-center gap-1 rounded-lg bg-white/10 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-white/20"
              >
                <Download className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Descargar</span>
              </a>
              <button
                type="button"
                onClick={() => setViewerIndex(null)}
                aria-label="Cerrar visor"
                className="rounded-lg bg-white/10 p-1.5 text-white hover:bg-white/20 cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
          </div>

          {/* Área de visualización */}
          <div className="relative flex flex-1 items-center justify-center overflow-hidden p-4 sm:p-8">
            {flatItems.length > 1 && (
              <button
                type="button"
                onClick={() =>
                  setViewerIndex((viewerIndex - 1 + flatItems.length) % flatItems.length)
                }
                aria-label="Comprobante anterior"
                className="absolute left-3 sm:left-6 z-10 flex h-10 w-10 items-center justify-center rounded-full bg-white/15 text-white hover:bg-white/30 cursor-pointer"
              >
                <ChevronLeft className="h-6 w-6" />
              </button>
            )}

            {currentViewerItem.item.esPdf ? (
              <iframe
                src={currentViewerItem.url}
                title={`PDF de ${currentViewerItem.participanteLabel}`}
                className="h-full w-full max-w-4xl rounded-xl bg-white"
              />
            ) : (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={currentViewerItem.url}
                alt={`Comprobante de ${currentViewerItem.participanteLabel}`}
                className="max-h-full max-w-full rounded-xl object-contain shadow-2xl"
              />
            )}

            {flatItems.length > 1 && (
              <button
                type="button"
                onClick={() => setViewerIndex((viewerIndex + 1) % flatItems.length)}
                aria-label="Comprobante siguiente"
                className="absolute right-3 sm:right-6 z-10 flex h-10 w-10 items-center justify-center rounded-full bg-white/15 text-white hover:bg-white/30 cursor-pointer"
              >
                <ChevronRight className="h-6 w-6" />
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
