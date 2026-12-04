import { NextResponse } from "next/server";
import { listAcciones, setEstadoAccion } from "@/lib/asistido/store";

/**
 * PUENTE con la app compañera de Android (WebView).
 *
 * La app «Orquestador Puente» corre en el mismo teléfono, con la
 * sesión de Facebook dentro de su WebView. Por acá:
 *  - GET: le entrega la próxima acción pendiente con destino.
 *  - POST: recibe el resultado de la ejecución; solo marca la acción
 *    como hecha si el comentario quedó verificado en el post (ok).
 *    Si falló, la acción queda pendiente para poder reintentar.
 */

export async function GET() {
  const accion =
    listAcciones().find((a) => a.estado === "pendiente" && a.destinoUrl) ??
    null;
  return NextResponse.json({ accion });
}

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const id = typeof body?.id === "string" ? body.id : "";
    const ok = body?.ok === true;
    const detalle = typeof body?.detalle === "string" ? body.detalle : "";
    if (!id) {
      return NextResponse.json({ error: "Falta el id." }, { status: 400 });
    }
    if (ok) {
      setEstadoAccion(id, "hecha");
    }
    return NextResponse.json({ registrado: true, id, ok, detalle });
  } catch {
    return NextResponse.json(
      { error: "No se pudo registrar el resultado." },
      { status: 400 }
    );
  }
}
