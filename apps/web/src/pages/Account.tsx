/**
 * The account's own screens: the one-time contact form, "내 정보" (phone and
 * password), finding an account, and the page a reset email links to.
 *
 * There is no SMS verification here — it costs per message — so a phone number
 * is never proof of identity. It only finds which address an account uses;
 * changing a password always needs either the current password or a link sent
 * to that address.
 */
import { useState } from "react";
import { Button, Card, Field, Input } from "@/components/ui";
import { Wordmark } from "../brand";
import { useTransport } from "../TransportContext";
import {
  MAX_NAME_CHARS,
  MIN_PASSWORD_CHARS,
  formatPhone,
  isMobileNumber,
} from "../cloud";
import type { Me } from "../cloud";

const PHONE_HINT = "숫자만 또는 010-1234-5678";
const PHONE_WRONG = "휴대폰 번호를 확인해주세요. (예: 010-1234-5678)";

function message(e: unknown, fallback: string): string {
  return e instanceof Error && e.message ? e.message : fallback;
}

function Alert({ text, ok = false }: { text: string; ok?: boolean }) {
  return (
    <p
      role={ok ? "status" : "alert"}
      className={`py-2 text-sm ${ok ? "text-ok" : "text-live"}`}
    >
      {text}
    </p>
  );
}

/* ---------------------------------------------------------- contact gate */

/**
 * Shown once, instead of the app, to an account with no phone number (or no
 * name — accounts from before signup asked for one). Broadcasts keep running
 * while it is on screen; it only stands in front of the dashboard.
 */
