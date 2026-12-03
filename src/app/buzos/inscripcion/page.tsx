import Image from "next/image";
import Link from "next/link";
import { ChevronLeft, Shirt } from "lucide-react";
import { verificarAnimadorBuzosSession } from "@/app/buzos/actions/animadores-auth";
import { obtenerModeloGanador } from "@/lib/buzos/ganador";
import { GUIA_TALLES_SRC, PRECIO_BUZO } from "@/config/buzos-inscripcion";
import AnimadorLoginForm from "@/components/buzos/AnimadorLoginForm";
import InscripcionBuzoForm from "@/components/buzos/InscripcionBuzoForm";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Inscripción Buzos 2027 · CAMREVOC",
  description: "Inscripción a Buzos 2027 (exclusiva para animadores).",
  robots: { index: false, follow: false },
};

export default async function InscripcionBuzosPage() {
  const autorizado = await verificarAnimadorBuzosSession();

  return (
    <div className="min-h-screen bg-slate-50 pb-16 text-slate-900">
      <main className="mx-auto max-w-xl space-y-6 px-4 pt-8 sm:px-6">
        <Link href="/buzos" className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-500 hover:text-slate-900">
          <ChevronLeft className="h-4 w-4" />
          <span>Volver a Buzos</span>
        </Link>

        <header className="space-y-1 text-center">
          <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-purple-100 text-purple-700">
            <Shirt className="h-7 w-7" />
          </div>
          <h1 className="text-xl font-extrabold">Inscripción Buzos 2027</h1>
          <p className="text-xs text-slate-500">Exclusivo para animadores</p>
        </header>

        <div className="rounded-3xl border border-slate-200 bg-white p-6 shadow-sm">
          {autorizado ? <ContenidoAutorizado /> : <AnimadorLoginForm />}
        </div>
      </main>
    </div>
  );
}

async function ContenidoAutorizado() {
  const res = await obtenerModeloGanador();

  return (
    <div className="space-y-6">
      <section className="space-y-3">
        <h2 className="text-sm font-bold">Modelo elegido en la votación</h2>
        {res.ok ? (
          <>
            <div className="grid grid-cols-2 gap-3">
              <figure className="space-y-1">
                <Image
                  src={`/Buzos/Delante/${res.modelo.frente.archivo}`}
                  alt={`Frente: ${res.modelo.frente.nombre}`}
                  width={400}
                  height={400}
                  className="w-full rounded-xl border border-slate-200 object-contain"
                />
                <figcaption className="text-center text-[11px] text-slate-500">Frente · {res.modelo.frente.nombre}</figcaption>
              </figure>
              {res.modelo.atras && (
                <figure className="space-y-1">
                  <Image
                    src={`/Buzos/Atras/${res.modelo.atras.archivo}`}
                    alt={`Espalda: ${res.modelo.atras.nombre}`}
                    width={400}
                    height={400}
                    className="w-full rounded-xl border border-slate-200 object-contain"
                  />
                  <figcaption className="text-center text-[11px] text-slate-500">Espalda · {res.modelo.atras.nombre}</figcaption>
                </figure>
              )}
            </div>
            <ul className="space-y-1 text-xs text-slate-600">
              <li className="flex items-center gap-2">
                <span className="inline-block h-3 w-3 rounded-full border border-slate-300" style={{ backgroundColor: res.modelo.color.hex }} />
                Color: <strong>{res.modelo.color.nombre}</strong>
              </li>
              <li>Logo CRV en manga: <strong>{res.modelo.crvManga ? "Sí" : "No"}</strong></li>
            </ul>
          </>
        ) : (
          <p className="text-xs text-slate-500">{res.error}</p>
        )}
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-bold">Guía de talles</h2>
        {GUIA_TALLES_SRC ? (
          <Image src={GUIA_TALLES_SRC} alt="Guía de talles" width={800} height={600} className="w-full rounded-xl border border-slate-200 object-contain" />
        ) : (
          <p className="text-xs text-slate-500">La guía de talles estará disponible próximamente.</p>
        )}
      </section>

      <section>
        <h2 className="mb-3 text-sm font-bold">Tus datos</h2>
        <InscripcionBuzoForm precio={PRECIO_BUZO} />
      </section>
    </div>
  );
}
