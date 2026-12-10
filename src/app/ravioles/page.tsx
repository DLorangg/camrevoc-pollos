import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";
import { Calendar, Clock, Lock, Package, ShieldCheck } from "lucide-react";
import {
  CIERRE_PEDIDOS_RAVIOLES_LABEL,
  CREDITO_CAJA_RAVIOLES,
  ENTREGA_RAVIOLES_LABEL,
  PRECIO_CAJA_RAVIOLES,
  PRODUCTO_RAVIOLES,
  estaCerradaVentaRavioles,
  formatPrecioRavioles,
} from "@/config/ravioles";
import RaviolesOrderForm from "@/components/ravioles/RaviolesOrderForm";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Venta de Ravioles · La Superiora | CamReVoc",
  description:
    "Registro de pedidos de ravioles La Superiora para animadores de CamReVoc (Casa Salesiana Don Bosco Neuquén).",
};

export default function RaviolesPage() {
  const ventaCerrada = estaCerradaVentaRavioles();

  return (
    <main className="min-h-screen bg-gradient-to-b from-amber-50/70 via-white to-slate-50 px-4 py-8 sm:py-10">
      <div className="mx-auto max-w-2xl space-y-6">
        {/* Encabezado institucional */}
        <header className="flex flex-col items-center text-center">
          <div className="mb-3 flex items-center gap-3">
            <Image
              src="/logo.png"
              alt="CamReVoc"
              width={48}
              height={48}
              className="h-12 w-12 rounded-xl object-contain shadow-sm"
            />
            <Image
              src="/salesianos.png"
              alt="Casa Salesiana Don Bosco Neuquén"
              width={44}
              height={44}
              className="h-11 w-11 rounded-xl object-contain"
            />
          </div>
          <p className="text-xs font-semibold uppercase tracking-wider text-amber-700">
            Casa Salesiana Don Bosco · Neuquén · CamReVoc
          </p>
          <h1 className="mt-1 text-2xl font-extrabold tracking-tight text-slate-900 sm:text-3xl">
            Venta de Ravioles · {PRODUCTO_RAVIOLES.marca}
          </h1>
          <p className="mt-1.5 max-w-lg text-sm text-slate-600">
            Registrá tu pedido, adjuntá el comprobante de transferencia y acumulá saldo a favor
            cuando administración apruebe tu pago.
          </p>
        </header>

        {/* Tarjeta de condiciones comerciales */}
        <section className="rounded-2xl border border-amber-200/80 bg-white p-4 shadow-sm sm:p-5">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-xl bg-amber-50/80 p-3">
              <p className="text-[11px] font-medium uppercase tracking-wide text-amber-800">
                Precio por caja
              </p>
              <p className="mt-0.5 text-lg font-extrabold text-slate-900">
                {formatPrecioRavioles(PRECIO_CAJA_RAVIOLES)}
              </p>
            </div>
            <div className="rounded-xl bg-emerald-50/80 p-3">
              <p className="text-[11px] font-medium uppercase tracking-wide text-emerald-800">
                Crédito a favor
              </p>
              <p className="mt-0.5 text-lg font-extrabold text-emerald-700">
                {formatPrecioRavioles(CREDITO_CAJA_RAVIOLES)}
                <span className="text-xs font-semibold"> / caja</span>
              </p>
            </div>
            <div className="rounded-xl bg-slate-50 p-3">
              <p className="flex items-center gap-1 text-[11px] font-medium uppercase tracking-wide text-slate-600">
                <Clock className="h-3.5 w-3.5 text-amber-600" />
                Cierre pedidos
              </p>
              <p className="mt-0.5 text-base font-bold text-slate-900">
                {CIERRE_PEDIDOS_RAVIOLES_LABEL}
              </p>
            </div>
            <div className="rounded-xl bg-slate-50 p-3">
              <p className="flex items-center gap-1 text-[11px] font-medium uppercase tracking-wide text-slate-600">
                <Calendar className="h-3.5 w-3.5 text-emerald-600" />
                Entrega
              </p>
              <p className="mt-0.5 text-base font-bold text-slate-900">
                {ENTREGA_RAVIOLES_LABEL}
              </p>
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-slate-100 pt-3 text-xs text-slate-600">
            <span className="inline-flex items-center gap-1.5">
              <Package className="h-3.5 w-3.5 text-amber-600" />
              <strong>{PRODUCTO_RAVIOLES.marca}:</strong> Pollo y Verdura ({PRODUCTO_RAVIOLES.presentacion}).
            </span>
            <span className="inline-flex items-center gap-1.5">
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
              El crédito se acredita una sola vez cuando administración aprueba el pago.
            </span>
          </div>
        </section>

        {/* Formulario o cartel de cierre */}
        {ventaCerrada ? (
          <section className="rounded-2xl border border-slate-200 bg-white p-6 text-center shadow-sm">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-amber-100 text-amber-700">
              <Clock className="h-6 w-6" />
            </div>
            <h2 className="mt-3 text-lg font-bold text-slate-900">
              Recepción de pedidos cerrada
            </h2>
            <p className="mt-1 text-sm text-slate-600">
              El plazo para cargar pedidos cerró el <strong>{CIERRE_PEDIDOS_RAVIOLES_LABEL}</strong>.
              La entrega y retiro de cajas se realizará el{" "}
              <strong>{ENTREGA_RAVIOLES_LABEL}</strong>.
            </p>
          </section>
        ) : (
          <RaviolesOrderForm />
        )}

        {/* Pie discreto con acceso administrativo */}
        <footer className="flex flex-wrap items-center justify-between gap-2 pt-2 text-xs text-slate-400">
          <Link href="/" className="hover:text-slate-600 transition-colors">
            ← Volver a inicio CamReVoc
          </Link>
          <Link
            href="/ravioles/admin"
            className="inline-flex items-center gap-1 hover:text-amber-700 transition-colors"
          >
            <Lock className="h-3 w-3" />
            Panel de Administración Ravioles
          </Link>
        </footer>
      </div>
    </main>
  );
}
