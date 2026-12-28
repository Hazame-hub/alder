import { Badge } from "@/components/ui/badge";
import { safeText } from "@/lib/display";
import {
  readableSignedAt,
  shortKey,
  SIGNATURE_LOOK,
  signerLine,
  worthShowing,
  type DocumentSignature,
} from "@/lib/signature";

/**
 * What a document's signature amounted to, where the server said anything.
 * An unsigned document shows nothing: most documents are unsigned, and a badge
 * on every one of them would say only that the world is normal.
 */
export function SignatureBadge({ signature }: { signature?: DocumentSignature }) {
  if (!worthShowing(signature)) return null;
  const look = SIGNATURE_LOOK[signature.status];
  const who = (signature.signers ?? []).map(signerLine).join("; ");
  return (
    <Badge variant={look.variant} title={who ? `${look.title}\n${who}` : look.title}>
      {look.label}
      {who ? ` · ${safeText(who)}` : ""}
    </Badge>
  );
}

/**
 * Each signature on a document, one line apiece: who said they signed, the
 * key that did, when, and how much of that the server checked. For a screen
 * with room to say it rather than a badge's tooltip.
 */
export function SignatureDetails({ signature }: { signature?: DocumentSignature }) {
  if (!worthShowing(signature)) return null;
  const look = SIGNATURE_LOOK[signature.status];
  const signers = signature.signers ?? [];
  return (
    <div className="space-y-1 rounded-md border p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={look.variant}>{look.label}</Badge>
        <span className="text-xs text-muted-foreground">{look.title}</span>
      </div>
      {signature.detail ? <p className="text-xs text-muted-foreground">{safeText(signature.detail)}</p> : null}
      {signers.length > 0 ? (
        <ul className="space-y-1 text-xs">
          {signers.map((s, i) => (
            <li key={`${s.keyId}-${i}`} className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-medium">{safeText(s.signer?.trim() || "No name given")}</span>
              <span className="text-muted-foreground">
                key{" "}
                <code className="font-mono" title={safeText(s.keyId)}>
                  {safeText(shortKey(s.keyId))}
                </code>
              </span>
              {s.signedAt ? <span className="text-muted-foreground">{safeText(readableSignedAt(s.signedAt))}</span> : null}
              <span className={s.trusted && s.metadataSigned !== false ? "text-success-tint-foreground" : "text-warning-tint-foreground"}>
                {!s.trusted
                  ? "not checked: this server does not trust the key"
                  : s.metadataSigned === false
                    ? "checked; the name and time are not signed (an older signature)"
                    : "checked, name and time included"}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
