import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Wand2 } from "lucide-react";
import { api, unwrap, type ChangeRequest, type EntryView, type SessionInfo } from "@/lib/api";
import type { components } from "@/lib/api.gen";
import { parentOf, rdnOf } from "@/lib/values";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ChangeDialog } from "@/components/change-dialog";
import { safeText } from "@/lib/display";
import { copiedAttributes } from "@/lib/copy";
import { CopyButton } from "@/components/ldif-block";
import {
  DEFAULT_LENGTH,
  MAX_LENGTH,
  MIN_LENGTH,
  clampLength,
  generatePassword,
  policyMinimumLength,
} from "@/lib/password";

/**
 * SetPasswordDialog changes an entry's password.
 *
 * The password goes to /changes/apply and nowhere else. The preview shows a
 * notice rather than LDIF, because the server performs an RFC 3062 extended
 * operation, not a modification — rendering "replace: userPassword" would
 * describe an operation that does not happen, and the point of the preview is
 * that it describes the one that does.
 */
export function SetPasswordDialog({
  dn,
  open,
  onOpenChange,
}: {
  dn: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [change, setChange] = useState<ChangeRequest | null>(null);
  // The generated password, shown once so it can be copied. Held in this
  // component's state and nowhere else: not logged, not in a URL, not in
  // sessionStorage, and gone when the dialog closes.
  const [generated, setGenerated] = useState("");
  const [length, setLength] = useState(DEFAULT_LENGTH);

  // The policy in force, for its minimum length. The same query the Policy
  // dialog and the Unlock button use, so it is usually already in hand.
  const policy = useQuery<components["schemas"]["PolicyReport"]>({
    queryKey: ["policy", dn],
    enabled: open,
    retry: false,
    queryFn: async () => unwrap(await api.GET("/policy", { params: { query: { dn } } })),
  });
  const minimum = policyMinimumLength(policy.data?.policy?.settings);
  const plaintext = useQueryClient().getQueryData<SessionInfo>(["session"])?.tls === "plaintext";

  useEffect(() => {
    if (open) {
      setPassword("");
      setConfirm("");
      setGenerated("");
    }
  }, [open]);

  const mismatch = confirm !== "" && password !== confirm;
  const tooShort = minimum > 0 && password !== "" && password.length < minimum;
  const ready = password !== "" && password === confirm;

  const clear = () => {
    setPassword("");
    setConfirm("");
    setGenerated("");
  };

  const generate = () => {
    const value = generatePassword(clampLength(length, minimum));
    setPassword(value);
    setConfirm(value);
    setGenerated(value);
  };

  return (
    <>
      <Dialog
        open={open && change === null}
        onOpenChange={(o) => {
          if (!o) clear();
          onOpenChange(o);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Set password</DialogTitle>
            <DialogDescription className="font-dn">{safeText(dn)}</DialogDescription>
          </DialogHeader>

          <DialogBody className="space-y-4">
            <div className="flex flex-wrap items-end gap-2 rounded-md border border-border p-3">
              <div className="space-y-1.5">
                <Label htmlFor="generate-length">Length</Label>
                <Input
                  id="generate-length"
                  // Text, not type=number, like every other number here: a
                  // wheel over a number input changes it while the page scrolls.
                  inputMode="numeric"
                  pattern="[0-9]*"
                  className="w-20"
                  aria-describedby="generate-length-range"
                  value={length}
                  onChange={(e) => setLength(Number(e.target.value.replace(/\D/g, "")))}
                  onBlur={() => setLength(clampLength(length, minimum))}
                />
              </div>
              <Button type="button" variant="outline" size="sm" onClick={generate}>
                <Wand2 />
                Generate
              </Button>
              <p className="min-w-0 flex-1 basis-48 text-xs text-muted-foreground">
                {minimum > 0
                  ? `Letters, digits and symbols. The policy in force asks for at least ${minimum} characters.`
                  : "Letters, digits and symbols, from the browser's cryptographic random source."}
              </p>
            </div>
            {generated !== "" && generated === password ? (
              <div
                className="space-y-1.5 rounded-md border border-warning/40 bg-warning/10 p-3"
                data-testid="generated-password"
              >
                <div className="flex items-center gap-2">
                  <code className="min-w-0 flex-1 select-all break-all font-mono text-sm">{generated}</code>
                  <CopyButton text={generated} ariaLabel="Copy the generated password" />
                </div>
                <p className="text-xs text-warning-tint-foreground">
                  Shown once. Copy it now: Alder does not keep it, and it is gone when this dialog closes.
                </p>
              </div>
            ) : null}
            <div className="space-y-1.5">
              <Label htmlFor="new-password">New password</Label>
              <Input
                id="new-password"
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              {tooShort ? (
                <p className="text-xs text-warning-tint-foreground">
                  Shorter than the {minimum} characters the policy in force asks for; the server may refuse it.
                </p>
              ) : null}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="confirm-password">Confirm</Label>
              <Input
                id="confirm-password"
                type="password"
                autoComplete="new-password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
              />
              {mismatch ? (
                <p className="text-xs text-destructive">These do not match.</p>
              ) : null}
            </div>
            <span id="generate-length-range" className="sr-only">
              {Math.max(MIN_LENGTH, minimum)} to {MAX_LENGTH} characters
            </span>
            {plaintext ? (
              <p className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-tint-foreground">
                This session is not encrypted. Many servers, 389 DS among them, refuse a password
                change over plaintext (Confidentiality Required, code 13); connect with LDAPS or
                StartTLS to set one.
              </p>
            ) : null}
            <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              Alder asks the directory to set the password rather than writing a
              hash itself, so the server chooses the scheme and applies its own
              password policy. That also means this change has no LDIF: the next
              screen shows the equivalent ldappasswd command instead.
            </p>
          </DialogBody>

          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                clear();
                onOpenChange(false);
              }}
            >
              Cancel
            </Button>
            <Button
              disabled={!ready}
              onClick={() =>
                setChange({ dn, type: "setpassword", newPassword: password })
              }
            >
              Review the change
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ChangeDialog
        change={change}
        open={change !== null}
        title="Set this password"
        onOpenChange={(o) => {
          if (!o) {
            setChange(null);
            clear();
            onOpenChange(false);
          }
        }}
      />
    </>
  );
}

/**
 * CopyEntryDialog creates a new entry from an existing one.
 *
 * Which attributes travel is `copiedAttributes` in lib/copy, tested there.
 *
 * Anything the directory owns is left behind — operational attributes, and
 * anything NO-USER-MODIFICATION — because those describe the original, not the
 * copy. Operational stays excluded here even though the editor now offers the
 * settable ones: a lock, a failure count and a password-expiry time are facts
 * about the account that was, and carrying them onto a new account would
 * create it already locked. Sensitive attributes cannot be copied at all:
 * their values were never sent to the browser, which is the point. The dialog
 * says so rather than silently producing an account with no password.
 *
 * And nothing Alder declines to write: copying an entry is a write like any
 * other, and an access rule copied onto a new entry is an access rule Alder
 * wrote.
 */
export function CopyEntryDialog({
  entry,
  open,
  onOpenChange,
  onCreated,
}: {
  entry: EntryView;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (dn: string) => void;
}) {
  const [newRdn, setNewRdn] = useState("");
  const [parent, setParent] = useState("");
  const [change, setChange] = useState<ChangeRequest | null>(null);

  useEffect(() => {
    if (open) {
      setNewRdn("");
      setParent(parentOf(entry.dn));
    }
  }, [open, entry.dn]);

  const withheld = entry.attributes.filter((a) => a.withheld);

  const build = (): ChangeRequest | null => {
    if (!newRdn.includes("=") || !parent) return null;
    const [rdnAttrRaw, ...rest] = newRdn.split("=");
    const rdnAttr = (rdnAttrRaw ?? "").trim();
    const rdnValue = rest.join("=");
    if (!rdnAttr || !rdnValue) return null;

    return {
      dn: `${newRdn},${parent}`,
      type: "add",
      attributes: copiedAttributes(entry.attributes, rdnAttr, rdnValue),
    };
  };

  const candidate = build();

  return (
    <>
      <Dialog open={open && change === null} onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Copy this entry</DialogTitle>
            <DialogDescription className="font-dn">{safeText(entry.dn)}</DialogDescription>
          </DialogHeader>

          <DialogBody className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="copy-rdn">New RDN</Label>
              <Input
                id="copy-rdn"
                value={newRdn}
                autoFocus
                className="font-dn"
                placeholder={rdnOf(entry.dn)}
                onChange={(e) => setNewRdn(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="copy-parent">Parent</Label>
              <Input
                id="copy-parent"
                value={parent}
                className="font-dn"
                onChange={(e) => setParent(e.target.value)}
              />
            </div>
            {newRdn.includes("=") ? (
              <p className="font-dn text-xs text-muted-foreground">
                {safeText(`${newRdn},${parent}`)}
              </p>
            ) : null}
            {withheld.length ? (
              <p className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-tint-foreground">
                Not copied, because their values were never sent to this browser:{" "}
                <span className="font-mono">
                  {withheld.map((a) => a.name).join(", ")}
                </span>
                . Set a password on the copy afterwards.
              </p>
            ) : null}
          </DialogBody>

          <DialogFooter>
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button disabled={!candidate} onClick={() => setChange(candidate)}>
              Review the change
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ChangeDialog
        change={change}
        open={change !== null}
        title="Create this copy"
        onOpenChange={(o) => {
          if (!o) {
            setChange(null);
            onOpenChange(false);
          }
        }}
        // A copy is an add, so the server may store it under a name of its own.
        onApplied={(result) => onCreated(result.storedDn ?? result.dn)}
      />
    </>
  );
}
