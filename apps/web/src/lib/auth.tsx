import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import {
  ApiError,
  applyMe,
  fetchMe,
  getSession,
  login as apiLogin,
  logout as apiLogout,
  register as apiRegister,
  subscribeSession,
  switchOrganization,
} from './api';
import type { Session } from './types';

interface AuthContextValue {
  session: Session | null;
  /** True while a stored session is being revalidated against GET /me. */
  restoring: boolean;
  login: (email: string, password: string) => Promise<void>;
  register: (input: {
    name: string;
    email: string;
    password: string;
    organizationName: string;
  }) => Promise<void>;
  logout: () => Promise<void>;
  switchOrganization: (organizationId: string) => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSessionState] = useState<Session | null>(() => getSession());
  const [restoring, setRestoring] = useState<boolean>(() => getSession() !== null);

  // The API client owns the session (refresh rotation, forced sign-out on a
  // failed refresh); mirror every change into React state.
  useEffect(() => subscribeSession(setSessionState), []);

  // Revalidate a restored session once on load so stale user/organization
  // data is refreshed and a revoked session returns to sign-in. A network
  // failure keeps the stored session — the pages surface their own errors.
  useEffect(() => {
    if (!getSession()) {
      setRestoring(false);
      return;
    }
    let cancelled = false;
    fetchMe()
      .then((me) => {
        if (!cancelled) applyMe(me);
      })
      .catch((cause: unknown) => {
        if (!cancelled && cause instanceof ApiError && cause.status === 401) {
          // The client already cleared the session when refresh failed.
        }
      })
      .finally(() => {
        if (!cancelled) setRestoring(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const value: AuthContextValue = {
    session,
    restoring,
    login: async (email, password) => {
      await apiLogin(email, password);
      // Enrich with the full organization list; failure here is non-fatal
      // because login already returned the active organization.
      try {
        applyMe(await fetchMe());
      } catch {
        /* keep the login session as-is */
      }
    },
    register: async (input) => {
      await apiRegister(input);
      try {
        applyMe(await fetchMe());
      } catch {
        /* keep the register session as-is */
      }
    },
    logout: apiLogout,
    switchOrganization,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used inside <AuthProvider>');
  return context;
}
