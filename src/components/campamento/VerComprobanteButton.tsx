"use client";

import { useState } from "react";
import { FileText, ExternalLink, Loader2, AlertCircle } from "lucide-react";
import {
  obtenerUrlFirmadaComprobanteCoordinador,
  obtenerUrlFirmadaComprobanteAdminGeneral,
} from "@/app/campamento/actions/comprobantes-privados";

interface VerComprobanteButtonProps {
  pagoId: string;
  rol: "coordinador" | "admin-general";
  label?: string;
  className?: string;
  fileIconClassName?: string;
  externalIconClassName?: string;
}

export default function VerComprobanteButton({
  pagoId,
  rol,
  label = "Ver Comprobante",
  className = "",
  fileIconClassName = "h-3.5 w-3.5",
  externalIconClassName = "h-3 w-3",
}: VerComprobanteButtonProps) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fallbackUrl, setFallbackUrl] = useState<string | null>(null);

  const handleVerComprobante = async () => {
    if (loading) return;
    setLoading(true);
    setError(null);
    setFallbackUrl(null);

    // Pre-abrir pestaña durante el gesto del usuario para evitar bloqueadores de popups
    const popup = typeof window !== "undefined" ? window.open("", "_blank") : null;
    if (popup) {
      popup.opener = null;
    }

    try {
      const res =
        rol === "coordinador"
          ? await obtenerUrlFirmadaComprobanteCoordinador(pagoId)
          : await obtenerUrlFirmadaComprobanteAdminGeneral(pagoId);

      if (!res.ok) {
        if (popup && !popup.closed) {
          popup.close();
        }
        setError(res.error);
        return;
      }

      if (popup && !popup.closed) {
        popup.location.replace(res.signedUrl);
      } else {
        const opened = window.open(res.signedUrl, "_blank", "noopener,noreferrer");
        if (!opened) {
          setFallbackUrl(res.signedUrl);
        }
      }
    } catch {
      if (popup && !popup.closed) {
        popup.close();
      }
      setError("No se pudo conectar con el servidor para abrir el comprobante.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <span className="inline-flex flex-col items-start gap-1">
      <button
        type="button"
        onClick={handleVerComprobante}
        disabled={loading}
        aria-busy={loading}
        className={`cursor-pointer disabled:opacity-60 disabled:cursor-wait ${className}`}
      >
        {loading ? (
          <Loader2 className={`${fileIconClassName} animate-spin`} />
        ) : (
          <FileText className={fileIconClassName} />
        )}
        <span>{loading ? "Abriendo..." : label}</span>
        {!loading && <ExternalLink className={externalIconClassName} />}
      </button>

      {error && (
        <span
          role="alert"
          className="inline-flex items-center gap-1 text-[11px] font-medium text-red-600"
        >
          <AlertCircle className="w-3 h-3 shrink-0" />
          {error}
        </span>
      )}

      {fallbackUrl && (
        <a
          href={fallbackUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="text-[11px] font-semibold text-blue-700 underline hover:text-blue-900"
        >
          Abrir comprobante (enlace temporal)
        </a>
      )}
    </span>
  );
}