export function ContactGate({
  me,
  onSaved,
  onLogout,
}: {
  me: Me;
  onSaved: (me: Me) => void;
  onLogout: () => void;
}) {
  const t = useTransport();
  const needsName = !me.name?.trim();
  const [name, setName] = useState("");
  const [phone, setPhone] = useState(me.phone ? formatPhone(me.phone) : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (needsName && !name.trim()) return setError("이름을 입력해주세요.");
    if (!isMobileNumber(phone)) return setError(PHONE_WRONG);
    setBusy(true);
    setError(null);
    try {
      onSaved(await t.setContact(phone, needsName ? name.trim() : undefined));
    } catch (err) {
      setError(message(err, "저장하지 못했습니다. 잠시 후 다시 시도해주세요."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-ink-950 p-6">
      <div className="w-full max-w-sm">
        <h1 className="mb-6 text-center text-2xl">
          <Wordmark />
        </h1>
        <Card title="연락처 등록">
          <p className="-mt-1 pb-2 text-sm text-ink-300">
            아이디(이메일) 찾기와 결제 안내를 위해 휴대폰 번호를 한 번만
            등록해주세요. 방송은 그대로 계속됩니다.
          </p>
          <p className="pb-1 text-xs text-ink-500">로그인 계정: {me.email}</p>
          <form onSubmit={submit} noValidate>
            {needsName && (
              <Field label="이름">
                <Input
                  aria-label="이름"
                  autoComplete="name"
                  placeholder="홍길동"
                  maxLength={MAX_NAME_CHARS}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </Field>
            )}
            <Field label="휴대폰 번호" hint={PHONE_HINT}>
              <Input
                type="tel"
                inputMode="numeric"
                aria-label="휴대폰 번호"
                autoComplete="tel"
                placeholder="010-1234-5678"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
              />
            </Field>
            {error && <Alert text={error} />}
            <Button
              type="submit"
              variant="primary"
              className="mt-3 w-full"
              disabled={busy}
            >
              {busy ? "저장 중…" : "저장하고 계속하기"}
            </Button>
          </form>
          <button
            type="button"
            className="mt-4 w-full text-xs text-ink-400 hover:text-ink-100"
            onClick={onLogout}
          >
            로그아웃
          </button>
        </Card>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------- 내 정보 */

export function AccountPanel({
  me,
  onChanged,
}: {
  me: Me;
  onChanged: (me: Me) => void;
}) {
  return (
    <div className="space-y-6">
      <Card title="내 정보">
        <dl className="grid grid-cols-[6rem_1fr] gap-y-2 text-sm">
          <dt className="text-ink-400">아이디</dt>
          <dd className="break-all">{me.email}</dd>
          <dt className="text-ink-400">이름</dt>
          <dd>{me.name?.trim() || "—"}</dd>
          <dt className="text-ink-400">휴대폰</dt>
          <dd>{me.phone ? formatPhone(me.phone) : "—"}</dd>
        </dl>
      </Card>
      <PhoneForm me={me} onChanged={onChanged} />
      <PasswordForm />
    </div>
  );
}

function PhoneForm({ me, onChanged }: { me: Me; onChanged: (me: Me) => void }) {
  const t = useTransport();
  const [phone, setPhone] = useState(formatPhone(me.phone));
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(
    null,
  );

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!isMobileNumber(phone))
      return setResult({ ok: false, text: PHONE_WRONG });
    setBusy(true);
    setResult(null);
    try {
      const next = await t.setContact(phone);
      onChanged(next);
      setPhone(formatPhone(next.phone));
      setResult({ ok: true, text: "휴대폰 번호를 저장했습니다." });
    } catch (err) {
      setResult({ ok: false, text: message(err, "저장하지 못했습니다.") });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="휴대폰 번호 변경">
      <form onSubmit={submit} noValidate className="max-w-sm">
        <Field label="휴대폰 번호" hint={PHONE_HINT}>
          <Input
            type="tel"
            inputMode="numeric"
            aria-label="새 휴대폰 번호"
            autoComplete="tel"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
          />
        </Field>
        {result && <Alert text={result.text} ok={result.ok} />}
        <Button
          type="submit"
          variant="primary"
          className="mt-2"
          disabled={busy}
        >
          {busy ? "저장 중…" : "번호 저장"}
        </Button>
      </form>
    </Card>
  );
}

function PasswordForm() {
  const t = useTransport();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(
    null,
  );

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    const wrong = !current
      ? "현재 비밀번호를 입력해주세요."
      : next.length < MIN_PASSWORD_CHARS
        ? `새 비밀번호는 ${MIN_PASSWORD_CHARS}자 이상이어야 합니다.`
        : next !== confirm
          ? "새 비밀번호가 일치하지 않습니다."
          : null;
    if (wrong) return setResult({ ok: false, text: wrong });
    setBusy(true);
    setResult(null);
    try {
      await t.changePassword(current, next);
      setResult({
        ok: true,
        text: "비밀번호를 바꿨습니다. 다른 기기에서는 다시 로그인해야 합니다.",
      });
    } catch (err) {
      setResult({
        ok: false,
        text: message(err, "비밀번호를 바꾸지 못했습니다."),
      });
    } finally {
      setCurrent("");
      setNext("");
      setConfirm("");
      setBusy(false);
    }
  }

  return (
    <Card title="비밀번호 변경">
      <form onSubmit={submit} noValidate className="max-w-sm">
        <Field label="현재 비밀번호">
          <Input
            type="password"
            aria-label="현재 비밀번호"
            autoComplete="current-password"
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
          />
        </Field>
        <Field label="새 비밀번호" hint={`${MIN_PASSWORD_CHARS}자 이상`}>
          <Input
            type="password"
            aria-label="새 비밀번호"
            autoComplete="new-password"
            value={next}
            onChange={(e) => setNext(e.target.value)}
          />
        </Field>
        <Field label="새 비밀번호 확인">
          <Input
            type="password"
            aria-label="새 비밀번호 확인"
            autoComplete="new-password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
          />
        </Field>
        {result && <Alert text={result.text} ok={result.ok} />}
        <Button
          type="submit"
          variant="primary"
          className="mt-2"
          disabled={busy}
        >
          {busy ? "바꾸는 중…" : "비밀번호 변경"}
        </Button>
      </form>
    </Card>
  );
}

/* ------------------------------------------------ 아이디 / 비밀번호 찾기 */

/** The two recovery forms, inside the sign-in card. */
export function FindAccount({
  which,
  onBack,
}: {
  which: "id" | "password";
  onBack: () => void;
}) {
  return (
    <>
      {which === "id" ? <FindIdForm /> : <ResetRequestForm />}
      <button
        type="button"
        className="mt-4 w-full text-xs text-ink-400 hover:text-ink-100"
        onClick={onBack}
      >
        로그인으로 돌아가기
      </button>
    </>
  );
}

function FindIdForm() {
  const t = useTransport();
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [found, setFound] = useState<string[] | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!name.trim()) return setError("이름을 입력해주세요.");
    if (!isMobileNumber(phone)) return setError(PHONE_WRONG);
    setBusy(true);
    setError(null);
    setFound(null);
    try {
      setFound((await t.findId(name.trim(), phone)).emails);
    } catch (err) {
      setError(message(err, "찾지 못했습니다. 잠시 후 다시 시도해주세요."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate>
      <p className="-mt-1 pb-1 text-sm text-ink-400">
        가입할 때 쓴 이름과 휴대폰 번호를 입력하세요.
      </p>
      <Field label="이름">
        <Input
          aria-label="이름"
          autoComplete="name"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <Field label="휴대폰 번호">
        <Input
          type="tel"
          inputMode="numeric"
          aria-label="휴대폰 번호"
          autoComplete="tel"
          placeholder="010-1234-5678"
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
        />
      </Field>
      {error && <Alert text={error} />}
      {found && found.length > 0 && (
        <div role="status" className="py-2 text-sm">
          <p className="text-ink-300">가입된 아이디(이메일):</p>
          <ul className="mt-1 space-y-0.5 font-mono text-ok">
            {found.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        </div>
      )}
      {found && found.length === 0 && (
        <Alert text="일치하는 계정이 없습니다. 휴대폰 번호를 등록하기 전에 가입한 계정이라면 고객센터(louverabe@gmail.com)로 문의해주세요." />
      )}
      <Button
        type="submit"
        variant="primary"
        className="mt-3 w-full"
        disabled={busy}
      >
        {busy ? "찾는 중…" : "아이디 찾기"}
      </Button>
    </form>
  );
}

function ResetRequestForm() {
  const t = useTransport();
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!email.includes("@"))
      return setError("올바른 이메일 주소를 입력해주세요.");
    setBusy(true);
    setError(null);
    try {
      await t.requestPasswordReset(email.trim());
      setSent(true);
    } catch (err) {
      setError(
        message(err, "메일을 보내지 못했습니다. 잠시 후 다시 시도해주세요."),
      );
    } finally {
      setBusy(false);
    }
  }

  if (sent) {
    return (
      <p role="status" className="py-2 text-sm text-ink-200">
        <span className="font-mono">{email.trim()}</span> 으로 가입된 계정이
        있다면 비밀번호 재설정 링크를 보냈습니다. 메일함(스팸함 포함)을
        확인해주세요. 링크는 30분 동안 쓸 수 있습니다.
      </p>
    );
  }

  return (
    <form onSubmit={submit} noValidate>
      <p className="-mt-1 pb-1 text-sm text-ink-400">
        가입한 이메일로 비밀번호 재설정 링크를 보내드립니다.
      </p>
      <Field label="이메일">
        <Input
          type="email"
          aria-label="이메일"
          autoComplete="email"
          placeholder="name@example.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </Field>
      {error && <Alert text={error} />}
      <Button
        type="submit"
        variant="primary"
        className="mt-3 w-full"
        disabled={busy}
      >
        {busy ? "보내는 중…" : "재설정 링크 받기"}
      </Button>
    </form>
  );
}

/* ------------------------------------------------- /reset-password page */

export const RESET_PATH = "/reset-password";

export function isResetPath(path: string): boolean {
  return (path.replace(/\/+$/, "") || "/") === RESET_PATH;
}

/**
 * Read the token once and take it out of the address bar, so it is not left in
 * the history or sent onward in a Referer.
 */
function takeToken(): string {
  if (typeof window === "undefined") return "";
  const q = new URLSearchParams(window.location.search);
  const token = q.get("token") ?? "";
  if (token) window.history.replaceState({}, "", RESET_PATH);
  return token;
}

export function ResetPasswordPage() {
  const t = useTransport();
  const [token] = useState(takeToken);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (password.length < MIN_PASSWORD_CHARS)
      return setError(`비밀번호는 ${MIN_PASSWORD_CHARS}자 이상이어야 합니다.`);
    if (password !== confirm) return setError("비밀번호가 일치하지 않습니다.");
    setBusy(true);
    setError(null);
    try {
      await t.confirmPasswordReset(token, password);
      setDone(true);
    } catch (err) {
      setError(message(err, "비밀번호를 바꾸지 못했습니다."));
    } finally {
      setPassword("");
      setConfirm("");
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-ink-950 p-6">
      <div className="w-full max-w-sm">
        <h1 className="mb-6 text-center text-2xl">
          <Wordmark />
        </h1>
        <Card title="새 비밀번호 설정">
          {done ? (
            <>
              <Alert
                ok
                text="비밀번호를 바꿨습니다. 새 비밀번호로 로그인해주세요."
              />
              <a href="/" className="mt-3 block">
                <Button variant="primary" className="w-full" type="button">
                  로그인하러 가기
                </Button>
              </a>
            </>
          ) : !token ? (
            <>
              <Alert text="링크가 올바르지 않습니다. 메일의 링크를 다시 눌러주시거나, 로그인 화면에서 비밀번호 찾기를 다시 해주세요." />
              <a href="/" className="text-sm text-ink-300 underline">
                로그인 화면으로
              </a>
            </>
          ) : (
            <form onSubmit={submit} noValidate>
              <Field label="새 비밀번호" hint={`${MIN_PASSWORD_CHARS}자 이상`}>
                <Input
                  type="password"
                  aria-label="새 비밀번호"
                  autoComplete="new-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </Field>
              <Field label="새 비밀번호 확인">
                <Input
                  type="password"
                  aria-label="새 비밀번호 확인"
                  autoComplete="new-password"
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                />
              </Field>
              {error && <Alert text={error} />}
              <Button
                type="submit"
                variant="primary"
                className="mt-3 w-full"
                disabled={busy}
              >
                {busy ? "바꾸는 중…" : "비밀번호 바꾸기"}
              </Button>
            </form>
          )}
        </Card>
      </div>
    </div>
  );
}
