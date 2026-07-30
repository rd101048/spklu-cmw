import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, tokenStore } from './api';
import { clientSocket } from './ws';
import type { User, LoginResult } from './types';

interface AuthState {
  user: User | null;
  loading: boolean;
  login: (identifier: string, password: string) => Promise<LoginResult>;
  register: (data: { name: string; email: string; phone?: string; password: string }) => Promise<User>;
  verifyMfa: (challengeId: string, code: string, rememberDevice: boolean) => Promise<User>;
  resendMfa: (challengeId: string) => Promise<{ challengeId: string; expiresInSeconds: number }>;
  logout: () => void;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthState>(null!);
export const useAuth = () => useContext(AuthContext);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = async () => {
    if (!tokenStore.get()) { setUser(null); return; }
    try {
      const me = await api.get<User & { full_name: string; mfa_enabled: boolean }>('/user/me');
      setUser({ ...me, fullName: me.full_name, mfaEnabled: Boolean(me.mfa_enabled) });
    } catch {
      tokenStore.clear();
      setUser(null);
    }
  };

  useEffect(() => {
    refresh().finally(() => setLoading(false));
  }, []);

  const applySession = (res: { token: string; user: User }) => {
    tokenStore.set(res.token);
    clientSocket.reset();
    setUser(res.user);
    return res.user;
  };

  const login = async (identifier: string, password: string): Promise<LoginResult> => {
    const res = await api.post<
      { token: string; user: User }
      | { mfaRequired: true; challengeId: string; expiresInSeconds: number }
      | { mfaSetupRequired: true; challengeId: string; expiresInSeconds: number }
    >('/auth/login', { identifier, password });
    if ('mfaRequired' in res) return { status: 'mfaRequired', challengeId: res.challengeId, expiresInSeconds: res.expiresInSeconds };
    if ('mfaSetupRequired' in res) return { status: 'mfaSetupRequired', challengeId: res.challengeId, expiresInSeconds: res.expiresInSeconds };
    return { status: 'ok', user: applySession(res) };
  };

  const verifyMfa = async (challengeId: string, code: string, rememberDevice: boolean) => {
    const res = await api.post<{ token: string; user: User }>('/auth/mfa/verify', { challengeId, code, rememberDevice });
    return applySession(res);
  };

  const resendMfa = (challengeId: string) =>
    api.post<{ challengeId: string; expiresInSeconds: number }>('/auth/mfa/resend', { challengeId });

  const register = async (data: { name: string; email: string; phone?: string; password: string }) => {
    const res = await api.post<{ token: string; user: User }>('/auth/register', data);
    return applySession(res);
  };

  const logout = () => {
    tokenStore.clear();
    clientSocket.reset();
    setUser(null);
  };

  return (
    <AuthContext.Provider value={{ user, loading, login, register, verifyMfa, resendMfa, logout, refresh }}>
      {children}
    </AuthContext.Provider>
  );
}
