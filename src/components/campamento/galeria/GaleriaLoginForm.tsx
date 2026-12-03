"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import Image from "next/image";
import { Lock, Loader2, AlertCircle, ShieldCheck } from "lucide-react";
import { autenticarGaleriaPrivadaAction } from "@/app/campamento/actions/galerias-privadas";

interface GaleriaLoginFormProps {
  slug: string;
}

export default function GaleriaLoginForm({ slug }: GaleriaLoginFormProps) {
  const router = useRouter();
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!password.trim() || isPending) return;
    setError(null);

    startTransition(async () => {
      const res = await autenticarGaleriaPrivadaAction(slug, password);
      if (res.ok) {
        router.refresh();
      } else {
        setError(res.error || "Enlace o contraseña inválidos.");
      }
    });
  };

  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-50 px-4 py-10">
      <div className="w-full max-w-md rounded-3xl border border-slate-200 bg-white p-6 sm:p-8 shadow-xl space-y-6">
        <div className="flex flex-col items-center text-center space-y-3">
          <Image
            src="/logo.png"
            alt="CamReVoc"
            width={56}
            height={56}
            className="h-14 w-14 rounded-2xl object-contain"
          />
          <div className="space-y-1">
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-3 py-0.5 text-[11px] font-bold text-emerald-900">
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-700" />
              Galería Privada de Comprobantes
            </span>
            <h1 className="text-xl font-black text-slate-900">
              Acceso protegido con contraseña
            </h1>
            <p className="text-xs text-slate-500">
              Ingresá la contraseña compartida por Administración para consultar los comprobantes
              incluidos en esta rendición.
            </p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label
              htmlFor="galeria-password"
              className="mb-1.5 block text-xs font-bold text-slate-700"
            >
              Contraseña de la galería
            </label>
            <div className="relative">
              <Lock className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                id="galeria-password"
                type="password"
                autoComplete="off"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={isPending}
                placeholder="Ej: XXXX-XXXX-XXXX"
                className="w-full rounded-xl border border-slate-300 bg-slate-50 py-2.5 pl-10 pr-4 text-sm font-mono text-slate-900 focus:border-emerald-600 focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600/20 disabled:opacity-60"
              />
            </div>
          </div>

          {error && (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs font-semibold text-rose-800"
            >
              <AlertCircle className="h-4 w-4 shrink-0 text-rose-600" />
              <span>{error}</span>
            </div>
          )}

          <button
            type="submit"
            disabled={isPending || !password.trim()}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 py-2.5 text-sm font-bold text-white shadow-sm hover:bg-emerald-700 transition-colors cursor-pointer disabled:opacity-50"
          >
            {isPending ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Validando acceso…
              </>
            ) : (
              <>
                <Lock className="h-4 w-4" />
                Ingresar a la galería
              </>
            )}
          </button>
        </form>

        <p className="text-center text-[11px] text-slate-400">
          Acceso de solo lectura · Casa Salesiana Don Bosco Neuquén
        </p>
      </div>
    </main>
  );
}
