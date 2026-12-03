import type { Metadata } from "next";
import { obtenerGaleriaPrivadaAutorizada } from "@/app/campamento/actions/galerias-privadas";
import GaleriaLoginForm from "@/components/campamento/galeria/GaleriaLoginForm";
import GaleriaViewer from "@/components/campamento/galeria/GaleriaViewer";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Galería Privada de Comprobantes · CamReVoc",
  robots: { index: false, follow: false },
};

interface Props {
  params: Promise<{ slug: string }>;
}

export default async function GaleriaPrivadaPage({ params }: Props) {
  const { slug } = await params;
  const res = await obtenerGaleriaPrivadaAutorizada(slug);

  if (!res.authorized) {
    return <GaleriaLoginForm slug={slug} />;
  }

  return <GaleriaViewer galeria={res.galeria} />;
}
