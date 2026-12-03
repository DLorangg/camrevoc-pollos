"use client";

import { useState, useTransition } from "react";
import { registrarInscripcionBuzo } from "@/app/buzos/actions/inscripcion-actions";
import { logoutAnimadorBuzos } from "@/app/buzos/actions/animadores-auth";
import { TALLES_BUZO } from "@/config/buzos-inscripcion";
import { CheckCircle2, Loader2 } from "lucide-react";

const inputCls =
  "w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 focus:border-purple-600 focus:outline-none focus:ring-2 focus:ring-purple-600/20";

export default function InscripcionBuzoForm({ precio }: { precio: number | null }) {
  const [nombre, setNombre] = useState("");
  const [apellido, setApellido] = useState("");
  const [dni, setDni] = useState("");
  const [talle, setTalle] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [exito, setExito] = useState(false);
  const [isPending, startTransition] = useTransition();

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!/^\d{7,9}$/.test(dni.trim())) {
      setError("El DNI debe tener entre 7 y 9 números.");
      return;
    }
    if (!talle) {
      setError("Seleccioná un talle.");
      return;
    }
    startTransition(async () => {
      const res = await registrarInscripcionBuzo({ nombre, apellido, dni: dni.trim(), talle });
      if (res.ok) {
        setExito(true);
      } else {
        setError(res.error);
      }
    });
  };

  const reiniciar = () => {
    setNombre("");
    setApellido("");
    setDni("");
    setTalle("");
    setExito(false);
  };

  if (exito) {
    return (
      <div className="space-y-4 rounded-2xl border border-emerald-200 bg-emerald-50 p-6 text-center">
        <CheckCircle2 className="mx-auto h-10 w-10 text-emerald-600" />
        <p className="text-sm font-bold text-emerald-900">¡Inscripción registrada!</p>
        <button
          type="button"
          onClick={reiniciar}
          className="cursor-pointer rounded-xl bg-purple-600 px-4 py-2 text-xs font-bold text-white hover:bg-purple-700"
        >
          Inscribir a otra persona
        </button>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block text-xs font-bold uppercase tracking-wider text-slate-700">
          Nombre
          <input className={`${inputCls} mt-1.5 normal-case`} required maxLength={80} value={nombre} onChange={(e) => setNombre(e.target.value)} />
        </label>
        <label className="block text-xs font-bold uppercase tracking-wider text-slate-700">
          Apellido
          <input className={`${inputCls} mt-1.5 normal-case`} required maxLength={80} value={apellido} onChange={(e) => setApellido(e.target.value)} />
        </label>
      </div>
      <label className="block text-xs font-bold uppercase tracking-wider text-slate-700">
        DNI
        <input
          className={`${inputCls} mt-1.5 normal-case`}
          required
          inputMode="numeric"
          maxLength={9}
          placeholder="Solo números"
          value={dni}
          onChange={(e) => setDni(e.target.value.replace(/\D/g, ""))}
        />
      </label>
      <label className="block text-xs font-bold uppercase tracking-wider text-slate-700">
        Talle
        <select className={`${inputCls} mt-1.5 normal-case`} required value={talle} onChange={(e) => setTalle(e.target.value)}>
          <option value="">Seleccioná un talle</option>
          {TALLES_BUZO.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
      </label>

      {precio !== null && (
        <p className="text-xs font-semibold text-slate-700">
          Precio: ${precio.toLocaleString("es-AR")}
        </p>
      )}

      {error && <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">{error}</div>}

      <button
        type="submit"
        disabled={isPending}
        className="flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl bg-purple-600 px-4 py-2.5 text-xs font-bold text-white hover:bg-purple-700 disabled:opacity-50"
      >
        {isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
        <span>{isPending ? "Registrando..." : "Inscribirme"}</span>
      </button>

      <button
        type="button"
        onClick={async () => {
          await logoutAnimadorBuzos();
          window.location.reload();
        }}
        className="block w-full cursor-pointer text-center text-[11px] text-slate-400 hover:text-slate-600"
      >
        Cerrar sesión de animadores
      </button>
    </form>
  );
}
