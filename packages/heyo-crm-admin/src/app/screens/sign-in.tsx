import type { PanelConfig, TokenPreview } from "@heyo-sh/heyo-crm/types";
import { Badge, Button, Card, Heading, Input, Text } from "@heyo-sh/heyo-ui";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";

import { BookFigure } from "../art/book-figure";
import { ErrorNote } from "../components/chrome";
import { ApiError, api, mount } from "../lib/api";
import { useAsync } from "../lib/hooks";

/**
 * The screens an anonymous caller sees.
 *
 * Drawn from `GET /panel`, which is public for exactly this reason. The
 * session is a cookie the server sets; nothing is stored by these screens,
 * which is why every one of them ends with a reload rather than with state:
 * a fresh load re-reads the session and the configuration as the new
 * person.
 *
 * Four doors, and the path picks one. `/register` is the first account and
 * exists only while the installation has none — the server says so with
 * `auth.setupRequired`, and the panel follows: an empty installation lands
 * on `/register` whatever was typed, and once an account exists `/register`
 * lands on the sign-in form. `/invite` and `/reset-password` carry a
 * single-use token in the query and ask for a password; everything else is
 * the sign-in form.
 */
export function SignIn({ config }: { config: PanelConfig }) {
  const route = anonymousRoute();

  // The server decides whether the first account is still to be created;
  // the panel only moves the address bar to match.
  useEffect(() => {
    if (config.auth.setupRequired && route.kind !== "register") {
      window.history.replaceState({}, "", `${mount.panelPath}/register`);
    } else if (!config.auth.setupRequired && route.kind === "register") {
      window.history.replaceState({}, "", mount.panelPath);
    }
  }, [config.auth.setupRequired, route.kind]);

  if (config.auth.setupRequired) return <ClaimFirstAccount config={config} />;
  if (route.kind === "token") {
    return <AcceptLink config={config} token={route.token} kind={route.link} />;
  }
  return <SignInForm config={config} />;
}

type AnonymousRoute =
  | { kind: "register" }
  | { kind: "token"; link: "invite" | "reset"; token: string }
  | { kind: "sign-in" };

/**
 * Whether the address is a link somebody was handed.
 *
 * `main.tsx` asks before it decides between the panel and these screens:
 * an administrator who opens an invitation while signed in is still
 * opening an invitation, and should see it rather than a 404 inside their
 * own panel. Accepting it signs them in as the invitee, which is what the
 * link says it does.
 */
export function isLinkPath(): boolean {
  return anonymousRoute().kind === "token";
}

function anonymousRoute(): AnonymousRoute {
  const pathname = window.location.pathname;
  const relative = pathname.startsWith(mount.panelPath)
    ? pathname.slice(mount.panelPath.length)
    : pathname;
  const token = new URLSearchParams(window.location.search).get("token") ?? "";
  if (relative === "/register") return { kind: "register" };
  if (relative === "/invite" && token) return { kind: "token", link: "invite", token };
  if (relative === "/reset-password" && token) return { kind: "token", link: "reset", token };
  return { kind: "sign-in" };
}

function Frame({
  title,
  description,
  children,
}: {
  title: string;
  description: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="heyo-auth-layout">
      <main className="heyo-auth-form" aria-labelledby="heyo-auth-title">
        <Card variant="raised" className="w-full max-w-sm p-6">
          <Heading id="heyo-auth-title" level={1} className="text-lg">
            {title}
          </Heading>
          <Text size="sm" tone="subtle" className="mt-0.5 mb-5">
            {description}
          </Text>
          {children}
        </Card>
      </main>
      <aside className="heyo-auth-art">
        <BookFigure className="heyo-auth-figure" />
      </aside>
    </div>
  );
}

function SignInForm({ config }: { config: PanelConfig }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post("/auth/sign-in", { body: { email, password } });
      window.location.href = mount.panelPath;
    } catch (cause) {
      setError(cause);
      setBusy(false);
    }
  };

  return (
    <Frame
      title={config.title}
      description="Sign in with the email and password you were invited with."
    >
      <form onSubmit={submit} className="space-y-3">
        <Input
          label="Email"
          type="email"
          autoFocus
          required
          autoComplete="username"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
        <Input
          label="Password"
          type="password"
          required
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
        <ErrorNote error={error} />
        <Button type="submit" variant="primary" className="w-full" loading={busy}>
          Sign in
        </Button>
        <Text size="xs" tone="subtle" className="pt-1">
          Forgot your password? Ask an administrator for a reset link.
        </Text>
      </form>
    </Frame>
  );
}

/**
 * Two passwords that have to match, checked **on submit, not on every
 * keystroke**: a form that turns red while you are still typing the second
 * password is telling you you got it wrong before you have finished getting
 * it right. Shared by every screen that sets a password.
 */
