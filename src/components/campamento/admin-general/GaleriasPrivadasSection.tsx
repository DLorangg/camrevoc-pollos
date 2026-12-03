"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  Images,
  Copy,
  Check,
  ShieldOff,
  Loader2,
  CheckCircle2,
  XCircle,
  Users,
  AlertCircle,
} from "lucide-react";
import type { GaleriaAdminResumen } from "@/types/campamento";
import { revocarGaleriaComprobantesAction } from "@/app/campamento/actions/galerias-privadas";

interface GaleriasPrivadasSectionProps {
  galerias: GaleriaAdminResumen[];
}

const fmtFecha = new Intl.DateTimeFormat("es-AR", {
  dateStyle: "short",
  timeStyle: "short",
  timeZone: "America/Argentina/Buenos_Aires",
});

export default function GaleriasPrivadasSection({
  galerias,
}: GaleriasPrivadasSectionProps) {
  const router = useRouter();
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [confirmandoRevocarId, setConfirmandoRevocarId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const handleCopiarEnlace = async (galeria: GaleriaAdminResumen) => {
    const url =
      typeof window !== "undefined"
        ? `${window.location.origin}/campamento/galeria/${encodeURIComponent(galeria.slug)}`
        : `/campamento/galeria/${encodeURIComponent(galeria.slug)}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedId(galeria.id);
      setTimeout(() => setCopiedId(null), 2000);
    } catch {
      // ignore
    }
  };

  const handleRevocar = (galeriaId: string) => {
    setErrorMsg(null);
    startTransition(async () => {
      const res = await revocarGaleriaComprobantesAction(galeriaId);
      if (res.ok) {
        setConfirmandoRevocarId(null);
        router.refresh();
      } else {
        setErrorMsg(res.error || "No se pudo revocar la galería.");
      }
    });
  };

  if (galerias.length === 0) {
    return (
      <section className="rounded-2xl border border-slate-200 bg-white p-10 text-center text-slate-500 shadow-2xs">
        <Images className="mx-auto h-8 w-8 text-slate-300" />
        <p className="mt-2 text-sm font-bold text-slate-700">
          Todavía no se generaron galerías privadas de comprobantes
        </p>
        <p className="mt-1 text-xs text-slate-400">
          Seleccioná participantes en la pestaña Nómina y presioná «Generar galería privada».
        </p>
      </section>
    );
  }

  return (
    <section className="space-y-4">
      {errorMsg && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-2xl border border-rose-300 bg-rose-50 p-3.5 text-xs font-semibold text-rose-800"
        >
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {galerias.map((g) => {
        const esActiva = g.estado === "ACTIVA";
        const confirmando = confirmandoRevocarId === g.id;

        return (
          <article
            key={g.id}
            className={`rounded-2xl border p-4 sm:p-5 shadow-2xs space-y-3 ${
              esActiva ? "border-slate-200 bg-white" : "border-slate-200 bg-slate-50/70"
            }`}
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-base font-black text-slate-900">{g.titulo}</h3>
                  {esActiva ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-bold text-emerald-800">
                      <CheckCircle2 className="h-3 w-3" />
                      ACTIVA
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 rounded-full bg-rose-100 px-2.5 py-0.5 text-[11px] font-bold text-rose-800">
                      <XCircle className="h-3 w-3" />
                      REVOCADA
                    </span>
                  )}
                </div>

                <p className="text-xs text-slate-500">
                  Creada el{" "}
                  <strong className="text-slate-700">
                    {fmtFecha.format(new Date(g.created_at))}
                  </strong>{" "}
                  · {g.totalParticipantes} participante(s) · {g.totalComprobantes} comprobante(s)
                  {g.revocada_at && (
                    <>
                      {" "}
                      · Revocada el{" "}
                      <strong className="text-rose-800">
                        {fmtFecha.format(new Date(g.revocada_at))}
                      </strong>
                    </>
                  )}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {esActiva && (
                  <button
                    type="button"
                    onClick={() => handleCopiarEnlace(g)}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-100 cursor-pointer"
                  >
                    {copiedId === g.id ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-emerald-600" />
                        Enlace copiado
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" />
                        Copiar enlace
                      </>
                    )}
                  </button>
                )}

                {esActiva && !confirmando && (
                  <button
                    type="button"
                    onClick={() => {
                      setErrorMsg(null);
                      setConfirmandoRevocarId(g.id);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-bold text-rose-800 hover:bg-rose-100 cursor-pointer"
                  >
                    <ShieldOff className="h-3.5 w-3.5" />
                    Revocar acceso
                  </button>
                )}
              </div>
            </div>

            {esActiva && confirmando && (
              <div className="rounded-xl border border-rose-300 bg-rose-50 p-3.5 text-xs text-rose-950 space-y-2.5">
                <p className="font-bold">
                  ¿Confirmás revocar el acceso a &ldquo;{g.titulo}&rdquo;?
                </p>
                <p className="text-[11px] text-rose-900">
                  El enlace dejará de funcionar de inmediato y todas las sesiones abiertas quedarán
                  invalidadas. Los comprobantes originales en el sistema no se borrarán.
                </p>
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setConfirmandoRevocarId(null)}
                    disabled={isPending}
                    className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
                  >
                    Cancelar
                  </button>
                  <button
                    type="button"
                    onClick={() => handleRevocar(g.id)}
                    disabled={isPending}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-rose-700 px-3 py-1.5 text-xs font-bold text-white hover:bg-rose-800 cursor-pointer disabled:opacity-50"
                  >
                    {isPending ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        Revocando…
                      </>
                    ) : (
                      "Confirmar revocación"
                    )}
                  </button>
                </div>
              </div>
            )}

            {/* Lista desplegable de participantes incluidos */}
            <details className="text-xs text-slate-600 border-t border-slate-100 pt-2">
              <summary className="cursor-pointer font-bold text-slate-700 hover:text-slate-900 inline-flex items-center gap-1.5">
                <Users className="h-3.5 w-3.5 text-slate-400" />
                Ver participantes incluidos ({g.participantes.length})
              </summary>
              <ul className="mt-2 grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                {g.participantes.map((p) => (
                  <li
                    key={p.inscriptoId}
                    className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50/70 px-2.5 py-1.5 text-[11px]"
                  >
                    <span className="font-semibold text-slate-800 truncate">
                      {p.apellido}, {p.nombre}{" "}
                      <span className="font-normal text-slate-500">({p.etapa})</span>
                    </span>
                    <span className="shrink-0 rounded bg-white border border-slate-200 px-1.5 py-0.5 text-[10px] font-bold text-slate-600">
                      {p.cantidadComprobantes} doc.
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          </article>
        );
      })}
    </section>
  );
}
