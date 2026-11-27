import type { Actor, CrmUser, PanelConfig } from "@heyo-sh/heyo-crm/types";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import { api, mount } from "./api";

/**
 * What every screen needs: the installation and the caller.
 *
 * Both are answered by two requests made once, at start-up — `GET /panel`
 * and `GET /auth/session` — and held here rather than re-fetched per
 * screen. The configuration cannot change while the tab is open, and the
 * session only changes when this file changes it.
 */

export interface Session {
  actor: Actor | null;
  user: CrmUser | null;
}

interface PanelValue {
  config: PanelConfig;
  session: Session;
  reloadSession: () => Promise<void>;
  /**
   * Asks `GET /panel` again. The one thing that changes the configuration
   * while a tab is open is the schema editor — a model or a field added —
   * and the sidebar, the forms and the tables have to follow at once.
   */
  reloadConfig: () => Promise<void>;
  signOut: () => Promise<void>;
  theme: "light" | "dark";
  toggleTheme: () => void;
  /** `resource:action` against the actor's flattened permissions. */
  can: (permission: string) => boolean;
}

const PanelContext = createContext<PanelValue | null>(null);

const themeKey = "heyo-crm:theme";

export function PanelProvider({
  config: initialConfig,
  initialSession,
  children,
}: {
  config: PanelConfig;
  initialSession: Session;
  children: ReactNode;
}) {
  const [config, setConfig] = useState(initialConfig);
  const [session, setSession] = useState(initialSession);
  const [theme, setTheme] = useState<"light" | "dark">(() => {
    // The shell puts this attribute on `<html>` before CSS loads. Reuse it so
    // React never briefly resolves a different mode after a hard refresh.
    const painted = document.documentElement.getAttribute("data-mode");
    if (painted === "light" || painted === "dark") return painted;
    try {
      const stored = window.localStorage.getItem(themeKey);
      if (stored === "light" || stored === "dark") return stored;
    } catch {
      // Storage can be disabled; the OS preference remains a safe fallback.
    }
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  });

  // heyo-ui resolves both colour modes through `light-dark()`, so the whole
  // panel follows one attribute and no component carries a `dark:` variant.
  useEffect(() => {
    document.documentElement.setAttribute("data-mode", theme);
    document.documentElement.style.colorScheme = theme;
  }, [theme]);

  const reloadSession = useCallback(async () => {
    setSession(await api.get<Session>("/auth/session"));
  }, []);

  const reloadConfig = useCallback(async () => {
    setConfig(await api.get<PanelConfig>("/panel"));
  }, []);

  const value = useMemo<PanelValue>(() => {
    const permissions = session.actor?.permissions ?? [];
    return {
      config,
      session,
      reloadSession,
      reloadConfig,
      signOut: async () => {
        await api.post("/auth/sign-out");
        // A full reload rather than a state change: signing out should leave
        // nothing of the previous user's clients in memory or on screen.
        window.location.href = mount.panelPath;
      },
      theme,
      toggleTheme: () => {
        const next = theme === "dark" ? "light" : "dark";
        try {
          window.localStorage.setItem(themeKey, next);
        } catch {
          // A blocked storage area must not make the visible toggle fail.
        }
        setTheme(next);
      },
      can: (permission: string) => permissions.some((pattern) => grants(pattern, permission)),
    };
  }, [config, session, reloadSession, reloadConfig, theme]);

  return <PanelContext.Provider value={value}>{children}</PanelContext.Provider>;
}

export function usePanel(): PanelValue {
  const value = useContext(PanelContext);
  if (!value) throw new Error("usePanel outside PanelProvider");
  return value;
}

/**
 * `clients:*` against `clients:update`. The same grammar the engine uses,
 * written out here rather than imported: the engine's module is server code
 * and the panel bundle must not reach into it.
 */
function grants(pattern: string, required: string): boolean {
  if (pattern === "*") return true;
  const [patternResource = "*", patternAction = "*"] = pattern.split(":");
  const [resource = "", action = ""] = required.split(":");
  const covers = (left: string, right: string) => left === "*" || left === right;
  return covers(patternResource, resource) && covers(patternAction, action);
}