function usePasswordPair() {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const mismatch = submitted && confirm !== password;
  return {
    password,
    confirm,
    mismatch,
    fields: (
      <>
        <Input
          label="Password"
          type="password"
          required
          autoComplete="new-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
        <Input
          label="Repeat password"
          type="password"
          required
          autoComplete="new-password"
          value={confirm}
          {...(mismatch ? { error: "The two passwords are not the same." } : {})}
          onChange={(event) => setConfirm(event.target.value)}
        />
      </>
    ),
    /** True when the pair may be sent. Marks the form as submitted. */
    check(): boolean {
      setSubmitted(true);
      return password === confirm;
    },
  };
}

/**
 * The first account, which is the administrator.
 *
 * There is exactly one state in which this is drawn — `users` is empty —
 * and submitting it ends that state for good, which is why it is not a
 * registration form in any ordinary sense: the second person to load this
 * page gets the sign-in screen, and the second person to submit it gets a
 * 409. Everything after this is invitations, which require a session.
 */
function ClaimFirstAccount({ config }: { config: PanelConfig }) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const pair = usePasswordPair();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!pair.check()) return;
    setBusy(true);
    setError(null);
    try {
      await api.post("/auth/setup", {
        body: {
          email,
          password: pair.password,
          ...(name.trim() === "" ? {} : { name: name.trim() }),
        },
      });
      window.location.href = mount.panelPath;
    } catch (cause) {
      // Somebody claimed it between this page loading and this click. The
      // honest next screen is the sign-in form, which a reload produces,
      // because `GET /panel` now answers `setupRequired: false`.
      if (cause instanceof ApiError && cause.status === 409) {
        window.location.href = mount.panelPath;
        return;
      }
      setError(cause);
      setBusy(false);
    }
  };

  return (
    <Frame
      title={config.title}
      description="Nobody has claimed this CRM yet. The account you create here is the administrator, and this form closes behind it."
    >
      <form onSubmit={submit} className="space-y-3">
        <Input
          label="Email"
          type="email"
          autoFocus
          required
          autoComplete="username"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
        <Input
          label="Name"
          optional
          autoComplete="name"
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        {pair.fields}
        <ErrorNote error={error} />
        <Button type="submit" variant="primary" className="w-full" loading={busy}>
          Create the administrator
        </Button>
      </form>
    </Frame>
  );
}

/**
 * An invitation or a reset link: the token in the query, a password to set.
 *
 * The screen first asks the server what the link is — whose account, which
 * role, which kind — so the person sees "you are joining as anna@… (sales)"
 * before typing anything, and a dead link is one sentence rather than a
 * form that fails on submit. The email and the role are not inputs: the
 * administrator set them, and the server ignores anything else.
 */
function AcceptLink({
  config,
  token,
  kind,
}: {
  config: PanelConfig;
  token: string;
  kind: "invite" | "reset";
}) {
  const preview = useAsync(
    (signal) => api.post<TokenPreview>("/auth/tokens/inspect", { body: { token }, signal }),
    [token],
  );
  const [name, setName] = useState("");
  const pair = usePasswordPair();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const invite = kind === "invite";
  const title = invite ? "Join the team" : "Choose a new password";

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!pair.check()) return;
    setBusy(true);
    setError(null);
    try {
      await api.post(invite ? "/auth/invite/accept" : "/auth/password/reset", {
        body: {
          token,
          password: pair.password,
          ...(invite && name.trim() !== "" ? { name: name.trim() } : {}),
        },
      });
      window.location.href = mount.panelPath;
    } catch (cause) {
      setError(cause);
      setBusy(false);
    }
  };

  if (preview.loading && !preview.data) {
    return (
      <Frame title={config.title} description={title}>
        {null}
      </Frame>
    );
  }

  if (!preview.data) {
    return (
      <Frame
        title={config.title}
        description={invite ? "This invitation cannot be used." : "This reset link cannot be used."}
      >
        <ErrorNote error={preview.error} />
        <Text size="sm" tone="subtle" className="mt-3">
          Links work once and expire. Ask an administrator for a new one.
        </Text>
        <Button
          variant="outline"
          className="mt-4 w-full"
          onClick={() => {
            window.location.href = mount.panelPath;
          }}
        >
          Go to sign-in
        </Button>
      </Frame>
    );
  }

  const who = preview.data;
  return (
    <Frame
      title={config.title}
      description={
        <>
          {invite ? "You were invited to " : "A new password for "}
          <span className="text-heyo-strong">{who.email}</span>{" "}
          <Badge size="sm" variant="outline">
            {who.role}
          </Badge>
          {invite ? ". Choose a password to finish." : "."}
        </>
      }
    >
      <form onSubmit={submit} className="space-y-3">
        {invite ? (
          <Input
            label="Name"
            optional
            autoFocus
            autoComplete="name"
            value={name}
            placeholder={who.name ?? ""}
            onChange={(event) => setName(event.target.value)}
          />
        ) : null}
        {pair.fields}
        <ErrorNote error={error} />
        <Button type="submit" variant="primary" className="w-full" loading={busy}>
          {invite ? "Join" : "Set password"}
        </Button>
      </form>
    </Frame>
  );
}
