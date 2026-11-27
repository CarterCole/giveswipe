// Client side of micro-giving: each right-swipe is queued locally and the
// queue is flushed to the server in small batches. Every swipe carries its own
// id, so a batch that is retried after a network error is never charged twice.
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import type { AppConfig, Charity, Summary } from '@/types';
import { api, ensureToken } from './api';

const FLUSH_EVERY_MS = 4000;
const FLUSH_AT = 20;

type Queued = { id: string; charityId: string; cents: number };

type Giving = {
    ready: boolean;
    error: string | null;
    token: string | null;
    charities: Charity[];
    summary: Summary | null;
    /** What the server is set up to do: rail, limits, whether it is a demo. */
    config: AppConfig | null;
    /** Server balance minus swipes still waiting to be sent. */
    availableCents: number;
    donationCents: number;
    notice: string | null;
    give: (charity: Charity) => boolean;
    flush: () => Promise<void>;
    refresh: () => Promise<void>;
    clearNotice: () => void;
};

const Ctx = createContext<Giving | null>(null);

const swipeId = () => `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;

export function GivingProvider({ children }: { children: React.ReactNode }) {
    const [token, setToken] = useState<string | null>(null);
    const [charities, setCharities] = useState<Charity[]>([]);
    const [summary, setSummary] = useState<Summary | null>(null);
    const [config, setConfig] = useState<AppConfig | null>(null);
    const [queued, setQueued] = useState<Queued[]>([]);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const queueRef = useRef<Queued[]>([]);
    const sending = useRef(false);
    // Counts the batches the server has taken, so a balance that was read
    // before one of them is not shown after it.
    const flushed = useRef(0);

    const refresh = useCallback(async () => {
        try {
            const t = token ?? (await ensureToken());
            if (!token) setToken(t);
            let seen = flushed.current;
            const [list, first, cfg] = await Promise.all([api.charities(), api.me(t), api.config().catch(() => null)]);
            // Swipes sent while this was on its way made that balance out of date:
            // showing it would hand the donor their nickels back. Read it again.
            // If that re-read fails, keep the balance we have: the list and config still count.
            let me: Summary | null = first;
            while (flushed.current !== seen) {
                seen = flushed.current;
                me = await api.me(t).catch(() => null);
                if (!me) break;
            }
            setCharities(list);
            if (me) setSummary(me);
            if (cfg) setConfig(cfg);
            setError(null);
        } catch (e) {
            setError(`Can't reach GiveSwipe: ${(e as Error).message}`);
        }
    }, [token]);

    useEffect(() => {
        refresh();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const flush = useCallback(async () => {
        if (!token || sending.current || queueRef.current.length === 0) return;
        sending.current = true;
        const batch = queueRef.current.slice(0, 200);
        try {
            const { results, balanceCents } = await api.donate(token, batch);
            flushed.current += 1;
            const done = new Set(results.map((r) => r.id));
            queueRef.current = queueRef.current.filter((q) => !done.has(q.id));
            setQueued(queueRef.current);
            // Take the server's new balance in the same breath as the queue empties.
            // Waiting for the next request would show the old balance for a moment,
            // as if the swipes had been given back.
            setSummary((s) => (s ? { ...s, balanceCents } : s));
            const rejected = results.filter((r) => r.status === 'rejected');
            if (rejected.length) setNotice(`${rejected.length} swipe(s) not counted: ${rejected[0].reason}`);
            const me = await api.me(token).catch(() => null);
            if (me) setSummary(me);
        } catch {
            // Network trouble: keep the queue; the next flush retries the same ids.
        } finally {
            sending.current = false;
        }
    }, [token]);

    useEffect(() => {
        const timer = setInterval(flush, FLUSH_EVERY_MS);
        const sub = AppState.addEventListener('change', (s) => {
            if (s !== 'active') flush();
        });
        return () => {
            clearInterval(timer);
            sub.remove();
        };
    }, [flush]);

    const donationCents = summary?.maxDonationCents ?? 5;
    const queuedCents = queued.reduce((a, q) => a + q.cents, 0);
    const availableCents = Math.max(0, (summary?.balanceCents ?? 0) - queuedCents);
    const dailyLeft = Math.max(0, (summary?.dailyRemainingCents ?? 0) - queuedCents);

    const give = useCallback(
        (charity: Charity) => {
            if (availableCents < donationCents) {
                setNotice('Add funds to keep giving.');
                return false;
            }
            if (dailyLeft < donationCents) {
                setNotice("You've reached today's giving limit. Thank you!");
                return false;
            }
            queueRef.current = [...queueRef.current, { id: swipeId(), charityId: charity.id, cents: donationCents }];
            setQueued(queueRef.current);
            if (queueRef.current.length >= FLUSH_AT) flush();
            return true;
        },
        [availableCents, dailyLeft, donationCents, flush],
    );

    const value = useMemo<Giving>(
        () => ({
            ready: !!summary,
            error,
            token,
            charities,
            summary,
            config,
            availableCents,
            donationCents,
            notice,
            give,
            flush,
            refresh,
            clearNotice: () => setNotice(null),
        }),
        [summary, config, error, token, charities, availableCents, donationCents, notice, give, flush, refresh],
    );

    return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useGiving() {
    const v = useContext(Ctx);
    if (!v) throw new Error('useGiving must be used inside GivingProvider');
    return v;
}
