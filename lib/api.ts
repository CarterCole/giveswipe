import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import type { AppConfig, Charity, CharityTotal, Summary, Topup } from '@/types';

// iOS simulator and web reach the dev server on localhost. On an Android
// emulator use http://10.0.2.2:8787; on a phone use your computer's LAN IP.
export const API_URL = (process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:8787').replace(/\/$/, '');

const TOKEN_KEY = 'giveswipe.token';

const storage = {
    async get(key: string): Promise<string | null> {
        if (Platform.OS === 'web') {
            try {
                return globalThis.localStorage?.getItem(key) ?? null;
            } catch {
                return null;
            }
        }
        return SecureStore.getItemAsync(key);
    },
    async set(key: string, value: string) {
        if (Platform.OS === 'web') {
            try {
                globalThis.localStorage?.setItem(key, value);
            } catch {}
            return;
        }
        await SecureStore.setItemAsync(key, value);
    },
};

export class ApiError extends Error {
    status: number;
    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

async function request<T>(method: string, path: string, token?: string | null, body?: unknown): Promise<T> {
    const res = await fetch(`${API_URL}${path}`, {
        method,
        headers: {
            'content-type': 'application/json',
            ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, data.error ?? `HTTP ${res.status}`);
    return data as T;
}

/** Load the saved donor token, or create an anonymous donor account. */
export async function ensureToken(): Promise<string> {
    const saved = await storage.get(TOKEN_KEY);
    if (saved) {
        try {
            await request('GET', '/api/me', saved);
            return saved;
        } catch (e) {
            if (!(e instanceof ApiError && e.status === 401)) throw e;
        }
    }
    const { token } = await request<{ token: string }>('POST', '/api/users');
    await storage.set(TOKEN_KEY, token);
    return token;
}

export type DonationResult = { id: string; status: 'accepted' | 'duplicate' | 'rejected'; reason?: string };

export const api = {
    health: () => request<{ ok: boolean; rail: string }>('GET', '/api/health'),
    config: () => request<AppConfig>('GET', '/api/config'),
    charities: () => request<{ charities: Charity[] }>('GET', '/api/charities').then((r) => r.charities),
    me: (token: string) => request<Summary>('GET', '/api/me', token),
    donate: (token: string, donations: { id: string; charityId: string; cents: number }[]) =>
        request<{ results: DonationResult[]; balanceCents: number }>('POST', '/api/donations', token, { donations }),
    history: (token: string) =>
        request<{ charities: CharityTotal[] }>('GET', '/api/donations', token).then((r) => r.charities),
    createTopup: (token: string, cents: number) => request<Topup>('POST', '/api/topups', token, { cents }),
    checkTopup: (token: string, id: string) => request<Topup>('GET', `/api/topups/${id}`, token),
    /** Hand a Cashu token to the platform; it is redeemed at the mint and credited. */
    redeemEcash: (token: string, ecash: string) =>
        request<Topup & { feeSats: number }>('POST', '/api/topups/ecash', token, { token: ecash }),
    devPayTopup: (id: string) => request('POST', `/api/dev/topups/${id}/pay`),
};

export const formatCents = (cents: number) =>
    cents < 100 ? `${cents}¢` : `$${(cents / 100).toFixed(2)}`;
