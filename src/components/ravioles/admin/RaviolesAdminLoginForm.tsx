"use client";

import { useState, useTransition } from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertCircle, ArrowRight, ChevronLeft, Loader2, Lock, ShieldCheck } from "lucide-react";
import { loginAdminRaviolesAction } from "@/app/ravioles/actions/admin-actions";

export default function RaviolesAdminLoginForm() {
  const router = useRouter();
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!password.trim()) {
      setError("Ingresá la contraseña de Administración General.");
      return;
    }

    startTransition(async () => {
      const res = await loginAdminRaviolesAction(password);
      if (!res.ok) {
        setError(res.error || "Contraseña incorrecta.");
        return;
      }
      router.push("/ravioles/admin");
      router.refresh();
    });
  };

  return (
    <main className="flex min-h-screen items-center justify-center bg-gradient-to-b from-amber-50/60 via-white to-slate-100 p-4">
      <div className="w-full max-w-md space-y-6 rounded-3xl border border-slate-200 bg-white p-6 shadow-xl shadow-slate-200/60 sm:p-8">
        <div className="flex flex-col items-center text-center">
          <div className="mb-3 flex items-center gap-2.5">
            <Image
              src="/logo.png"
              alt="CamReVoc"
              width={44}
              height={44}
              className="h-11 w-11 rounded-xl object-contain"
            />
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-amber-100 text-amber-700">
              <Lock className="h-5 w-5" />
            </div>
          </div>
          <h1 className="text-xl font-extrabold text-slate-900">
            Administración · Venta de Ravioles
          </h1>
          <p className="mt-1 text-xs text-slate-500">
            Acceso exclusivo para Tesorería y Administración General (misma credencial que el Panel
            General de Saldos).
          </p>
        </div>

        {error && (
          <div className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs font-medium text-rose-800">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
            <span>{error}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor="rav-admin-pass" className="block text-xs font-semibold text-slate-700">
              Contraseña de Administración General
            </label>
            <input
              id="rav-admin-pass"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••••••"
              disabled={isPending}
              className="mt-1.5 w-full rounded-xl border border-slate-300 bg-white px-4 py-3 text-sm text-slate-900 focus:border-amber-500 focus:outline-none focus:ring-2 focus:ring-amber-200"
            />
          </div>

          <button
            type="submit"
            disabled={isPending}
            className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-amber-600 px-4 py-3 text-sm font-bold text-white shadow-sm transition-colors hover:bg-amber-700 disabled:opacity-60"
          >
            {isPending ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Verificando...
              </>
            ) : (
              <>
                Ingresar al panel Ravioles
                <ArrowRight className="h-4 w-4" />
              </>
            )}
          </button>
        </form>

        <div className="flex items-center justify-between border-t border-slate-100 pt-4 text-xs text-slate-500">
          <Link
            href="/ravioles"
            className="inline-flex items-center gap-1 hover:text-amber-700 transition-colors"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
            Formulario Ravioles
          </Link>
          <span className="inline-flex items-center gap-1 text-emerald-700">
            <ShieldCheck className="h-3.5 w-3.5" />
            Sesión segura
          </span>
        </div>
      </div>
    </main>
  );
}
