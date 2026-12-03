/**
 * Resolución endurecida de IP confiable de cliente para Campamentos (Vercel Edge Network).
 *
 * Compartido entre el portal familiar (`familia-pagos.ts`) y las galerías privadas
 * (`galerias-privadas.ts`) para evitar duplicación y garantizar criterios homogéneos:
 * - Nunca confía en cabeceras inyectables por el cliente (`x-forwarded-for`,
 *   `x-client-ip`, `cf-connecting-ip`, `true-client-ip`).
 * - Canonicaliza IPv4, IPv4-mapeada en IPv6 (`::ffff:...`) e IPv6 (RFC 5952) para que
 *   distintas representaciones de la misma IP generen exactamente el mismo bucket.
 * - Detecta contradicciones entre `x-vercel-forwarded-for` y `x-real-ip`.
 */

import { isIP } from "node:net";

export type TrustedIpResolutionReason =
  | "TRUSTED_VERCEL_FORWARDED"
  | "TRUSTED_VERCEL_REAL_IP"
  | "MALFORMED_VERCEL_FORWARDED"
  | "HEADER_CONTRADICTION"
  | "UNTRUSTED_CLIENT_HEADERS_ONLY"
  | "UNVERIFIED_REAL_IP"
  | "NO_IP_HEADERS"
  | "HEADERS_UNAVAILABLE";

export interface TrustedClientIpResolution {
  ip: string | null;
  reason: TrustedIpResolutionReason;
}

export function normalizeAndValidateSingleIp(
  rawCandidate: string | null | undefined,
): string | null {
  if (typeof rawCandidate !== "string") return null;
  let candidate = rawCandidate.trim();
  if (!candidate || candidate.length > 100 || candidate.includes(",") || candidate.includes("%")) {
    return null;
  }

  if (candidate.startsWith("[")) {
    const closeIdx = candidate.indexOf("]");
    if (closeIdx <= 1) return null;
    const rest = candidate.slice(closeIdx + 1);
    if (rest !== "" && !/^:[0-9]{1,5}$/.test(rest)) return null;
    candidate = candidate.slice(1, closeIdx);
  } else if (candidate.includes(".") && candidate.includes(":")) {
    const colonCount = (candidate.match(/:/g) || []).length;
    if (colonCount === 1) {
      const [hostPart, portPart] = candidate.split(":");
      if (!hostPart || !portPart || !/^[0-9]{1,5}$/.test(portPart)) return null;
      candidate = hostPart;
    }
  }

  if (candidate.toLowerCase().startsWith("::ffff:")) {
    const possibleIpv4 = candidate.slice(7);
    if (isIP(possibleIpv4) === 4) {
      try {
        const canonicalMappedV4 = new URL(`http://${possibleIpv4}/`).hostname;
        return isIP(canonicalMappedV4) === 4 ? canonicalMappedV4 : null;
      } catch {
        return null;
      }
    }
  }

  const version = isIP(candidate);
  if (version === 4) {
    try {
      const canonicalV4 = new URL(`http://${candidate}/`).hostname;
      return isIP(canonicalV4) === 4 ? canonicalV4 : null;
    } catch {
      return null;
    }
  }

  if (version === 6) {
    try {
      const host = new URL(`http://[${candidate}]/`).hostname;
      if (!host.startsWith("[") || !host.endsWith("]")) return null;
      const canonicalV6 = host.slice(1, -1).toLowerCase();
      const v4MappedHexMatch = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonicalV6);
      if (v4MappedHexMatch) {
        const hi = parseInt(v4MappedHexMatch[1], 16);
        const lo = parseInt(v4MappedHexMatch[2], 16);
        return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      }
      return isIP(canonicalV6) === 6 ? canonicalV6 : null;
    } catch {
      return null;
    }
  }

  return null;
}

export function resolveTrustedClientIpFromHeaders(
  hdrs: Pick<Headers, "get"> | null | undefined,
  envVercel: string | undefined = process.env.VERCEL,
): TrustedClientIpResolution {
  if (!hdrs) {
    return { ip: null, reason: "HEADERS_UNAVAILABLE" };
  }

  const rawVercelForwarded = hdrs.get("x-vercel-forwarded-for");
  const rawRealIp = hdrs.get("x-real-ip");

  if (rawVercelForwarded !== null && rawVercelForwarded.trim() !== "") {
    const validVercelIp = normalizeAndValidateSingleIp(rawVercelForwarded);
    if (!validVercelIp) {
      return { ip: null, reason: "MALFORMED_VERCEL_FORWARDED" };
    }

    if (rawRealIp !== null && rawRealIp.trim() !== "") {
      const validRealIp = normalizeAndValidateSingleIp(rawRealIp);
      if (!validRealIp || validRealIp !== validVercelIp) {
        return { ip: null, reason: "HEADER_CONTRADICTION" };
      }
    }

    return { ip: validVercelIp, reason: "TRUSTED_VERCEL_FORWARDED" };
  }

  const isVerifiedVercelEdge =
    envVercel === "1" &&
    typeof hdrs.get("x-vercel-id") === "string" &&
    hdrs.get("x-vercel-id")!.trim().length > 0;

  if (rawRealIp !== null && rawRealIp.trim() !== "") {
    if (isVerifiedVercelEdge) {
      const validRealIp = normalizeAndValidateSingleIp(rawRealIp);
      if (validRealIp) {
        return { ip: validRealIp, reason: "TRUSTED_VERCEL_REAL_IP" };
      }
      return { ip: null, reason: "MALFORMED_VERCEL_FORWARDED" };
    }
    return { ip: null, reason: "UNVERIFIED_REAL_IP" };
  }

  const hasUntrustedClientHeaders = Boolean(
    hdrs.get("x-forwarded-for") ||
      hdrs.get("x-client-ip") ||
      hdrs.get("cf-connecting-ip") ||
      hdrs.get("true-client-ip"),
  );

  if (hasUntrustedClientHeaders) {
    return { ip: null, reason: "UNTRUSTED_CLIENT_HEADERS_ONLY" };
  }

  return { ip: null, reason: "NO_IP_HEADERS" };
}
